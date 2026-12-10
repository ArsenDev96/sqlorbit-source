'use strict';
// SQLOrbit in a plain Node.js application: node:http, Prisma 7 and PostgreSQL. No web framework.
//
//   npx prisma generate
//   PGHOST=… PGPORT=… PGUSER=… PGPASSWORD=… PGDATABASE=… \
//   SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))") \
//   NODE_ENV=development node app.js
//
// Then open http://127.0.0.1:<port>/__sqlorbit/ and sign in with the token.
const http = require('node:http');
const { PrismaClient } = require('@prisma/client');
const { PrismaPg } = require('@prisma/adapter-pg');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentPrisma } = require('@sqlorbit/prisma');

// Enabled only when NODE_ENV is development or test; otherwise so.adapter() returns your adapter
// unchanged and so.extension does nothing.
const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 });
const so = instrumentPrisma(sqlOrbit);
const adapter = new PrismaPg({
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  user: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  database: process.env.PGDATABASE,
  max: 4,
});
// The adapter wrapper records each SQL statement; the extension keeps Prisma's batched statements
// from being attributed to the wrong request. Your own client options (log, …) are left alone.
const prisma = new PrismaClient({ adapter: so.adapter(adapter) }).$extends(so.extension);
const httpSo = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } });
const sqlOrbitMiddleware = httpSo.middleware();

const routes = [
  [/^\/items\/(\d+)$/, '/items/:id', async (m) => prisma.item.findUnique({ where: { id: Number(m[1]) }, select: { id: true, name: true } })],
  // Deliberate N+1: one query per order line.
  [/^\/orders$/, '/orders', async () => {
    const items = await prisma.item.findMany({ select: { id: true }, orderBy: { id: 'asc' } });
    for (const item of items) await prisma.item.findUnique({ where: { id: item.id }, select: { secret: true } });
    return { lines: items.length };
  }],
  // Deliberately repeated identical query.
  [/^\/settings$/, '/settings', async () => {
    for (let i = 0; i < 6; i++) await prisma.item.findUnique({ where: { id: 1 }, select: { name: true } });
    return { ok: true };
  }],
  // pg_sleep() returns void, which Prisma's raw queries cannot return: cast it.
  [/^\/slow$/, '/slow', async () => (await prisma.$queryRaw`SELECT pg_sleep(0.15)::text AS slept`, { ok: true })],
  // Recorded: UPDATE, SELECT and COMMIT. BEGIN runs inside the driver adapter and is not.
  [/^\/transfer$/, '/transfer', async () =>
    prisma.$transaction(async (tx) => {
      await tx.item.update({ where: { id: 1 }, data: { name: 'item-1' } });
      return tx.item.findUnique({ where: { id: 1 }, select: { name: true } });
    })],
];

const server = http.createServer((req, res) => {
  sqlOrbitMiddleware(req, res, async () => {
    try {
      for (const [pattern, route, handler] of routes) {
        const m = pattern.exec(req.url);
        if (!m) continue;
        httpSo.setRoute(req, route);
        const body = await handler(m);
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify(body ?? null));
      }
      res.statusCode = 404;
      res.end('not found');
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err && err.name));
    }
  });
});

async function main() {
  await prisma.$executeRawUnsafe('CREATE TABLE IF NOT EXISTS pr_item (id int PRIMARY KEY, name text NOT NULL, secret text)');
  await prisma.$executeRawUnsafe("INSERT INTO pr_item SELECT g, 'item-' || g, 'hunter2-' || g FROM generate_series(1, 6) g ON CONFLICT DO NOTHING");
  server.listen(Number(process.env.PORT || 0), '127.0.0.1', () => console.log('LISTENING ' + server.address().port + ' enabled=' + sqlOrbit.enabled));
}

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  process.stdin.destroy(); // the control pipe must not keep the process alive
  sqlOrbit.close(); // stops recording; Prisma, the adapter and its pool keep working until you close them
  server.close(() => prisma.$disconnect().then(() => console.log('CLOSED')));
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
