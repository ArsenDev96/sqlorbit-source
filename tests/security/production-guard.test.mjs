/**
 * SEC4-08 / P3: outside NODE_ENV "development" and "test", `enabled: true` alone must not start
 * collection through any entry point: core, the nine database integrations, @sqlorbit/http and
 * the NestJS module. Real driver objects are created but never connected, so no database is needed.
 *
 * Run: npm run test:unit (after npm run build)
 */
import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import diagnosticsChannel from 'node:diagnostics_channel';
import pg from 'pg';
import knex from 'knex';
import { Sequelize } from 'sequelize';
import { PostgresDialect } from 'kysely';
import { PrismaPg } from '@prisma/adapter-pg';
import { DefaultLogger } from '@mikro-orm/core';
import { drizzle as drizzlePg } from 'drizzle-orm/node-postgres';
import { drizzle as drizzleSqlite } from 'drizzle-orm/better-sqlite3';
import Database from 'better-sqlite3';
import { SQLOrbit } from '@sqlorbit/core';
import { instrumentPg, pgInstrumentationStats } from '@sqlorbit/pg';
import { instrumentMysql2 } from '@sqlorbit/mysql2';
import { instrumentKnex, knexInstrumentationStats } from '@sqlorbit/knex';
import { instrumentSequelize, sequelizeInstrumentationStats } from '@sqlorbit/sequelize';
import { instrumentKysely } from '@sqlorbit/kysely';
import { instrumentPrisma } from '@sqlorbit/prisma';
import { instrumentMikroOrm } from '@sqlorbit/mikro-orm';
import { instrumentDrizzle, drizzleInstrumentationStats } from '@sqlorbit/drizzle';
import { createSQLOrbitSubscriber } from '@sqlorbit/typeorm';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { SQLOrbitModule } from '@sqlorbit/nestjs';

const TOKEN = randomBytes(32).toString('base64url');
const UNREACHABLE = { host: '127.0.0.1', port: 1, user: 'u', password: 'p', database: 'd' };
/** NODE_ENV values that are not development: every one must refuse `enabled: true` alone. */
const PRODUCTION_LIKE = ['production', 'prod', 'staging', 'qa', 'Development', undefined, ''];

function capture() {
  const warnings = [];
  return { warnings, logger: { warn: (m) => warnings.push(m), error: (m) => warnings.push(m) } };
}
const refused = (nodeEnv, logger) => new SQLOrbit({ enabled: true }, logger, nodeEnv === undefined ? {} : { NODE_ENV: nodeEnv });
const hasSubscribers = (name) => diagnosticsChannel.tracingChannel(name).hasSubscribers;

