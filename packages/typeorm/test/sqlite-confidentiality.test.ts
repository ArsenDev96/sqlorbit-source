import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DataSource } from 'typeorm';
import { DashboardHandler, SQLOrbit, type DashboardRequest, type DashboardRoute } from '@sqlorbit/core';
import { createSQLOrbitSubscriber, instrumentDataSource, TypeOrmInstrumentation } from '@sqlorbit/typeorm';

const lensOf = () => new SQLOrbit({ enabled: true, slowQueryThresholdMs: 0 }, { warn() {}, error() {} }, { NODE_ENV: 'test' });
const queries = [
  'SELECT \uFEFF918273645 AS v',
  'SELECT \uFEFF918273645 AS v FROM absent_src06',
  'EXPLAIN ATTACH SRC06_SECRET_FILE AS SRC06_SECRET_SCHEMA KEY SRC06_SECRET_KEY',
  'EXPLAIN DETACH count',
  "EXPLAIN ATTACH 'f' AS count KEY high_priority",
  "EXPLAIN ATTACH 'f' AS 'a' COLLATE like KEY count",
  "EXPLAIN ATTACH 'f' AS 'a' COLLATE match KEY high_priority",
];
// The rejected statement's SQL is withheld; ATTACH / DETACH operands are replaced whole.
const expected = ['SELECT ? AS v', '/* failed statements: SQL withheld */', 'EXPLAIN ATTACH ? AS ? KEY ?', 'EXPLAIN DETACH ?', 'EXPLAIN ATTACH ? AS ? KEY ?',
  'EXPLAIN ATTACH ? AS ? KEY ?', 'EXPLAIN ATTACH ? AS ? KEY ?'];

