'use strict';
// SQLOrbit in a plain Node.js application: node:http, Knex and PostgreSQL. No web framework.
//
//   PGHOST=… PGPORT=… PGUSER=… PGPASSWORD=… PGDATABASE=… \
//   SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))") \
//   NODE_ENV=development node app.js
//
// Then open http://127.0.0.1:<port>/__sqlorbit/ and sign in with the token.
const http = require('node:http');
const { knex } = require('knex');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentKnex } = require('@sqlorbit/knex');

const db = knex({
  client: 'pg',
  connection: { host: process.env.PGHOST, port: Number(process.env.PGPORT || 5432), user: process.env.PGUSER, password: process.env.PGPASSWORD, database: process.env.PGDATABASE },
  pool: { min: 0, max: 4 },
});

// Enabled only when NODE_ENV is development or test; otherwise every call below is a no-op.
const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 });
instrumentKnex(db, sqlOrbit);
const so = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } });
const sqlOrbitMiddleware = so.middleware();

const routes = [
  [/^\/items\/(\d+)$/, '/items/:id', async (m) => db('kx_item').where({ id: Number(m[1]) }).first('id', 'name')],
  // Deliberate N+1: one query per order line.
  [/^\/orders$/, '/orders', async () => {
    const ids = await db('kx_item').orderBy('id').pluck('id');
    for (const id of ids) await db('kx_item').where({ id }).first('secret');
    return { lines: ids.length };
  }],
  // Deliberately repeated identical query.
  [/^\/settings$/, '/settings', async () => {
    for (let i = 0; i < 6; i++) await db('kx_item').where({ id: 1 }).first('name');
    return { ok: true };
  }],
  [/^\/slow$/, '/slow', async () => (await db.raw('select pg_sleep(0.15)'), { ok: true })],
  [/^\/transfer$/, '/transfer', async () =>
    db.transaction(async (trx) => {
      await trx('kx_item').where({ id: 1 }).update({ name: 'item-1' });
      return trx('kx_item').where({ id: 1 }).first('name');
    })],
];

const server = http.createServer((req, res) => {
  sqlOrbitMiddleware(req, res, async () => {
    try {
      for (const [pattern, route, handler] of routes) {
        const m = pattern.exec(req.url);
        if (!m) continue;
        so.setRoute(req, route);
        const body = await handler(m);
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify(body ?? null));
      }
      res.statusCode = 404;
      res.end('not found');
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err && err.code));
    }
  });
});

async function main() {
  await db.raw('CREATE TABLE IF NOT EXISTS kx_item (id integer PRIMARY KEY, name text NOT NULL, secret text)');
  await db.raw("INSERT INTO kx_item SELECT g, 'item-' || g, 'hunter2-' || g FROM generate_series(1, 6) g ON CONFLICT DO NOTHING");
  server.listen(Number(process.env.PORT || 0), '127.0.0.1', () => console.log('LISTENING ' + server.address().port + ' enabled=' + sqlOrbit.enabled));
}

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  process.stdin.destroy(); // the control pipe must not keep the process alive
  sqlOrbit.close(); // removes the Knex listeners and stops recording
  server.close(() => db.destroy().then(() => console.log('CLOSED')));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Also on "shutdown" from stdin (used by the installation test; Windows has no SIGTERM handlers).
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => String(d).includes('shutdown') && shutdown());

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
