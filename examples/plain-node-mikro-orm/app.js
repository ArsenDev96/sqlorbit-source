// SQLOrbit in a plain Node.js application: node:http, MikroORM 7 and PostgreSQL. No web framework.
// An ES module: MikroORM 7 is published as ESM only.
//
//   PGHOST=… PGPORT=… PGUSER=… PGPASSWORD=… PGDATABASE=… \
//   SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))") \
//   NODE_ENV=development node app.js
//
// Then open http://127.0.0.1:<port>/__sqlorbit/ and sign in with the token.
import http from 'node:http';
import { DefaultLogger, EntitySchema } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { createSQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { instrumentMikroOrm } from '@sqlorbit/mikro-orm';

const Item = new EntitySchema({
  name: 'Item',
  tableName: 'mo_item',
  properties: { id: { type: 'number', primary: true }, name: { type: 'string' }, secret: { type: 'string', nullable: true } },
});

// Enabled only when NODE_ENV is development or test; otherwise every call below is a no-op and
// so.loggerFactory is the factory passed in, unchanged.
const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 });
// MikroORM does not tell its logger which database it talks to, so the engine is stated here.
const instrumentation = instrumentMikroOrm(sqlOrbit, { engine: 'postgresql', loggerFactory: (options) => new DefaultLogger(options) });
const so = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } });
const sqlOrbitMiddleware = so.middleware();

let orm;
const routes = [
  [/^\/items\/(\d+)$/, '/items/:id', async (em, m) => {
    const item = await em.findOne(Item, { id: Number(m[1]) }, { fields: ['id', 'name'] });
    return item && { id: item.id, name: item.name };
  }],
  // Deliberate N+1: one query per order line (each lookup on a fresh fork, so the identity map does not answer it).
  [/^\/orders$/, '/orders', async (em) => {
    const items = await em.find(Item, {}, { fields: ['id'], orderBy: { id: 'asc' } });
    for (const item of items) await em.fork().findOne(Item, { id: item.id }, { fields: ['secret'] });
    return { lines: items.length };
  }],
  // Deliberately repeated identical query.
  [/^\/settings$/, '/settings', async (em) => {
    for (let i = 0; i < 6; i++) await em.fork().findOne(Item, { id: 1 }, { fields: ['name'] });
    return { ok: true };
  }],
  [/^\/slow$/, '/slow', async (em) => (await em.execute('select pg_sleep(0.15)'), { ok: true })],
  // SQLOrbit records the UPDATE and the SELECT; MikroORM logs begin/commit without a duration, so they are not recorded.
  [/^\/transfer$/, '/transfer', async (em) =>
    em.transactional(async (tx) => {
      await tx.nativeUpdate(Item, { id: 1 }, { name: 'item-1' });
      const item = await tx.findOne(Item, { id: 1 }, { fields: ['name'] });
      return { name: item?.name };
    })],
];

const server = http.createServer((req, res) => {
  sqlOrbitMiddleware(req, res, async () => {
    try {
      for (const [pattern, route, handler] of routes) {
        const m = pattern.exec(req.url);
        if (!m) continue;
        so.setRoute(req, route);
        const body = await handler(orm.em.fork(), m); // one EntityManager per request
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
  orm = await MikroORM.init({
    host: process.env.PGHOST,
    port: Number(process.env.PGPORT || 5432),
    user: process.env.PGUSER,
    password: process.env.PGPASSWORD,
    dbName: process.env.PGDATABASE,
    entities: [Item],
    loggerFactory: instrumentation.loggerFactory, // your own debug/logger settings are left alone by SQLOrbit
    pool: { min: 0, max: 4 },
  });
  const conn = orm.em.getConnection();
  await conn.execute('create table if not exists mo_item (id int primary key, name text not null, secret text)');
  await conn.execute("insert into mo_item select g, 'item-' || g, 'hunter2-' || g from generate_series(1, 6) g on conflict do nothing");
  server.listen(Number(process.env.PORT || 0), '127.0.0.1', () => console.log('LISTENING ' + server.address().port + ' enabled=' + sqlOrbit.enabled));
}

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  process.stdin.destroy(); // the control pipe must not keep the process alive
  sqlOrbit.close(); // stops recording; MikroORM's logger keeps working exactly as your own
  server.close(() => (orm ? orm.close() : Promise.resolve()).then(() => console.log('CLOSED')));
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
