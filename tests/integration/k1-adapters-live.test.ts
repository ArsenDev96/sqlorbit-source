/**
 * SRC-01, K-1, on a real MariaDB: every adapter that can reach MariaDB or MySQL reads a statement only up to its first non-ASCII character, and the
 * removed UTF-8 declaration cannot be set. The marker is an alias after the first non-ASCII character, not a value: it would be kept only if the text past
 * that boundary were read. An ASCII control with its own marker shows that each adapter's statements are read and recorded at all.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { knex } from 'knex';
import { Kysely, MysqlDialect, sql } from 'kysely';
import { createPool as createMysqlPool } from 'mysql2';
import { QueryTypes, Sequelize } from 'sequelize';
import { drizzle as drizzleMysql } from 'drizzle-orm/mysql2';
import { sql as dsql } from 'drizzle-orm';
import { PrismaMariaDb } from '@prisma/adapter-mariadb';
import { DefaultLogger, EntitySchema, type LoggerOptions } from '@mikro-orm/core';
import { MikroORM as MariaDbMikroORM } from '@mikro-orm/mariadb';
import { DataSource } from 'typeorm';
import { DashboardHandler, SQLOrbit, SQLOrbitConfigError, type DashboardRequest, type DashboardRoute, type SQLOrbitOptions } from '@sqlorbit/core';
import { instrumentMysql2, verifyMysql2ClientEncoding } from '@sqlorbit/mysql2';
import { instrumentKnex } from '@sqlorbit/knex';
import { instrumentSequelize } from '@sqlorbit/sequelize';
import { instrumentKysely } from '@sqlorbit/kysely';
import { instrumentDrizzle } from '@sqlorbit/drizzle';
import { instrumentPrisma } from '@sqlorbit/prisma';
import { instrumentMikroOrm } from '@sqlorbit/mikro-orm';
import { instrumentDataSource } from '@sqlorbit/typeorm';
import { SKIP_REASON, randomToken, silentLogger, testDb } from '../support/db';

const myConf = testDb();
const M = 'zqk1live';
const A = 'zqk1ascii';
const NOTE = '/* rest redacted: encoding not verified */';
const NON_ASCII = `SELECT 'café' AS a, 2 AS ${M}`;
const ASCII = `SELECT 'cafe' AS a, 2 AS ${A}`;
const TOKEN = randomToken();
const GENERATED = process.env.SO_PRISMA_GENERATED ?? join(__dirname, '..', '..', '..', 'tests', '.prisma-generated');
const myOptions = () => ({ host: myConf!.host, port: myConf!.port, user: myConf!.username, password: myConf!.password, database: myConf!.database });
const api = (route: DashboardRoute, param?: string): DashboardRequest => ({ route, basePath: '/__sqlorbit', secure: false, remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}` }, ...(param === undefined ? {} : { param }) });

interface Adapter {
  name: string;
  source: string;
  /** Sets up the adapter on `lens` and returns a function that runs raw SQL, and a teardown. */
  open(lens: SQLOrbit): Promise<{ run(sql: string): Promise<unknown>; close(): Promise<void> }>;
}

const Probe = new EntitySchema<{ id: number }>({ name: 'K1Probe', tableName: 'k1_probe', properties: { id: { type: 'number', primary: true } } });

const ADAPTERS: Adapter[] = [
  {
    name: 'mysql2', source: 'mysql2',
    async open(lens) {
      const stop = instrumentMysql2(lens, { engine: 'mariadb' });
      const pool = createMysqlPool({ ...myOptions(), connectionLimit: 1 });
      return { run: (s) => pool.promise().query(s), close: async () => { stop(); await pool.promise().end(); } };
    },
  },
  // A builder alone records its statements itself; next to @sqlorbit/mysql2 it hands them to the driver adapter. Both paths, for each.
  ...[false, true].flatMap((withDriver): Adapter[] => {
    const driver = (lens: SQLOrbit) => (withDriver ? instrumentMysql2(lens, { engine: 'mariadb' }) : () => undefined);
    const tag = withDriver ? ' with @sqlorbit/mysql2' : ' alone';
    return [
      {
        name: `Knex + mysql2${tag}`, source: withDriver ? 'mysql2' : 'knex',
        async open(lens) {
          const stop = driver(lens);
          const db = knex({ client: 'mysql2', connection: myOptions(), pool: { min: 0, max: 1 } });
          instrumentKnex(db, lens, { engine: 'mariadb' } as never);
          return { run: (s) => db.raw(s), close: async () => { await db.destroy(); stop(); } };
        },
      },
      {
        name: `Sequelize + mysql2${tag}`, source: withDriver ? 'mysql2' : 'sequelize',
        async open(lens) {
          const stop = driver(lens);
          const seq = new Sequelize({ dialect: 'mysql', host: myConf!.host, port: myConf!.port, username: myConf!.username, password: myConf!.password, database: myConf!.database, logging: false, pool: { min: 0, max: 1 } });
          instrumentSequelize(seq, lens, { engine: 'mariadb' } as never);
          return { run: (s) => seq.query(s, { type: QueryTypes.SELECT }), close: async () => { await seq.close(); stop(); } };
        },
      },
      {
        name: `Kysely + mysql2${tag}`, source: withDriver ? 'mysql2' : 'kysely',
        async open(lens) {
          const stop = driver(lens);
          const so = instrumentKysely(lens, { engine: 'mariadb' } as never);
          const db = new Kysely<any>({ dialect: so.dialect(new MysqlDialect({ pool: createMysqlPool({ ...myOptions(), connectionLimit: 1 }) })) });
          return { run: (s) => sql.raw(s).execute(db), close: async () => { await db.destroy(); stop(); } };
        },
      },
    ];
  }),
  {
    name: 'Drizzle (mysql2)', source: 'mysql2',
    async open(lens) {
      const pool = createMysqlPool({ ...myOptions(), connectionLimit: 1 });
      const db = drizzleMysql({ client: pool.promise() } as never) as any;
      instrumentDrizzle(db, lens, { engine: 'mariadb' });
      return { run: (s) => db.execute(dsql.raw(s)), close: async () => { await pool.promise().end(); } };
    },
  },
  {
    name: 'Prisma (mariadb driver)', source: 'prisma',
    async open(lens) {
      const so = instrumentPrisma(lens);
      const PrismaClient = (require(join(GENERATED, 'mysql')) as { PrismaClient: new (o: object) => any }).PrismaClient;
      const prisma = new PrismaClient({ adapter: so.adapter(new PrismaMariaDb({ ...myOptions(), connectionLimit: 1 })) }).$extends(so.extension);
      return { run: (s) => prisma.$queryRawUnsafe(s), close: async () => { await prisma.$disconnect(); } };
    },
  },
  {
    name: 'MikroORM (@mikro-orm/mariadb)', source: 'mikro-orm',
    async open(lens) {
      const so = instrumentMikroOrm(lens, { engine: 'mariadb', loggerFactory: (o: LoggerOptions) => new DefaultLogger(o) });
      const orm = await MariaDbMikroORM.init({ ...myOptions(), dbName: myConf!.database, entities: [Probe], loggerFactory: so.loggerFactory, pool: { min: 0, max: 1 }, allowGlobalContext: true } as never);
      return { run: (s) => orm.em.getConnection().execute(s), close: async () => { await orm.close(); so.dispose?.(); } };
    },
  },
  {
    name: 'TypeORM (mariadb)', source: 'typeorm',
    async open(lens) {
      const ds = new DataSource({ type: 'mariadb', host: myConf!.host, port: myConf!.port, username: myConf!.username, password: myConf!.password, database: myConf!.database, entities: [], synchronize: false, logging: false });
      await ds.initialize();
      const detach = instrumentDataSource(ds, lens);
      return { run: (s) => ds.query(s), close: async () => { await ds.destroy(); detach(); } };
    },
  },
];

describe('K-1 on a real MariaDB: every adapter reads up to the first non-ASCII character', { skip: myConf ? false : SKIP_REASON }, () => {
  it('the removed option is refused, whatever adapter would follow', () => {
    assert.throws(() => new SQLOrbit({ enabled: true, mysqlClientEncoding: 'utf8' } as unknown as SQLOrbitOptions, silentLogger, { NODE_ENV: 'test' }), SQLOrbitConfigError);
  });

  for (const adapter of ADAPTERS) {
    it(`${adapter.name}: cut after the character, kept in ASCII, nothing past the boundary in any output`, async () => {
      const lens = new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
      const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined } as never, apiRateLimit: { burst: 1e6, perSecond: 1e6 } });
      const conn = await adapter.open(lens);
      try {
        assert.throws(() => lens.declareMysqlClientEncoding('utf8'), SQLOrbitConfigError);
        await assert.rejects(verifyMysql2ClientEncoding(lens, {}), SQLOrbitConfigError);
        const ctx = lens.beginRequest('GET', '/k1');
        await lens.context.run(ctx, async () => {
          await conn.run(NON_ASCII);
          await conn.run(ASCII);
        });
        lens.endRequest(ctx, 200, '/k1');
        await new Promise((r) => setTimeout(r, 50));
        const mine = lens.store.getEvents().filter((e) => e.source === adapter.source);
        const cut = mine.filter((e) => e.info.sql === `SELECT ? ${NOTE}`);
        const kept = mine.filter((e) => e.info.sql === `SELECT ? AS a, ? AS ${A}`);
        assert.equal(cut.length, 1, `${adapter.name}: ${JSON.stringify(mine.map((e) => e.info.sql))}`);
        assert.equal(kept.length, 1, `${adapter.name}: the ASCII control`);
        assert.equal(cut[0]!.info.textLimit, 'encoding');
        assert.equal(cut[0]!.success, true);
        const snap = lens.snapshot();
        const bodies = [await handler.handle(api('api-snapshot')), await handler.handle(api('api-request', ctx.id)), ...(await Promise.all(snap.fingerprints.map((f) => handler.handle(api('api-fingerprint', f.fingerprint)))))];
        for (const b of bodies) assert.equal(b.status, 200);
        const all = [JSON.stringify(lens.store.getEvents()), JSON.stringify(snap), JSON.stringify(lens.request(ctx.id)), JSON.stringify(snap.fingerprints.map((f) => lens.fingerprint(f.fingerprint))), ...bodies.map((b) => String(b.body))].join('\n');
        assert.ok(!all.includes(M), `${adapter.name}: text past the boundary reached an output`);
        assert.ok(all.includes(A), `${adapter.name}: the ASCII control is read`);
      } finally {
        await conn.close();
        lens.close();
      }
    });
  }
});
