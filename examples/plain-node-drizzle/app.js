'use strict';
// SQLOrbit in a plain Node.js application: node:http, Drizzle ORM and PostgreSQL. No web framework.
//
//   PGHOST=… PGPORT=… PGUSER=… PGPASSWORD=… PGDATABASE=… \
//   SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))") \
//   NODE_ENV=development node app.js
//
// Then open http://127.0.0.1:<port>/__sqlorbit/ and sign in with the token.
const http = require('node:http');
const { Pool } = require('pg');
const { eq, sql } = require('drizzle-orm');
const { drizzle } = require('drizzle-orm/node-postgres');
const { integer, pgTable, text } = require('drizzle-orm/pg-core');
const { createSQLOrbit } = require('@sqlorbit/core');
const { instrumentDrizzle } = require('@sqlorbit/drizzle');
const { createSQLOrbitHttp } = require('@sqlorbit/http');

const item = pgTable('dz_item', { id: integer('id').primaryKey(), name: text('name').notNull(), secret: text('secret') });

const pool = new Pool({ host: process.env.PGHOST, port: Number(process.env.PGPORT || 5432), user: process.env.PGUSER, password: process.env.PGPASSWORD, database: process.env.PGDATABASE, max: 4 });
const db = drizzle({ client: pool });

// Enabled only when NODE_ENV is development or test; otherwise every call below is a no-op.
const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 });
// Records every statement Drizzle sends to the pool, at the driver (through @sqlorbit/pg).
instrumentDrizzle(db, sqlOrbit);
const so = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } });
const sqlOrbitMiddleware = so.middleware();

const routes = [
  [/^\/items\/(\d+)$/, '/items/:id', async (m) => (await db.select({ id: item.id, name: item.name }).from(item).where(eq(item.id, Number(m[1]))))[0]],
  // Deliberate N+1: one query per order line.
  [/^\/orders$/, '/orders', async () => {
    const ids = await db.select({ id: item.id }).from(item).orderBy(item.id);
    for (const { id } of ids) await db.select({ secret: item.secret }).from(item).where(eq(item.id, id));
    return { lines: ids.length };
  }],
  // Deliberately repeated identical query.
  [/^\/settings$/, '/settings', async () => {
    for (let i = 0; i < 6; i++) await db.select({ name: item.name }).from(item).where(eq(item.id, 1));
    return { ok: true };
  }],
  [/^\/slow$/, '/slow', async () => (await db.execute(sql`select pg_sleep(0.15)::text as slept`), { ok: true })],
  [/^\/transfer$/, '/transfer', async () =>
    db.transaction(async (tx) => {
      await tx.update(item).set({ name: 'item-1' }).where(eq(item.id, 1));
      return (await tx.select({ name: item.name }).from(item).where(eq(item.id, 1)))[0];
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
  await db.execute(sql`CREATE TABLE IF NOT EXISTS dz_item (id integer PRIMARY KEY, name text NOT NULL, secret text)`);
  await db.execute(sql`INSERT INTO dz_item SELECT g, 'item-' || g, 'hunter2-' || g FROM generate_series(1, 6) g ON CONFLICT DO NOTHING`);
  server.listen(Number(process.env.PORT || 0), '127.0.0.1', () => console.log('LISTENING ' + server.address().port + ' enabled=' + sqlOrbit.enabled));
}

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  process.stdin.destroy(); // the control pipe must not keep the process alive
  sqlOrbit.close(); // stops recording; the pool stays the application's to close
  server.close(() => pool.end().then(() => console.log('CLOSED')));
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