describe('production guard: enabled: true alone is refused outside development and test (SEC4-08)', () => {
  for (const nodeEnv of PRODUCTION_LIKE) {
    it(`NODE_ENV ${JSON.stringify(nodeEnv)}: disabled, warns once, and no integration installs anything`, async () => {
      const { warnings, logger } = capture();
      const lens = refused(nodeEnv, logger);
      assert.equal(lens.enabled, false);
      assert.match(lens.options.disabledReason ?? '', /allowInProduction: true/);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /SQLOrbit stays disabled/);

      // core
      assert.equal(lens.record({ sql: 'SELECT 1', parameters: [], durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'test' }), undefined);
      assert.equal(lens.store.eventCount, 0);

      // pg
      const pool = new pg.Pool(UNREACHABLE);
      const acquireListeners = pool.listenerCount('acquire');
      instrumentPg(pool, lens);
      assert.equal(Object.hasOwn(pool, 'connect'), false, 'pg pool.connect not wrapped');
      assert.equal(pool.listenerCount('acquire'), acquireListeners);
      assert.equal(pgInstrumentationStats(pool, lens), undefined);

      // mysql2 (process-wide channels)
      instrumentMysql2(lens);
      for (const name of ['mysql2:query', 'mysql2:execute', 'mysql2:pool:connect']) assert.equal(hasSubscribers(name), false, name);

      // knex
      const k = knex({ client: 'pg', connection: UNREACHABLE });
      instrumentKnex(k, lens);
      assert.equal(k.listeners('query').length, 0);
      assert.equal(knexInstrumentationStats(k, lens), undefined);

      // sequelize
      const sequelize = new Sequelize('postgres://u:p@127.0.0.1:1/d', { logging: false });
      instrumentSequelize(sequelize, lens);
      assert.ok(!sequelize.hasHook('beforeQuery'), 'no Sequelize beforeQuery hook');
      assert.equal(sequelizeInstrumentationStats(sequelize, lens), undefined);

      // kysely
      const dialect = new PostgresDialect({ pool });
      assert.equal(instrumentKysely(lens).dialect(dialect), dialect);

      // prisma
      const factory = new PrismaPg({ connectionString: 'postgres://u:p@127.0.0.1:1/d' });
      const prisma = instrumentPrisma(lens);
      assert.equal(prisma.adapter(factory), factory);
      assert.deepEqual(Object.keys(prisma.extension), ['name']);

      // mikro-orm
      const loggerFactory = (o) => new DefaultLogger(o);
      assert.equal(instrumentMikroOrm(lens, { engine: 'postgresql', loggerFactory }).loggerFactory, loggerFactory);

      // drizzle (pg and better-sqlite3)
      const dpg = drizzlePg(pool);
      instrumentDrizzle(dpg, lens);
      assert.equal(Object.hasOwn(pool, 'connect'), false);
      assert.equal(drizzleInstrumentationStats(dpg, lens), undefined);
      const sqlite = new Database(':memory:');
      instrumentDrizzle(drizzleSqlite(sqlite), lens);
      assert.equal(Object.hasOwn(sqlite, 'prepare'), false, 'better-sqlite3 prepare not replaced');
      sqlite.close();

      // typeorm
      const Subscriber = createSQLOrbitSubscriber(lens);
      assert.equal(typeof new Subscriber().beforeQuery, 'undefined');

      // @sqlorbit/http: starts without auth, serves and tracks nothing
      const http = createSQLOrbitHttp(lens, { logger: { warn() {}, error() {} } });
      assert.equal(http.enabled, false);
      assert.equal(await http.listen(), undefined);
      let nextCalled = false;
      http.middleware()({ url: '/__sqlorbit/api/snapshot', method: 'GET', headers: {} }, {}, () => (nextCalled = true));
      assert.equal(nextCalled, true, 'the dashboard path falls through to the application');

      // NestJS: no controller, no handler, even without auth configured
      const nest = SQLOrbitModule.forRoot({ sqlOrbit: lens, auth: {} });
      assert.equal(nest.controllers, undefined);
      assert.ok(!nest.providers.some((p) => p.provide === 'SQLORBIT_DASHBOARD_HANDLER'));

      lens.close();
      lens.close();
      await sequelize.close();
      await k.destroy();
      await pool.end();
    });
  }

  it('the NestJS module refuses enabled: true from its own options under a production-like NODE_ENV', () => {
    const saved = process.env.NODE_ENV;
    try {
      for (const value of ['production', 'prod', 'staging']) {
        process.env.NODE_ENV = value;
        const nest = SQLOrbitModule.forRoot({ options: { enabled: true }, auth: {} });
        const lens = nest.providers.find((p) => p.provide === 'SQLORBIT_INSTANCE').useValue;
        assert.equal(lens.enabled, false, value);
        assert.equal(nest.controllers, undefined);
      }
    } finally {
      if (saved === undefined) delete process.env.NODE_ENV;
      else process.env.NODE_ENV = saved;
    }
  });

  it('an intentional opt-in (enabled and allowInProduction) installs normally, with a startup warning', async () => {
    const { warnings, logger } = capture();
    const lens = new SQLOrbit({ enabled: true, allowInProduction: true }, logger, { NODE_ENV: 'prod' });
    assert.equal(lens.enabled, true);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /enabled while NODE_ENV is "prod" \(allowInProduction: true\)/);
    const pool = new pg.Pool(UNREACHABLE);
    instrumentPg(pool, lens);
    assert.equal(Object.hasOwn(pool, 'connect'), true, 'pg instrumentation installed');
    instrumentMysql2(lens);
    assert.equal(hasSubscribers('mysql2:query'), true);
    const http = createSQLOrbitHttp(lens, { auth: { token: TOKEN }, logger: { warn() {}, error() {} } });
    assert.equal(http.enabled, true);
    lens.close();
    assert.equal(Object.hasOwn(pool, 'connect'), false, 'removed on close');
    assert.equal(hasSubscribers('mysql2:query'), false);
    await pool.end();
  });
});
