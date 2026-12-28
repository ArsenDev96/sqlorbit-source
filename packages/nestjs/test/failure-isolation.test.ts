import 'reflect-metadata';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { Controller, Get, HttpException, Inject, Module, Param, type INestApplication } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { SQLOrbit, type SQLOrbitOptions } from '@sqlorbit/core';
import { SQLORBIT, SQLOrbitContextMiddleware, SQLOrbitModule, type SQLOrbitModuleOptions } from '@sqlorbit/nestjs';

/**
 * Production readiness milestone M5 (PRD-13): a failure inside SQLOrbit's NestJS request tracking must not reach the
 * application's request. Every failure here is induced deliberately by replacing a method of the SQLOrbit instance;
 * the request carries a synthetic canary in its path and query string. Covers the module with and without a dashboard.
 */
const TOKEN = randomBytes(32).toString('base64url');
const CANARY = 'zqm5canary';

class InducedFailure extends Error {
  constructor(where: string) {
    super(`induced failure in ${where} ${CANARY}`);
  }
}

class ApplicationError extends Error {}

/** Collects every log line, so a test can check that nothing of the request reached a log. */
function recordingLogger() {
  const lines: string[] = [];
  return { lines, logger: { warn: (m: string) => lines.push(m), error: (m: string) => lines.push(m), info: (m: string) => lines.push(m) } };
}

const lensWith = (logger: { warn(m: string): void; error(m: string): void }, options: SQLOrbitOptions = {}) =>
  new SQLOrbit({ enabled: true, ...options }, logger, { NODE_ENV: 'test' });

/** Fails `method` of the instance whenever it is called, and counts the calls. */
function failing(lens: SQLOrbit, method: 'beginRequest' | 'endRequest'): { calls: number } {
  const state = { calls: 0 };
  (lens as unknown as Record<string, unknown>)[method] = () => {
    state.calls++;
    throw new InducedFailure(method);
  };
  return state;
}

/** Fails the request scope's run() before it calls the continuation. */
function failingRun(lens: SQLOrbit): { calls: number } {
  const state = { calls: 0 };
  (lens.context as unknown as { run: unknown }).run = () => {
    state.calls++;
    throw new InducedFailure('context.run');
  };
  return state;
}

// ---------------------------------------------------------------------------------------------------------------------
// Direct calls: deterministic checks of the continuation, independent of Nest's and Express's error handling.
// ---------------------------------------------------------------------------------------------------------------------

function fakeExchange(url = `/items/7?token=${CANARY}`) {
  const req = { method: 'GET', url, originalUrl: url, headers: {}, route: { path: '/items/:id' }, baseUrl: '' };
  const res = Object.assign(new EventEmitter(), { statusCode: 200 });
  return { req, res };
}

