import 'reflect-metadata';
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import type * as NestCommon from '@nestjs/common';
import type { INestApplication, OnModuleDestroy } from '@nestjs/common';
import type * as NestCore from '@nestjs/core';
import { SQLOrbit, type QueryEvent, type SQLOrbitOptions } from '@sqlorbit/core';
import { SQLOrbitModule, type SQLOrbitModuleOptions } from '@sqlorbit/nestjs';
import { createSQLOrbitSubscriber } from '@sqlorbit/typeorm';
import { DataSource } from 'typeorm';
import { createExampleApp } from 'sqlorbit-example-nestjs-typeorm-mariadb';
import { DATA_SOURCE, DemoController } from 'sqlorbit-example-nestjs-typeorm-mariadb/dist/demo.controller';
import { AuditLog, Post, Setting, User } from 'sqlorbit-example-nestjs-typeorm-mariadb/dist/entities';
import { SKIP_REASON, silentLogger, testDb } from '../support/db';

// Nest comes from the example's own location, the copy its controller throws HTTP exceptions from. On Windows, a working
// directory spelled with another drive-letter case than the workspace links' targets ("e:\" for "E:\") would otherwise load
// @nestjs/common twice (SEC-08's condition): Nest would not recognize the controller's NotFoundException and answer 500,
// with or without SQLOrbit.
const fromExample = createRequire(require.resolve('sqlorbit-example-nestjs-typeorm-mariadb'));
const { Inject, Injectable, Module } = fromExample('@nestjs/common') as typeof NestCommon;
const { NestFactory } = fromExample('@nestjs/core') as typeof NestCore;

const db = testDb();

/**
 * NestJS + TypeORM against MariaDB in the modes M4 and M5 added (M5.2): request tracking without a dashboard, the production
 * profile, failure isolation (PRD-13), reset and shutdown, over the example application's controller and entities. The same
 * file runs against the NestJS and TypeORM versions under test (the workspace's, and older ones in an isolated directory).
 */
