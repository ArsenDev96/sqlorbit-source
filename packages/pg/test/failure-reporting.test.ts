import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SQLOrbit, type QueryEvent } from '@sqlorbit/core';
import { instrumentPg } from '@sqlorbit/pg';

/**
 * F-2: a rejected pg query is recorded as failed whatever the rejection reason, null and undefined included, and its
 * SQL withheld. Offline: a client object with pg's query() contract, no server. Synthetic markers only.
 */
const WITHHELD = '/* failed statements: SQL withheld */';
const sqlFor = (m: string) => `SELECT * FROM t WHERE api_key = marker_${m} AND note = 'lit_${m}'`;

async function run(name: string, query: (sql: string, cb?: (err: unknown, res?: unknown) => void) => unknown, form: 'promise' | 'callback') {
  const lens = new SQLOrbit({ enabled: true }, { warn() {}, error() {} }, { NODE_ENV: 'test' });
  const client = { connect() {}, query };
  instrumentPg(client, lens);
  let outcome: { rejected: boolean; reason?: unknown } = { rejected: false };
  if (form === 'promise') {
    try {
      await (client.query(sqlFor(name)) as Promise<unknown>);
    } catch (reason) {
      outcome = { rejected: true, reason };
    }
  } else {
    await new Promise<void>((resolve) => client.query(sqlFor(name), (err) => (err ? (outcome = { rejected: true, reason: err }) : undefined, resolve())));
  }
  const events = lens.store.getEvents();
  const text = JSON.stringify([events.map((e) => ({ ...e, request: undefined })), lens.snapshot()]);
  lens.close();
  return { events, text, outcome };
}

describe('@sqlorbit/pg: failure reporting (F-2)', () => {
  for (const [label, reason] of [['undefined', undefined], ['null', null], ['an Error', Object.assign(new Error('column "marker" does not exist'), { code: '42703' })]] as const) {
    it(`a promise rejected with ${label} is recorded as failed, SQL withheld; the application sees the same reason`, async () => {
      const r = await run(`p_${label}`.replace(/\W/g, '_'), () => Promise.reject(reason), 'promise');
      assert.deepEqual(r.outcome, { rejected: true, reason });
      assert.equal(r.events.length, 1);
      const e = r.events[0] as QueryEvent;
      assert.equal(e.success, false);
      assert.equal(e.info.sql, WITHHELD);
      assert.doesNotMatch(r.text, /marker_|lit_/);
      if (reason === null || reason === undefined) assert.deepEqual(e.error, { category: 'unknown', code: undefined, errno: undefined, sqlState: undefined, message: 'Unknown error' });
    });
  }

  it('a resolved promise is a success', async () => {
    const r = await run('resolved', () => Promise.resolve({ rows: [] }), 'promise');
    assert.deepEqual(r.events.map((e) => e.success), [true]);
  });

  it('callback form: an Error is a failure, a null or undefined err a success', async () => {
    const failed = await run('cb_error', (_sql, cb) => void setImmediate(() => cb!(Object.assign(new Error('x'), { code: '42P01' }))), 'callback');
    assert.deepEqual([failed.events[0]?.success, failed.events[0]?.info.sql, failed.events[0]?.error?.category], [false, WITHHELD, 'missing-object']);
    for (const err of [null, undefined]) {
      const ok = await run(`cb_ok_${String(err)}`, (_sql, cb) => void setImmediate(() => cb!(err, { rows: [] })), 'callback');
      assert.deepEqual(ok.events.map((e) => e.success), [true]);
    }
  });

  it('callback form (R-3): a falsy err that is not null or undefined (0, empty string, false) is recorded as a failure', async () => {
    for (const [label, err] of [['zero', 0], ['empty', ''], ['false', false]] as const) {
      const r = await run(`cb_falsy_${label}`, (_sql, cb) => void setImmediate(() => cb!(err)), 'callback');
      assert.deepEqual(r.outcome, { rejected: false });
      assert.equal(r.events.length, 1);
      assert.deepEqual([r.events[0]?.success, r.events[0]?.info.sql, r.events[0]?.error?.category], [false, WITHHELD, 'unknown']);
      assert.doesNotMatch(r.text, /marker_|lit_/);
    }
  });

  it('a synchronous throw of client.query() itself propagates unchanged and is not recorded (documented)', () => {
    for (const form of ['promise', 'callback'] as const) {
      const thrown = new TypeError('invalid arguments');
      const lens = new SQLOrbit({ enabled: true }, { warn() {}, error() {} }, { NODE_ENV: 'test' });
      const client = {
        connect() {},
        query: (..._args: unknown[]): unknown => {
          throw thrown;
        },
      };
      instrumentPg(client, lens);
      assert.throws(() => (form === 'promise' ? client.query(sqlFor('sync')) : client.query(sqlFor('sync'), () => undefined)), (e) => e === thrown);
      assert.equal(lens.store.getEvents().length, 0);
      lens.close();
    }
  });
});
