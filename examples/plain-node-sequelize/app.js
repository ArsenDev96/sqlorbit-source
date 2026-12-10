'use strict';
// SQLOrbit in a plain Node.js application: node:http, Sequelize 6 and PostgreSQL. No web framework.
//
//   PGHOST=… PGPORT=… PGUSER=… PGPASSWORD=… PGDATABASE=… \
//   SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))") \
//   NODE_ENV=development node app.js
//
// Then open http://127.0.0.1:<port>/__sqlorbit/ and sign in with the token.
const http = require('node:http');
const { DataTypes, Sequelize } = require('sequelize');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentSequelize } = require('@sqlorbit/sequelize');

const sequelize = new Sequelize({
  dialect: 'postgres',
  host: process.env.PGHOST,
  port: Number(process.env.PGPORT || 5432),
  username: process.env.PGUSER,
  password: process.env.PGPASSWORD,
  database: process.env.PGDATABASE,
  logging: false, // your own logging setting is left alone by SQLOrbit
  pool: { min: 0, max: 4 },
});
const Item = sequelize.define('Item', { id: { type: DataTypes.INTEGER, primaryKey: true }, name: DataTypes.TEXT, secret: DataTypes.TEXT }, { tableName: 'sq_item', timestamps: false });

// Enabled only when NODE_ENV is development or test; otherwise every call below is a no-op.
const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 });
instrumentSequelize(sequelize, sqlOrbit);
const so = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } });
const sqlOrbitMiddleware = so.middleware();

const routes = [
  [/^\/items\/(\d+)$/, '/items/:id', async (m) => Item.findByPk(Number(m[1]), { attributes: ['id', 'name'] })],
  // Deliberate N+1: one query per order line.
  [/^\/orders$/, '/orders', async () => {
    const items = await Item.findAll({ attributes: ['id'], order: [['id', 'ASC']] });
    for (const item of items) await Item.findByPk(item.id, { attributes: ['secret'] });
    return { lines: items.length };
  }],
  // Deliberately repeated identical query.
  [/^\/settings$/, '/settings', async () => {
    for (let i = 0; i < 6; i++) await Item.findByPk(1, { attributes: ['name'] });
    return { ok: true };
  }],
  [/^\/slow$/, '/slow', async () => (await sequelize.query('SELECT pg_sleep(0.15)'), { ok: true })],
  [/^\/transfer$/, '/transfer', async () =>
    sequelize.transaction(async (transaction) => {
      await Item.update({ name: 'item-1' }, { where: { id: 1 }, transaction });
      return Item.findByPk(1, { attributes: ['name'], transaction });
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
      res.end(String(err && err.name));
    }
  });
});

async function main() {
  await Item.sync();
  await sequelize.query("INSERT INTO sq_item SELECT g, 'item-' || g, 'hunter2-' || g FROM generate_series(1, 6) g ON CONFLICT DO NOTHING");
  server.listen(Number(process.env.PORT || 0), '127.0.0.1', () => console.log('LISTENING ' + server.address().port + ' enabled=' + sqlOrbit.enabled));
}

let closing = false;
function shutdown() {
  if (closing) return;
  closing = true;
  process.stdin.destroy(); // the control pipe must not keep the process alive
  sqlOrbit.close(); // removes the Sequelize hook and stops recording
  server.close(() => sequelize.close().then(() => console.log('CLOSED')));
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
