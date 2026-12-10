import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SQLOrbit } from '@sqlorbit/core';
import { instrumentPrisma } from '@sqlorbit/prisma';

/**
 * F-2: a Prisma driver-adapter statement that throws synchronously or rejects is recorded as failed whatever the value,
 * null and undefined included. Offline: a factory with the driver-adapter contract. Synthetic markers only.
 */
const WITHHELD = '/* failed statements: SQL withheld */';

async function run(name: string, queryRaw: (q: unknown) => unknown) {
  const lens = new SQLOrbit({ enabled: true }, { warn() {}, error() {} }, { NODE_ENV: 'test' });
  const so = instrumentPrisma(lens);
  const base = { provider: 'postgres', adapterName: '@prisma/adapter-pg' };
  const adapter = { ...base, queryRaw, executeRaw: queryRaw, startTransaction: async () => ({}), dispose: async () => undefined };
  const factory = so.adapter({ ...base, connect: async () => adapter });
  const connected = (await factory.connect()) as { queryRaw(q: unknown): unknown };
  let outcome: { threw: boolean; value?: unknown } = { threw: false };
  try {
    await connected.queryRaw({ sql: `SELECT * FROM t WHERE api_key = marker_${name}`, args: [], argTypes: [] });
  } catch (value) {
    outcome = { threw: true, value };
  }
  so.dispose();
  const events = lens.store.getEvents();
  const text = JSON.stringify(lens.snapshot());
  lens.close();
  return { events, text, outcome };
}

describe('@sqlorbit/prisma: failure reporting (F-2)', () => {
  for (const [label, value] of [['undefined', undefined], ['null', null], ['an Error', Object.assign(new Error('x'), { name: 'DriverAdapterError', cause: { originalCode: '42703' } })]] as const) {
    for (const form of ['synchronous throw', 'rejection'] as const) {
      it(`a ${form} of ${label} is recorded as failed, SQL withheld; the application sees the same value`, async () => {
        const r = await run(`${form}_${label}`.replace(/\W/g, '_'), form === 'rejection' ? () => Promise.reject(value) : () => {
          throw value;
        });
        assert.deepEqual(r.outcome, { threw: true, value });
        assert.equal(r.events.length, 1);
        assert.deepEqual([r.events[0]?.success, r.events[0]?.info.sql], [false, WITHHELD]);
        assert.doesNotMatch(r.text, /marker_/);
      });
    }
  }

  it('a resolved statement is a success', async () => {
    const r = await run('ok', async () => ({ columnNames: [], columnTypes: [], rows: [] }));
    assert.deepEqual(r.events.map((e) => e.success), [true]);
  });
});

/**
 * R-2: commit() / rollback() of an adapter that runs the statement itself (usePhantomQuery). A synchronous throw or a
 * rejection is recorded exactly once as a failed operation of the transaction's request, SQL withheld, whatever the
 * value; a success is recorded once; without usePhantomQuery nothing is recorded here (Prisma sends COMMIT / ROLLBACK
 * through executeRaw, recorded there).
 */
describe('@sqlorbit/prisma: transaction commit / rollback failures (R-2)', () => {
  type Tx = { commit(): unknown; rollback(): unknown };
  async function runTx(method: 'commit' | 'rollback', impl: () => unknown, phantom = true) {
    const lens = new SQLOrbit({ enabled: true }, { warn() {}, error() {} }, { NODE_ENV: 'test' });
    const so = instrumentPrisma(lens);
    const base = { provider: 'postgres', adapterName: '@prisma/adapter-test' };
    const tx = { options: { usePhantomQuery: phantom }, queryRaw: async () => ({ columnNames: [], columnTypes: [], rows: [] }), executeRaw: async () => 0, commit: impl, rollback: impl };
    const adapter = { ...base, queryRaw: tx.queryRaw, executeRaw: tx.executeRaw, startTransaction: async () => tx, dispose: async () => undefined };
    const factory = so.adapter({ ...base, connect: async () => adapter });
    const connected = (await factory.connect()) as { startTransaction(): Promise<Tx> };
    const ctx = lens.beginRequest('POST', '/tx');
    const other = lens.beginRequest('GET', '/other');
    let outcome: { threw: boolean; value?: unknown; sync?: boolean } = { threw: false };
    await lens.context.run(ctx, async () => {
      const t = await connected.startTransaction();
      // The commit itself runs in another request's context: the transaction's request owns it.
      await lens.context.run(other, async () => {
        let sync = true;
        try {
          const p = t[method]();
          sync = false;
          await p;
        } catch (value) {
          outcome = { threw: true, value, sync };
        }
      });
    });
    const events = lens.store.getEvents();
    const text = JSON.stringify([events.map((e) => ({ ...e, request: e.request?.id })), lens.snapshot()]);
    const stats = so.stats();
    so.dispose();
    lens.close();
    return { events, text, outcome, ctx, other, stats };
  }

  for (const method of ['commit', 'rollback'] as const) {
    for (const [label, value] of [['undefined', undefined], ['null', null], ['an Error', Object.assign(new Error('x secret_tx_marker'), { name: 'DriverAdapterError', cause: { originalCode: '40001' } })]] as const) {
      it(`a synchronous throw of ${label} from ${method}() is recorded once as failed; the application sees the same value`, async () => {
        const r = await runTx(method, () => {
          throw value;
        });
        assert.deepEqual(r.outcome, { threw: true, value, sync: true });
        assert.equal(r.events.length, 1);
        const e = r.events[0]!;
        assert.deepEqual([e.success, e.info.sql, e.info.sqlWithheld, e.request === r.ctx], [false, WITHHELD, true, true]);
        assert.deepEqual([r.ctx.queryCount, r.ctx.errorCount, r.other.queryCount, r.other.errorCount, r.stats.recorded, r.stats.failed], [1, 1, 0, 0, 1, 1]);
        assert.doesNotMatch(r.text, /secret_tx_marker|COMMIT|ROLLBACK/);
      });
      it(`a rejection with ${label} from ${method}() is recorded once as failed`, async () => {
        const r = await runTx(method, () => Promise.reject(value));
        assert.deepEqual(r.outcome, { threw: true, value, sync: false });
        assert.equal(r.events.length, 1);
        assert.deepEqual([r.events[0]!.success, r.events[0]!.info.sql, r.events[0]!.request === r.ctx], [false, WITHHELD, true]);
        assert.deepEqual([r.ctx.errorCount, r.stats.failed], [1, 1]);
      });
    }
    it(`a successful ${method}() is recorded once as a success`, async () => {
      const r = await runTx(method, async () => undefined);
      assert.deepEqual(r.outcome, { threw: false });
      assert.deepEqual(r.events.map((e) => [e.success, e.info.sql, e.request === r.ctx]), [[true, method.toUpperCase(), true]]);
      assert.deepEqual([r.ctx.queryCount, r.ctx.errorCount, r.stats.failed], [1, 0, 0]);
    });
    it(`without usePhantomQuery, ${method}() is passed through and not recorded, a synchronous throw included`, async () => {
      const r = await runTx(method, () => {
        throw undefined;
      }, false);
      assert.deepEqual(r.outcome, { threw: true, value: undefined, sync: true });
      assert.equal(r.events.length, 0);
    });
  }
});