describe('SRC-06 / C4: real TypeORM better-sqlite3 confidentiality', () => {
  for (const registration of ['subscriber', 'instrumentDataSource'] as const) {
    it(`${registration}: default settings redact successful / failed queries through authenticated APIs`, async () => {
      const lens = lensOf();
      const ds = new DataSource({ type: 'better-sqlite3', database: ':memory:', entities: [], logging: false,
        ...(registration === 'subscriber' ? { subscribers: [createSQLOrbitSubscriber(lens)] } : {}) });
      try {
        await ds.initialize();
        if (registration === 'instrumentDataSource') instrumentDataSource(ds, lens);
        lens.reset();
        const ctx = lens.beginRequest('POST', '/src06');
        await lens.context.run(ctx, async () => {
          assert.deepEqual(await ds.query(queries[0]), [{ v: 918273645 }]);
          await assert.rejects(ds.query(queries[1]), /no such table/);
          for (const sql of queries.slice(2)) {
            assert.match(sql, /^EXPLAIN /); // Never execute ATTACH / DETACH themselves.
            const rows = await ds.query(sql) as Array<{ opcode: string; p4: unknown }>;
            assert.ok(rows.some(r => r.opcode === 'String8'));
          }
        });
        lens.endRequest(ctx, 200, '/src06');
        const events = lens.store.getEvents();
        assert.equal(events.length, queries.length);
        assert.deepEqual(events.map(e => e.info.sql), expected);
        assert.deepEqual(events.map(e => e.success), [true, false, true, true, true, true, true]);
        assert.ok(events.every(e => e.engine === 'better-sqlite3'), 'keep original engine metadata');
        assert.match(events[1]?.info.fingerprint ?? '', /^x[0-9a-f]{32}$/);
        const safe = (value: unknown) => assert.doesNotMatch(JSON.stringify(value), /918273645|SRC06_SECRET_|absent_src06|HIGH_PRIORITY|DETACH COUNT|AS COUNT|KEY COUNT/);
        for (const { request: _request, ...event } of events) safe(event);
        const snapshot = lens.snapshot();
        safe(snapshot); safe(lens.request(ctx.id));
        for (const fp of snapshot.fingerprints) safe(lens.fingerprint(fp.fingerprint));
        const token = randomBytes(32).toString('base64url');
        const handler = new DashboardHandler(lens, { auth: { token }, assets: { get: () => undefined } });
        const req = (route: DashboardRoute, param?: string): DashboardRequest => ({ route, param, basePath: '/__sqlorbit', secure: false,
          remoteAddress: '127.0.0.1', peerAddress: '127.0.0.1', raw: {}, headers: { host: 'localhost:3000', authorization: `Bearer ${token}` } });
        for (const request of [req('api-snapshot'), req('api-request', ctx.id), ...snapshot.fingerprints.map(f => req('api-fingerprint', f.fingerprint))]) {
          const response = await handler.handle(request);
          assert.equal(response.status, 200); safe(JSON.parse(response.body.toString()));
        }
        const unauthenticated = req('api-snapshot'); delete unauthenticated.headers.authorization;
        assert.equal((await handler.handle(unauthenticated)).status, 401);
      } finally { lens.close(); if (ds.isInitialized) await ds.destroy(); }
    });
  }

  it('preserves explicit overrides, repeated attachment is first-registration-wins, and dispose permits changing it', async () => {
    const lens = lensOf(), ds = new DataSource({ type: 'better-sqlite3', database: ':memory:' });
    try {
      await ds.initialize();
      const dispose = instrumentDataSource(ds, lens, { engine: 'generic' });
      assert.equal(instrumentDataSource(ds, lens, { engine: 'sqlite' }), dispose);
      await ds.query(queries[0]);
      assert.equal(lens.store.eventCount, 1);
      assert.equal(lens.store.getEvents()[0].engine, 'generic');
      assert.equal(lens.store.getEvents()[0].info.sql, '/* statement withheld: unsupported engine */', 'an explicit generic override is honored');
      dispose(); lens.reset();
      instrumentDataSource(ds, lens, { engine: 'sqlite' });
      await ds.query(queries[0]);
      assert.equal(lens.store.eventCount, 1);
      assert.equal(lens.store.getEvents()[0].info.sql, 'SELECT ? AS v');
    } finally { lens.close(); if (ds.isInitialized) await ds.destroy(); }
  });

  it('does not replace an options subscriber or duplicate its events on later attachment', async () => {
    const lens = lensOf();
    const ds = new DataSource({ type: 'better-sqlite3', database: ':memory:', subscribers: [createSQLOrbitSubscriber(lens, { engine: 'sqlite' })] });
    try {
      await ds.initialize(); instrumentDataSource(ds, lens, { engine: 'generic' });
      await ds.query(queries[0]);
      assert.equal(lens.store.eventCount, 1);
      assert.equal(lens.store.getEvents()[0].engine, 'sqlite');
      assert.equal(lens.store.getEvents()[0].info.sql, 'SELECT ? AS v');
    } finally { lens.close(); if (ds.isInitialized) await ds.destroy(); }
  });

  it('keeps default and explicit empty-engine subscriber classes distinct', () => {
    const lens = lensOf();
    try {
      assert.notEqual(createSQLOrbitSubscriber(lens), createSQLOrbitSubscriber(lens, { engine: '' }));
      assert.equal(createSQLOrbitSubscriber(lens), createSQLOrbitSubscriber(lens));
    } finally { lens.close(); }
  });

  it('isolates an explicit override from a second real DataSource sharing the same SQLOrbit', async () => {
    const lens = lensOf();
    const automatic = new DataSource({ type: 'better-sqlite3', database: ':memory:', subscribers: [createSQLOrbitSubscriber(lens)] });
    const overridden = new DataSource({ type: 'better-sqlite3', database: ':memory:', subscribers: [createSQLOrbitSubscriber(lens, { engine: '' })] });
    try {
      await automatic.initialize(); await overridden.initialize();
      await automatic.query(queries[0]); await overridden.query(queries[0]); await automatic.query(queries[0]);
      const events = lens.store.getEvents();
      assert.deepEqual(events.map(e => e.engine), ['better-sqlite3', '', 'better-sqlite3']);
      assert.equal(events[0].info.sql, 'SELECT ? AS v');
      assert.equal(events[1].info.sql, '/* statement withheld: unsupported engine */', 'empty override explicitly selects generic');
      assert.equal(events[2].info.sql, 'SELECT ? AS v');
    } finally {
      lens.close();
      if (automatic.isInitialized) await automatic.destroy();
      if (overridden.isInitialized) await overridden.destroy();
    }
  });

  it('selects the default dialect per DataSource and confines overrides to their instrumentation', () => {
    const lens = lensOf(), shared = new TypeOrmInstrumentation(lens), sqliteOverride = new TypeOrmInstrumentation(lens, { engine: 'sqlite' });
    try {
      const fire = (instrumentation: TypeOrmInstrumentation, type: string, sql: string) => {
        const event = { query: sql, parameters: [], queryRunner: {}, dataSource: { options: { type } } };
        instrumentation.beforeQuery(event); instrumentation.afterQuery({ ...event, success: true });
      };
      // Same default instrumentation across SQLite and PostgreSQL; no server connection needed for hook selection.
      fire(shared, 'better-sqlite3', queries[0]);
      fire(shared, 'postgres', 'SELECT "pg_column" FROM "pg_table"');
      fire(sqliteOverride, 'sqljs', queries[0]);
      fire(shared, 'postgres', 'SELECT "pg_column" FROM "pg_table"');
      assert.deepEqual(lens.store.getEvents().map(e => [e.engine, e.info.sql]), [
        ['better-sqlite3', 'SELECT ? AS v'], ['postgres', 'SELECT "pg_column" FROM "pg_table"'],
        ['sqlite', 'SELECT ? AS v'], ['postgres', 'SELECT "pg_column" FROM "pg_table"'],
      ]);
    } finally { lens.close(); }
  });
});