for (const path of ['__sqlorbit', '']) {
  const label = path === '' ? 'without a dashboard' : 'with a dashboard';

  describe(`PRD-13: SQLOrbitContextMiddleware isolates SQLOrbit failures (direct calls, ${label})`, () => {
    let uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    beforeEach(() => {
      uncaught = [];
      process.on('uncaughtException', onUncaught);
      process.on('unhandledRejection', onUncaught);
    });
    afterEach(() => {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUncaught);
    });

    it('beginRequest throws: the continuation runs exactly once, outside any scope', () => {
      const { lines, logger } = recordingLogger();
      const lens = lensWith(logger);
      const begin = failing(lens, 'beginRequest');
      const mw = new SQLOrbitContextMiddleware(lens, path);
      const { req, res } = fakeExchange();
      let nextCalls = 0;
      let scoped: unknown = 'not called';
      assert.doesNotThrow(() =>
        mw.use(req as never, res as never, () => {
          nextCalls++;
          scoped = lens.context.current();
        }),
      );
      assert.equal(begin.calls, 1);
      assert.equal(nextCalls, 1);
      assert.equal(scoped, undefined, 'no request scope was opened');
      res.emit('finish');
      res.emit('close');
      assert.deepEqual(uncaught, []);
      assert.ok(!lines.some((l) => l.includes(CANARY) || l.includes('/items/7')), 'nothing of the request is logged');
    });

    it('endRequest throws in the response\'s finish and close events: no exception escapes the event', () => {
      const { lines, logger } = recordingLogger();
      const lens = lensWith(logger);
      const end = failing(lens, 'endRequest');
      const mw = new SQLOrbitContextMiddleware(lens, path);
      const { req, res } = fakeExchange();
      let nextCalls = 0;
      mw.use(req as never, res as never, () => nextCalls++);
      assert.equal(nextCalls, 1);
      // EventEmitter.emit runs listeners synchronously: a listener that throws makes emit() throw, which inside a real
      // response becomes an uncaught exception of the process.
      assert.doesNotThrow(() => res.emit('finish'));
      assert.doesNotThrow(() => res.emit('close'));
      assert.ok(end.calls >= 1);
      assert.deepEqual(uncaught, []);
      assert.ok(!lines.some((l) => l.includes(CANARY) || l.includes('/items/7')));
    });

    it('the request scope fails to open: the continuation runs exactly once', () => {
      const { logger } = recordingLogger();
      const lens = lensWith(logger);
      const run = failingRun(lens);
      const mw = new SQLOrbitContextMiddleware(lens, path);
      const { req, res } = fakeExchange();
      let nextCalls = 0;
      assert.doesNotThrow(() => mw.use(req as never, res as never, () => nextCalls++));
      assert.equal(run.calls, 1);
      assert.equal(nextCalls, 1);
    });

    it('an exception of the application from the continuation is rethrown unchanged and the continuation is not repeated', () => {
      const { logger } = recordingLogger();
      const lens = lensWith(logger);
      const mw = new SQLOrbitContextMiddleware(lens, path);
      const { req, res } = fakeExchange();
      const appError = new ApplicationError('from the application');
      let nextCalls = 0;
      assert.throws(
        () =>
          mw.use(req as never, res as never, () => {
            nextCalls++;
            throw appError;
          }),
        (err) => err === appError,
      );
      assert.equal(nextCalls, 1);
    });

    it('the enabled check itself throws: the continuation runs exactly once', () => {
      const { logger } = recordingLogger();
      const lens = lensWith(logger);
      Object.defineProperty(lens, 'enabled', { configurable: true, get: () => { throw new InducedFailure('enabled'); } });
      const mw = new SQLOrbitContextMiddleware(lens, path);
      const { req, res } = fakeExchange();
      let nextCalls = 0;
      assert.doesNotThrow(() => mw.use(req as never, res as never, () => nextCalls++));
      assert.equal(nextCalls, 1);
    });

    it('without failures, the request is tracked and recorded once', () => {
      const { logger } = recordingLogger();
      const lens = lensWith(logger);
      const mw = new SQLOrbitContextMiddleware(lens, path);
      const { req, res } = fakeExchange();
      let nextCalls = 0;
      mw.use(req as never, res as never, () => {
        nextCalls++;
        lens.record({ sql: 'SELECT 1 FROM zq_t WHERE id = ?', parameters: [1], durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'fake' });
      });
      res.emit('finish');
      res.emit('close');
      assert.equal(nextCalls, 1);
      const snap = lens.snapshot();
      assert.equal(snap.summary.requests, 1);
      assert.equal(snap.endpoints[0]?.endpoint, 'GET /items/:id');
    });

    it('M5.1: one listener finishes the request once, on finish followed by close and on close alone (aborted)', () => {
      const { logger } = recordingLogger();
      const lens = lensWith(logger);
      let ends = 0;
      const endRequest = lens.endRequest.bind(lens);
      (lens as unknown as { endRequest: typeof endRequest }).endRequest = (...args) => {
        ends++;
        endRequest(...args);
      };
      const mw = new SQLOrbitContextMiddleware(lens, path);
      const done = fakeExchange();
      mw.use(done.req as never, done.res as never, () => undefined);
      done.res.emit('finish');
      done.res.emit('close');
      assert.equal(ends, 1, 'finish then close: finished once');
      const aborted = fakeExchange();
      mw.use(aborted.req as never, aborted.res as never, () => undefined);
      aborted.res.emit('close');
      assert.equal(ends, 2, 'close alone: finished once');
      assert.equal(lens.snapshot().summary.requests, 2);
      assert.deepEqual(uncaught, []);
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// A real Nest application: the response, the status and the application's own exceptions are unchanged.
// ---------------------------------------------------------------------------------------------------------------------

@Controller('items')
class ItemsController {
  calls = 0;
  constructor(@Inject(SQLORBIT) private readonly lens: SQLOrbit) {}

  @Get('teapot')
  teapot() {
    this.calls++;
    throw new HttpException({ app: 'teapot' }, 418);
  }

  @Get(':id')
  one(@Param('id') id: string) {
    this.calls++;
    this.lens.record({ sql: 'SELECT * FROM zq_price WHERE item_id = ?', parameters: [id], durationMs: 1, startedAt: Date.now(), engine: 'mariadb', source: 'fake' });
    return { id };
  }
}

function get(url: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(url, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function start(lens: SQLOrbit, options: Partial<SQLOrbitModuleOptions>): Promise<{ app: INestApplication; url: string; controller: ItemsController }> {
  @Module({ imports: [SQLOrbitModule.forRoot({ sqlOrbit: lens, ...options } as SQLOrbitModuleOptions)], controllers: [ItemsController] })
  class AppModule {}
  const app = await NestFactory.create(AppModule, { logger: false });
  await app.listen(0, '127.0.0.1');
  return { app, url: (await app.getUrl()).replace('[::1]', '127.0.0.1'), controller: app.get(ItemsController) };
}

const configurations: Array<[string, Partial<SQLOrbitModuleOptions>]> = [
  ['with a dashboard', { auth: { token: TOKEN } }],
  ['without a dashboard', { dashboard: false }],
];

for (const [label, options] of configurations) {
  describe(`PRD-13: a Nest application is unaffected by SQLOrbit failures (${label})`, () => {
    let uncaught: unknown[] = [];
    const onUncaught = (err: unknown) => uncaught.push(err);
    beforeEach(() => {
      uncaught = [];
      process.on('uncaughtException', onUncaught);
      process.on('unhandledRejection', onUncaught);
    });
    afterEach(() => {
      process.off('uncaughtException', onUncaught);
      process.off('unhandledRejection', onUncaught);
    });

    for (const method of ['beginRequest', 'endRequest'] as const) {
      it(`${method} throws: responses and the application's exceptions are unchanged, the handler runs once`, async () => {
        const { lines, logger } = recordingLogger();
        const lens = lensWith(logger);
        const { app, url, controller } = await start(lens, options);
        try {
          const failure = failing(lens, method);
          const ok = await get(`${url}/items/5?token=${CANARY}`);
          assert.deepEqual([ok.status, JSON.parse(ok.body)], [200, { id: '5' }]);
          const teapot = await get(`${url}/items/teapot?token=${CANARY}`);
          assert.deepEqual([teapot.status, JSON.parse(teapot.body)], [418, { app: 'teapot' }], 'the application exception is not replaced');
          assert.equal(controller.calls, 2, 'each handler ran exactly once');
          await new Promise((r) => setTimeout(r, 20)); // let finish/close listeners run
          assert.ok(failure.calls >= 2);
          assert.deepEqual(uncaught, [], 'no uncaught exception or unhandled rejection');
          assert.ok(!lines.some((l) => l.includes(CANARY)), 'nothing of the request is logged');
        } finally {
          await app.close();
          lens.close();
        }
      });
    }

    it('after a failing request, later requests are tracked normally', async () => {
      const { logger } = recordingLogger();
      const lens = lensWith(logger);
      const { app, url } = await start(lens, options);
      try {
        const original = lens.beginRequest.bind(lens);
        let fail = true;
        (lens as unknown as { beginRequest: unknown }).beginRequest = (m: string, p: string) => {
          if (fail) {
            fail = false;
            throw new InducedFailure('beginRequest');
          }
          return original(m, p);
        };
        assert.equal((await get(`${url}/items/1`)).status, 200);
        assert.equal((await get(`${url}/items/2`)).status, 200);
        await new Promise((r) => setTimeout(r, 20));
        const snap = lens.snapshot();
        assert.equal(snap.summary.requests, 1, 'the second request is tracked');
        assert.equal(snap.endpoints.find((e) => e.endpoint === 'GET /items/:id')?.queries, 1, 'its query is attributed to it');
      } finally {
        await app.close();
        lens.close();
      }
    });
  });
}
