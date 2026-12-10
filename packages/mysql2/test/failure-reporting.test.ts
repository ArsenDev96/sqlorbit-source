import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import diagnosticsChannel from 'node:diagnostics_channel';
import { SQLOrbit } from '@sqlorbit/core';
import { instrumentMysql2 } from '@sqlorbit/mysql2';

/**
 * F-2: mysql2 publishes its queries on the `mysql2:query` TracingChannel. These tests drive Node's own TracingChannel
 * (traceSync, traceCallback, tracePromise), so the events arrive exactly as Node publishes them for mysql2. A failure is
 * recorded as failed whatever the thrown value, null and undefined included. Offline; synthetic markers only.
 */
const WITHHELD = '/* failed statements: SQL withheld */';
type Ctx = { query: string; values: unknown[]; database: string; serverAddress: string; serverPort: number };
const tc = (diagnosticsChannel as unknown as {
  tracingChannel(name: string): {
    traceSync<T>(fn: () => T, ctx: object): T;
    traceCallback(fn: (...a: unknown[]) => unknown, position: number, ctx: object, thisArg: unknown, ...args: unknown[]): unknown;
    tracePromise<T>(fn: () => Promise<T>, ctx: object): Promise<T>;
  };
}).tracingChannel('mysql2:query');

async function run(name: string, drive: (ctx: Ctx) => Promise<void> | void) {
  const lens = new SQLOrbit({ enabled: true }, { warn() {}, error() {} }, { NODE_ENV: 'test' });
  const dispose = instrumentMysql2(lens);
  const ctx: Ctx = { query: `SELECT * FROM t WHERE api_key = marker_${name}`, values: [], database: 'd', serverAddress: 'h', serverPort: 3306 };
  try {
    await drive(ctx);
  } catch {
    // the application's view is checked per case
  }
  await new Promise((r) => setImmediate(r));
  dispose();
  const events = lens.store.getEvents();
  const text = JSON.stringify(lens.snapshot());
  lens.close();
  return { events, text };
}

const expectFailed = (r: Awaited<ReturnType<typeof run>>) => {
  assert.equal(r.events.length, 1);
  assert.deepEqual([r.events[0]?.success, r.events[0]?.info.sql], [false, WITHHELD]);
  assert.doesNotMatch(r.text, /marker_/);
};

describe('@sqlorbit/mysql2: failure reporting (F-2)', () => {
  for (const [label, value] of [['null', null], ['undefined', undefined], ['an Error', new Error('cannot enqueue')]] as const) {
    it(`a synchronous throw of ${label} is recorded as failed`, async () => {
      let seen: unknown = 'not thrown';
      const r = await run(`sync_${label.replace(/\W/g, '_')}`, (ctx) => {
        try {
          tc.traceSync(() => {
            throw value;
          }, ctx);
        } catch (e) {
          seen = e;
        }
      });
      assert.equal(seen, value, 'the application receives the same value');
      expectFailed(r);
    });

    it(`a promise rejected with ${label} is recorded as failed`, async () => {
      expectFailed(await run(`promise_${label.replace(/\W/g, '_')}`, (ctx) => tc.tracePromise(() => Promise.reject(value), ctx).then(() => undefined)));
    });
  }

  it('a callback error is a failure; a callback without error a success', async () => {
    const err = Object.assign(new Error('Unknown column'), { code: 'ER_BAD_FIELD_ERROR', errno: 1054, sqlState: '42S22' });
    const failed = await run('cb_err', (ctx) => new Promise<void>((resolve) => tc.traceCallback((cb: unknown) => void setImmediate(() => (cb as (e: unknown) => void)(err)), 0, ctx, null, () => resolve())));
    expectFailed(failed);
    assert.equal(failed.events[0]?.error?.category, 'missing-object');
    const ok = await run('cb_ok', (ctx) => new Promise<void>((resolve) => tc.traceCallback((cb: unknown) => void setImmediate(() => (cb as (e: unknown, r: unknown) => void)(null, [])), 0, ctx, null, () => resolve())));
    assert.deepEqual(ok.events.map((e) => e.success), [true]);
  });

  it('a resolved promise is a success', async () => {
    const r = await run('promise_ok', (ctx) => tc.tracePromise(() => Promise.resolve([]), ctx).then(() => undefined));
    assert.deepEqual(r.events.map((e) => e.success), [true]);
  });
});
