'use strict';
// SQLOrbit in a plain Node.js application: node:http, Kysely and PostgreSQL. No web framework.
//
//   PGHOST=… PGPORT=… PGUSER=… PGPASSWORD=… PGDATABASE=… \
//   SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))") \
//   NODE_ENV=development node app.js
//
// Then open http://127.0.0.1:<port>/__sqlorbit/ and sign in with the token.
const http = require('node:http');
const { Pool } = require('pg');
const { Kysely, PostgresDialect, sql } = require('kysely'); // Kysely 0.29 is an ES module; require() works on Node.js 22.12+
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentKysely } = require('@sqlorbit/kysely');

const pool = new Pool({ host: process.env.PGHOST, port: Number(process.env.PGPORT || 5432), user: process.env.PGUSER, password: process.env.PGPASSWORD, database: process.env.PGDATABASE, max: 4 });

// Enabled only when NODE_ENV is development or test; otherwise every call below is a no-op.
const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 });
// Records every statement Kysely sends through this dialect's connections (disabled: the dialect unchanged).
const db = new Kysely({ dialect: instrumentKysely(sqlOrbit).dialect(new PostgresDialect({ pool })) });
const so = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } });
const sqlOrbitMiddleware = so.middleware();

const routes = [
  [/^\/items\/(\d+)$/, '/items/:id', async (m) => db.selectFrom('ky_item').select(['id', 'name']).where('id', '=', Number(m[1])).executeTakeFirst()],
  // Deliberate N+1: one query per order line.
  [/^\/orders$/, '/orders', async () => {
    const ids = await db.selectFrom('ky_item').select('id').orderBy('id').execute();
    for (const { id } of ids) await db.selectFrom('ky_item').select('secret').where('id', '=', id).executeTakeFirst();
    return { lines: ids.length };
  }],
  // Deliberately repeated identical query.
  [/^\/settings$/, '/settings', async () => {
    for (let i = 0; i < 6; i++) await db.selectFrom('ky_item').select('name').where('id', '=', 1).executeTakeFirst();
    return { ok: true };
  }],
  [/^\/slow$/, '/slow', async () => (await sql`select pg_sleep(0.15)::text as slept`.execute(db), { ok: true })],
  [/^\/transfer$/, '/transfer', async () =>
    db.transaction().execute(async (trx) => {
      await trx.updateTable('ky_item').set({ name: 'item-1' }).where('id', '=', 1).execute();
      return trx.selectFrom('ky_item').select('name').where('id', '=', 1).executeTakeFirst();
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
      res.end(String(err && (err.cause ?? err).code));
    }
  });
});

async function main() {
  await sql`CREATE TABLE IF NOT EXISTS ky_item (id integer PRIMARY KEY, name text NOT NULL, secret text)`.execute(db);
  await sql`INSERT INTO ky_item SELECT g, 'item-' || g, 'hunter2-' || g FROM generate_series(1, 6) g ON CONFLICT DO NOTHING`.execute(db);
  server.listen(Number(process.env.PORT || 0), '127.0.0.1', () => console.log('LISTENING ' + server.address().port + ' enabled=' + sqlOrbit.enabled));
}

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  process.stdin.destroy(); // the control pipe must not keep the process alive
  sqlOrbit.close(); // stops recording; Kysely and the pool stay the application's to close
  server.close(() => db.destroy().then(() => console.log('CLOSED'))); // destroy() ends the pool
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