describe('NestJS + TypeORM on MariaDB: without a dashboard, production profile, failure isolation (M5.2)', { skip: db ? false : SKIP_REASON }, () => {
  interface Started {
    app: INestApplication;
    ds: DataSource;
    url: string;
  }

  async function start(lens: SQLOrbit, moduleOptions: Partial<SQLOrbitModuleOptions>): Promise<Started> {
    const ds = new DataSource({ type: 'mariadb', ...db!, entities: [User, Post, Setting, AuditLog], subscribers: [createSQLOrbitSubscriber(lens)], logging: false });

    @Injectable()
    class DataSourceLifecycle implements OnModuleDestroy {
      constructor(@Inject(DATA_SOURCE) private readonly source: DataSource) {}
      async onModuleDestroy() {
        if (this.source.isInitialized) await this.source.destroy();
      }
    }

    @Module({
      imports: [SQLOrbitModule.forRoot({ sqlOrbit: lens, ...moduleOptions } as SQLOrbitModuleOptions)],
      controllers: [DemoController],
      providers: [{ provide: DATA_SOURCE, useFactory: () => ds.initialize() }, DataSourceLifecycle],
    })
    class AppModule {}

    const app = await NestFactory.create(AppModule, { logger: false });
    await app.listen(0, '127.0.0.1');
    return { app, ds, url: (await app.getUrl()).replace('[::1]', '127.0.0.1') };
  }

  async function call(s: Started, path: string, method = 'GET'): Promise<{ status: number; body: string }> {
    const res = await fetch(`${s.url}${path}`, { method });
    return { status: res.status, body: await res.text() };
  }

  const settle = () => delay(30); // let 'finish' listeners run
  const lensWith = (options: SQLOrbitOptions, env: string) => new SQLOrbit({ slowQueryThresholdMs: 200, ...options }, silentLogger, { NODE_ENV: env });

  /**
   * A duration is wall-clock time, so no statement has an upper bound on a loaded machine (as in M1-GATE's Prisma and MikroORM tests):
   * the one designated slow statement, /slow's SLEEP(0.3), is checked through its own request, and the counts against the recorded
   * events' own measured durations instead of an assumed total.
   */
  function checkSlowQueries(lens: SQLOrbit, snap: ReturnType<SQLOrbit['snapshot']>): void {
    const recorded: QueryEvent[] = lens.store.getEvents();
    for (const e of recorded) assert.equal(e.slow, e.durationMs >= 200, `${e.durationMs} ms`);
    assert.equal(snap.summary.slowQueries, recorded.filter((e) => e.slow).length);
    const slow = snap.endpoints.find((x) => x.endpoint === 'GET /slow');
    assert.deepEqual([slow?.queries, slow?.slowQueries], [1, 1], 'the designated slow statement, slow and in its request');
  }

  before(async () => {
    // Schema and seed data from the example application itself, with SQLOrbit off.
    const ex = await createExampleApp({ db: db!, sqlOrbit: { enabled: false }, resetSchema: true, logger: false });
    await ex.app.close();
  });

  it('dashboard: false: queries are attributed to their requests; slow, failed and N+1 queries are found; no dashboard route', async () => {
    const lens = lensWith({ enabled: true }, 'test');
    const s = await start(lens, { dashboard: false });
    try {
      const user = await call(s, '/users/3');
      assert.deepEqual([user.status, JSON.parse(user.body)], [200, { id: 3, name: 'carol' }]);
      assert.equal((await call(s, '/posts/n-plus-one')).status, 200);
      assert.equal((await call(s, '/slow')).status, 200);
      assert.equal((await call(s, '/errors/missing-table')).status, 500, 'the application\'s own error');
      assert.equal((await call(s, '/repeated/bulk-insert', 'POST')).status, 201, 'a transaction');
      assert.equal((await call(s, '/__sqlorbit/api/snapshot')).status, 404, 'no dashboard route');
      await settle();

      const snap = lens.snapshot();
      const byEndpoint = (e: string) => snap.endpoints.find((x) => x.endpoint === e);
      assert.equal(byEndpoint('GET /users/:id')?.queries, 1, 'request correlation');
      assert.equal(byEndpoint('GET /posts/n-plus-one')?.queries, 11);
      assert.equal(snap.summary.possibleNPlusOne, 1);
      assert.equal(snap.warnings.find((w) => w.kind === 'possible-n-plus-one')?.endpoint, 'GET /posts/n-plus-one');
      checkSlowQueries(lens, snap);
      assert.ok(
        snap.warnings.some((w) => w.kind === 'slow-query' && w.evidence.samples.some((x) => x.endpoint === 'GET /slow')),
        'the slow query belongs to its request',
      );
      assert.equal(snap.summary.errorQueries, 1);
      assert.equal(snap.warnings.find((w) => w.kind === 'query-error')?.evidence.samples[0]?.errorCategory, 'missing-object');
      assert.equal(snap.fingerprints.find((f) => f.statementType === 'INSERT')?.count, 10);
      assert.ok(!snap.endpoints.some((e) => e.endpoint.includes('__sqlorbit')), 'the 404 below the mount is the application\'s, under its catch-all template');
      assert.equal(lens.resources().pendingQueries, 0);
    } finally {
      await s.app.close();
      lens.close();
    }
    assert.equal(s.ds.isInitialized, false, 'shutdown closed the pool');
  });

  it('production profile: needs allowInProduction; restricted data; N+1 and slow queries on a sampled request; no dashboard', async () => {
    const refused = lensWith({ enabled: true, profile: 'production' }, 'production');
    assert.equal(refused.enabled, false, 'the profile does not authorize production by itself');
    const off = await start(refused, {});
    try {
      assert.equal((await call(off, '/users/3')).status, 200);
      assert.equal((await call(off, '/__sqlorbit/')).status, 404);
      await settle();
      assert.equal(refused.store.counters.requests, 0);
    } finally {
      await off.app.close();
      refused.close();
    }

    // sampleRate 1 overrides the profile's 0.05, so that the sampled requests here are deterministic.
    const lens = lensWith({ enabled: true, allowInProduction: true, profile: 'production', sampleRate: 1 }, 'production');
    const s = await start(lens, {});
    try {
      assert.equal((await call(s, '/posts/n-plus-one')).status, 200);
      assert.equal((await call(s, '/slow')).status, 200);
      assert.equal((await call(s, '/errors/missing-table')).status, 500);
      assert.deepEqual(JSON.parse((await call(s, '/users/3')).body), { id: 3, name: 'carol' });
      assert.equal((await call(s, '/__sqlorbit/api/snapshot')).status, 404, 'no dashboard by default');
      await settle();

      const snap = lens.snapshot();
      assert.equal(snap.config.capture, 'restricted');
      assert.equal(snap.summary.possibleNPlusOne, 1);
      checkSlowQueries(lens, snap);
      assert.equal(snap.summary.errorQueries, 1);
      assert.ok(snap.endpoints.some((e) => e.endpoint === 'GET /users/:id'), 'route templates are kept');
      const json = JSON.stringify(snap);
      for (const text of ['`post`', '`user`', 'SLEEP', 'table_that_does_not_exist', 'carol', '/users/3']) assert.ok(!json.includes(text), `${text} is not retained`);
      assert.equal(lens.resources().pendingQueries, 0);
    } finally {
      await s.app.close();
      lens.close();
    }
  });

  it('PRD-13: a failing SQLOrbit changes no response, application error or query result', async () => {
    const lens = lensWith({ enabled: true }, 'test');
    const s = await start(lens, { dashboard: false });
    const escaped: unknown[] = [];
    const onEscape = (e: unknown) => escaped.push(e);
    process.on('unhandledRejection', onEscape);
    process.on('uncaughtException', onEscape);
    try {
      const begin = lens.beginRequest.bind(lens);
      lens.beginRequest = () => {
        throw new Error('synthetic SQLOrbit failure (begin)');
      };
      assert.deepEqual(JSON.parse((await call(s, '/users/3')).body), { id: 3, name: 'carol' });
      assert.equal((await call(s, '/errors/missing-table')).status, 500);
      lens.beginRequest = begin;
      lens.endRequest = () => {
        throw new Error('synthetic SQLOrbit failure (end)');
      };
      assert.deepEqual(JSON.parse((await call(s, '/users/4')).body), { id: 4, name: 'dave' });
      assert.equal((await call(s, '/users/999')).status, 404, 'the application\'s exception, unchanged');
      const rows = JSON.parse((await call(s, '/posts/n-plus-one')).body) as Array<{ posts: number }>;
      assert.deepEqual([rows.length, rows.every((r) => r.posts === 3)], [10, true]);
      await settle();
      assert.deepEqual(escaped, []);
    } finally {
      process.off('unhandledRejection', onEscape);
      process.off('uncaughtException', onEscape);
      await s.app.close();
      lens.close();
    }
  });

  it('reset empties the collected data and collection continues; close detaches', async () => {
    const lens = lensWith({ enabled: true }, 'test');
    const s = await start(lens, { dashboard: false });
    try {
      await call(s, '/posts/n-plus-one');
      await settle();
      assert.ok(lens.snapshot().summary.totalQueries > 0);
      lens.reset();
      assert.equal(lens.snapshot().summary.totalQueries, 0);
      await call(s, '/users/5');
      await settle();
      assert.equal(lens.snapshot().endpoints.find((e) => e.endpoint === 'GET /users/:id')?.queries, 1);
      lens.close();
      assert.equal(lens.closed, true);
      assert.deepEqual(JSON.parse((await call(s, '/users/6')).body), { id: 6, name: 'frank' }, 'the application keeps working after close');
      assert.equal(lens.resources().pendingQueries, 0);
    } finally {
      await s.app.close();
      lens.close();
    }
  });
});
