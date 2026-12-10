import 'reflect-metadata';
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DataSource, type EntitySubscriberInterface } from 'typeorm';
import { SQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitSubscriber, instrumentDataSource } from '@sqlorbit/typeorm';

/**
 * G1 verification finding G1-08: the subscriber added by instrumentDataSource() stayed in the
 * DataSource after sqlOrbit.close(), and the subscriber class kept queuing queries, holding their
 * parameters, while its SQLOrbit instance was closed.
 */
const silent = { warn: () => undefined, error: () => undefined };
const lensOf = () => new SQLOrbit({ enabled: true }, silent, { NODE_ENV: 'test' });

/**
 * Step 236: a removed SQLOrbit subscriber stops at once but leaves `dataSource.subscribers` only once the current
 * dispatch has ended (a microtask later): TypeORM dispatches by iterating that array, and removing an element during a
 * dispatch makes it skip the next subscriber. Tests that check the array wait for that with afterDispatch(); tests that
 * read the live attachment take attachedOf(), which skips a removed subscriber still in the array.
 */
const afterDispatch = () => new Promise<void>((resolve) => setImmediate(resolve));

function attachedOf(ds: DataSource): EntitySubscriberInterface {
  const live = ds.subscribers.find((s) => {
    const instrumentation = (s.constructor as unknown as { instrumentation?: { state?: string } }).instrumentation;
    return instrumentation !== undefined && instrumentation.state !== 'disposed';
  });
  assert.ok(live, 'an attached SQLOrbit subscriber');
  return live;
}

async function dataSource(subscribers: Array<new () => EntitySubscriberInterface> = []): Promise<DataSource> {
  const ds = new DataSource({ type: 'better-sqlite3', database: ':memory:', subscribers });
  await ds.initialize();
  return ds;
}

class UnrelatedSubscriber implements EntitySubscriberInterface {
  calls = 0;
  beforeQuery(): void {
    this.calls++;
  }
}

describe('G1-08: TypeORM instrumentation ends with sqlOrbit.close()', () => {
  it('close() removes the subscriber; later queries are not recorded; unrelated subscribers stay', async () => {
    const ds = await dataSource();
    const unrelated = new UnrelatedSubscriber();
    (ds.subscribers as EntitySubscriberInterface[]).push(unrelated);
    const lens = lensOf();
    instrumentDataSource(ds, lens);
    await ds.query('SELECT 1');
    assert.equal(lens.store.eventCount, 1);
    const before = ds.subscribers.length;
    lens.close();
    await afterDispatch();
    assert.equal(ds.subscribers.length, before - 1, 'the SQLOrbit subscriber is gone');
    assert.ok(ds.subscribers.includes(unrelated), 'the application\'s subscriber is kept');
    await ds.query('SELECT 2');
    assert.equal(lens.store.eventCount, 1, 'nothing recorded after close');
    assert.equal(unrelated.calls, 2);
    await ds.destroy();
  });

  it('attach, close, attach a new instance: only the live instance records', async () => {
    const ds = await dataSource();
    const first = lensOf();
    instrumentDataSource(ds, first);
    first.close();
    const second = lensOf();
    const detach = instrumentDataSource(ds, second);
    await ds.query('SELECT 1');
    assert.equal(first.store.eventCount, 0);
    assert.equal(second.store.eventCount, 1);
    detach();
    await ds.query('SELECT 2');
    assert.equal(second.store.eventCount, 1, 'detached');
    detach(); // idempotent
    second.close();
    await ds.destroy();
  });

  it('a subscriber registered through the "subscribers" option stops queuing once its instance is closed', async () => {
    const lens = lensOf();
    const Subscriber = createSQLOrbitSubscriber(lens);
    const ds = await dataSource([Subscriber]);
    await ds.query('SELECT 1');
    assert.equal(lens.store.eventCount, 1);
    lens.close();
    const subscriber = ds.subscribers.find((s) => s instanceof Subscriber) as unknown as { beforeQuery(e: object): void };
    // The queue of started queries is private; read it to check nothing is held after close.
    const state = (Subscriber as unknown as { instrumentation: { pending?: WeakMap<object, unknown[]> } }).instrumentation;
    const runner = {};
    for (let i = 0; i < 100; i++) subscriber.beforeQuery({ query: 'SELECT ?', parameters: ['ZQX-secret'], queryRunner: runner });
    assert.equal(state.pending?.get(runner)?.length ?? 0, 0, 'no parameters are held for a closed instance');
    await ds.query('SELECT 2');
    assert.equal(lens.store.eventCount, 1, 'nothing recorded after close');
    await ds.destroy();
  });
});

interface SyntheticSubscriber {
  beforeQuery(event: object): void;
  afterQuery(event: object): void;
}

function instrumentationOf(subscriber: SyntheticSubscriber): { pending?: WeakMap<object, unknown[]> } {
  return (subscriber.constructor as unknown as { instrumentation: { pending?: WeakMap<object, unknown[]> } }).instrumentation;
}

function syntheticDataSource(): DataSource {
  return { isInitialized: true, subscribers: [] } as unknown as DataSource;
}

describe('TypeORM pending query cleanup', () => {
  it('releases the pending queue on close, including when there is no query runner', () => {
    const lens = lensOf();
    const Subscriber = createSQLOrbitSubscriber(lens);
    const subscriber = new Subscriber() as unknown as SyntheticSubscriber;
    const state = instrumentationOf(subscriber);
    const runner = {};
    const running = { query: 'SELECT ?', parameters: [1], success: true, queryRunner: runner };
    const runnerless = { query: 'SELECT ?', parameters: [2], success: true };
    subscriber.beforeQuery(running);
    subscriber.beforeQuery(runnerless);
    assert.equal(state.pending?.has(runner), true);

    lens.close();

    assert.equal(state.pending, undefined, 'the entire queue, including its fallback entry, is released');
    subscriber.afterQuery(running);
    subscriber.afterQuery(runnerless);
    assert.equal(lens.store.eventCount, 0);
  });

  it('disposes only its own queue and preserves interleaved completions on another attachment', async () => {
    const lens = lensOf();
    const first = syntheticDataSource();
    const second = syntheticDataSource();
    const detach = instrumentDataSource(first, lens);
    instrumentDataSource(second, lens);
    const disposed = first.subscribers[0] as unknown as SyntheticSubscriber;
    const live = second.subscribers[0] as unknown as SyntheticSubscriber;
    const runner = {};
    const running = { query: 'SELECT ?', parameters: [1], success: true, dataSource: first };
    const earlier = { ...running, parameters: [2], dataSource: second, queryRunner: runner };
    const later = { ...earlier, parameters: [3] };
    const requestA = lens.beginRequest('GET', '/a');
    const requestB = lens.beginRequest('GET', '/b');
    disposed.beforeQuery(running);
    lens.context.run(requestA, () => live.beforeQuery(earlier));
    lens.context.run(requestB, () => live.beforeQuery(later));

    detach();
    detach();

    // Step 232: `running` is still in flight, so the detached subscriber stays registered, counting only, until its
    // completion arrives (TypeORM delivers it only to registered subscribers). Its queue is released at once.
    assert.deepEqual(first.subscribers, [disposed], 'kept only to count the query still running');
    assert.equal(instrumentationOf(disposed).pending, undefined);
    disposed.afterQuery(running);
    assert.equal(lens.store.eventCount, 0);
    await afterDispatch();
    assert.equal(first.subscribers.length, 0, 'removed once nothing it saw start is in flight');
    assert.equal(instrumentationOf(live).pending?.get(runner)?.length, 2);
    live.afterQuery(later);
    live.afterQuery(earlier);
    assert.deepEqual(lens.store.getEvents().map((event) => event.request?.id), [requestB.id, requestA.id]);
    lens.close();
    assert.equal(instrumentationOf(live).pending, undefined);
  });
});

/** Delivers an event to the subscribers registered now, as TypeORM's Broadcaster does: a new event object per subscriber, the same parameters reference. */
function broadcast(ds: DataSource, hook: 'beforeQuery' | 'afterQuery', event: object): void {
  for (const s of ds.subscribers as unknown as Array<Partial<SyntheticSubscriber>>) s[hook]?.({ ...event });
}

/** The parameter digest SQLOrbit computes for `sql` and `parameters`, from a separate instance (the key is per process). */
function digestOf(sql: string, parameters: unknown[]): string | undefined {
  const reference = lensOf();
  reference.record({ sql, parameters, durationMs: 1, startedAt: Date.now(), engine: 'better-sqlite3', source: 'typeorm' });
  const hash = reference.store.getEvents()[0]?.paramHash;
  reference.close();
  return hash;
}

/** A synthetic initialized DataSource whose type selects SQLite normalization, so recorded SELECTs carry a parameter digest. */
function sqliteDataSource(): DataSource {
  return { isInitialized: true, subscribers: [], options: { type: 'better-sqlite3' } } as unknown as DataSource;
}

describe('TypeORM attachment boundaries', () => {
  it('a completion begun under an earlier attachment neither records nor consumes the replacement attachment\'s pending query', () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runner = {};
    const sql = 'SELECT ? AS fixture';
    const queryA = { query: sql, parameters: ['fixture-a'], queryRunner: runner, dataSource: ds };
    const queryB = { query: sql, parameters: ['fixture-b'], queryRunner: runner, dataSource: ds };
    const requestA = lens.beginRequest('GET', '/a');
    const requestB = lens.beginRequest('GET', '/b');

    const detachA = instrumentDataSource(ds, lens);
    lens.context.run(requestA, () => broadcast(ds, 'beforeQuery', queryA));
    detachA();
    instrumentDataSource(ds, lens);
    const replacement = attachedOf(ds) as unknown as SyntheticSubscriber;
    lens.context.run(requestB, () => broadcast(ds, 'beforeQuery', queryB));

    // TypeORM delivers A's late completion to the subscribers registered at completion time.
    lens.context.run(requestA, () => broadcast(ds, 'afterQuery', { ...queryA, success: true, executionTime: 1 }));
    assert.equal(lens.store.eventCount, 0, "A's late completion creates no event");
    assert.equal(instrumentationOf(replacement).pending?.get(runner)?.length, 1, "B's pending entry is not consumed");

    lens.context.run(requestB, () => broadcast(ds, 'afterQuery', { ...queryB, success: true, executionTime: 1 }));
    const events = lens.store.getEvents();
    assert.equal(events.length, 1, 'B is recorded exactly once');
    assert.equal(events[0]?.request?.id, requestB.id, 'B keeps its own request attribution');
    const digestB = digestOf(sql, queryB.parameters);
    assert.match(digestB ?? '', /^[0-9a-f]{16}$/);
    assert.equal(events[0]?.paramHash, digestB, 'B keeps its own bindings');
    assert.notEqual(digestB, digestOf(sql, queryA.parameters));
    assert.equal((replacement.constructor as unknown as { instrumentation: { unpaired: number } }).instrumentation.unpaired, 0, 'B was paired with its own start');
    lens.close();
  });

  // Step 232 contract: within one attachment, a completion whose start was released is recorded without a request
  // (`ambiguous`), not discarded. Only a possible execution of an earlier, detached attachment is discarded (once).
  it('a query evicted by maxPendingPerRunner is recorded without a request and does not take another query\'s start', () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runner = {};
    const evicted = { query: 'SELECT ?', parameters: ['fixture-x'], queryRunner: runner, dataSource: ds };
    const kept = { ...evicted, parameters: ['fixture-y'] };
    instrumentDataSource(ds, lens, { maxPendingPerRunner: 1 });
    const subscriber = ds.subscribers[0] as unknown as SyntheticSubscriber;
    const state = (subscriber.constructor as unknown as { instrumentation: { unpaired: number; dropped: number; discarded: number; ambiguous: number; pending?: WeakMap<object, unknown[]> } }).instrumentation;
    const requestX = lens.beginRequest('GET', '/x');
    const requestY = lens.beginRequest('GET', '/y');
    lens.context.run(requestX, () => broadcast(ds, 'beforeQuery', evicted));
    lens.context.run(requestY, () => broadcast(ds, 'beforeQuery', kept));
    assert.equal(state.dropped, 1);
    lens.context.run(requestY, () => broadcast(ds, 'afterQuery', { ...evicted, success: true, executionTime: 1 }));
    assert.equal(state.pending?.get(runner)?.length, 1, 'the kept query keeps its start');
    broadcast(ds, 'afterQuery', { ...kept, success: true, executionTime: 1 });
    const events = lens.store.getEvents();
    assert.deepEqual(events.map((event) => event.request?.id), [undefined, requestY.id], 'the evicted query is recorded without a request, not with the current one; the kept one keeps its request');
    assert.equal(events[0]?.durationMs, 1, "the evicted query's duration is TypeORM's executionTime");
    assert.equal(events[0]?.paramHash, digestOf('SELECT ?', evicted.parameters), 'the evicted query keeps its own bindings');
    assert.deepEqual([state.discarded, state.ambiguous, state.unpaired], [0, 1, 0]);
    lens.close();
  });

  it('a stale disposer leaves the replacement attachment and its pending queries intact', async () => {
    const lens = lensOf();
    const ds = syntheticDataSource();
    const runner = {};
    const query = { query: 'SELECT ?', parameters: ['fixture-b'], queryRunner: runner, dataSource: ds };

    const detachA = instrumentDataSource(ds, lens);
    detachA();
    const detachB = instrumentDataSource(ds, lens);
    const replacement = attachedOf(ds) as unknown as SyntheticSubscriber;
    broadcast(ds, 'beforeQuery', query);

    detachA();

    await afterDispatch();
    assert.deepEqual(ds.subscribers, [replacement], 'the replacement subscriber stays registered');
    assert.equal(instrumentationOf(replacement).pending?.get(runner)?.length, 1, "the replacement's pending query is kept");
    assert.equal(instrumentDataSource(ds, lens), detachB, 'a later attachment attempt returns the live registration');
    broadcast(ds, 'afterQuery', { ...query, success: true });
    assert.equal(lens.store.eventCount, 1);

    detachB();
    await afterDispatch();
    assert.equal(ds.subscribers.length, 0);
    assert.equal(instrumentationOf(replacement).pending, undefined);
    assert.notEqual(instrumentDataSource(ds, lens), detachB, 'after the live disposer runs, a new attachment is made');
    assert.equal(ds.subscribers.length, 1);
    lens.close();
    await afterDispatch();
    assert.equal(ds.subscribers.length, 0);
  });
});

interface InstrumentationState {
  pending?: WeakMap<object, unknown[]>;
  unpaired: number;
  dropped: number;
}

/** The instrumentation behind the attached SQLOrbit subscriber of `ds`. */
function stateOf(ds: DataSource): InstrumentationState {
  return (attachedOf(ds).constructor as unknown as { instrumentation: InstrumentationState }).instrumentation;
}

/** A successful completion of `query`, as TypeORM delivers it for drivers that pass one parameters reference to both hooks. */
const completed = (query: object) => ({ ...query, success: true, executionTime: 1 });

/** sql.js rebinds `parameters = parameters.map(...)` before afterQuery (TypeORM 0.3.31 and 1.1.2): the completion carries a new array. */
const sqljsCompleted = (query: { query: string; parameters?: unknown[] }) => ({ ...query, parameters: (query.parameters ?? []).map((p) => (p === undefined ? null : p)), success: true, executionTime: 1 });

const requestIds = (lens: SQLOrbit) => lens.store.getEvents().map((event) => event.request?.id);

describe('TypeORM query identity: attachments, runners, parameters and drivers', () => {
  it('a query evicted under an earlier attachment creates no event in the replacement and leaves its pending work intact', () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runner = {};
    const a = { query: 'SELECT ? AS fixture', parameters: ['fixture-a'], queryRunner: runner, dataSource: ds };
    const b = { ...a, parameters: ['fixture-b'] };
    const c = { ...a, parameters: ['fixture-c'] };
    const requestA = lens.beginRequest('GET', '/a');
    const requestC = lens.beginRequest('GET', '/c');
    const detach = instrumentDataSource(ds, lens, { maxPendingPerRunner: 1 });
    lens.context.run(requestA, () => broadcast(ds, 'beforeQuery', a));
    broadcast(ds, 'beforeQuery', b);
    assert.equal(stateOf(ds).dropped, 1, 'A was evicted');
    detach();
    instrumentDataSource(ds, lens, { maxPendingPerRunner: 1 });
    lens.context.run(requestC, () => broadcast(ds, 'beforeQuery', c));

    lens.context.run(requestA, () => broadcast(ds, 'afterQuery', completed(a)));
    assert.equal(lens.store.eventCount, 0, "the evicted query's late completion creates no event");
    assert.equal(stateOf(ds).pending?.get(runner)?.length, 1, "C's pending entry is intact");
    broadcast(ds, 'afterQuery', completed(b));
    assert.equal(lens.store.eventCount, 0, 'B, started under the earlier attachment, creates no event');
    broadcast(ds, 'afterQuery', completed(c));
    assert.deepEqual(requestIds(lens), [requestC.id], 'C is recorded once with its own request');
    lens.close();
  });

  for (const variant of ['one reused parameters array', 'no parameters'] as const) {
    it(`${variant} across a detach and re-attach: the earlier query never takes the replacement query's request`, () => {
      const lens = lensOf();
      const ds = sqliteDataSource();
      const runner = {};
      const x = variant === 'no parameters' ? { query: 'SELECT 1', queryRunner: runner, dataSource: ds } : { query: 'SELECT ?', parameters: ['fixture-shared'], queryRunner: runner, dataSource: ds };
      const y = { ...x };
      const requestX = lens.beginRequest('GET', '/x');
      const requestY = lens.beginRequest('GET', '/y');
      const detach = instrumentDataSource(ds, lens);
      lens.context.run(requestX, () => broadcast(ds, 'beforeQuery', x));
      detach();
      instrumentDataSource(ds, lens);
      lens.context.run(requestY, () => broadcast(ds, 'beforeQuery', y));
      lens.context.run(requestX, () => broadcast(ds, 'afterQuery', completed(x)));
      assert.equal(lens.store.eventCount, 0, "X's completion is not recorded under Y's start and request");
      lens.context.run(requestY, () => broadcast(ds, 'afterQuery', completed(y)));
      const ids = requestIds(lens);
      assert.ok(ids.length <= 1 && ids.every((id) => id === undefined || id === requestY.id), `no event takes another query's request: ${JSON.stringify(ids)}`);
      lens.close();
    });
  }

  for (const variant of ['no parameters', 'one reused parameters array'] as const) {
    it(`one runner shared by two requests, ${variant}, completing out of order: no event is attributed to the other request`, () => {
      const lens = lensOf();
      const ds = sqliteDataSource();
      const runner = {};
      const shared = ['fixture-shared'];
      const q1 = variant === 'no parameters' ? { query: 'SELECT 1', queryRunner: runner, dataSource: ds } : { query: 'SELECT ?', parameters: shared, queryRunner: runner, dataSource: ds };
      const q2 = { ...q1 };
      const r1 = lens.beginRequest('GET', '/1');
      const r2 = lens.beginRequest('GET', '/2');
      instrumentDataSource(ds, lens);
      lens.context.run(r1, () => broadcast(ds, 'beforeQuery', q1));
      lens.context.run(r2, () => broadcast(ds, 'beforeQuery', q2));
      lens.context.run(r2, () => broadcast(ds, 'afterQuery', completed(q2)));
      lens.context.run(r1, () => broadcast(ds, 'afterQuery', completed(q1)));
      assert.deepEqual(requestIds(lens), [undefined, undefined], 'indistinguishable executions of two requests are recorded without a request');
      assert.equal(stateOf(ds).pending?.get(runner)?.length ?? 0, 0);
      lens.close();
    });
  }

  it('indistinguishable executions of one request keep that request', () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runner = {};
    const q = { query: 'SELECT 1', queryRunner: runner, dataSource: ds };
    const request = lens.beginRequest('GET', '/one');
    instrumentDataSource(ds, lens);
    lens.context.run(request, () => {
      broadcast(ds, 'beforeQuery', q);
      broadcast(ds, 'beforeQuery', q);
    });
    broadcast(ds, 'afterQuery', completed(q));
    broadcast(ds, 'afterQuery', completed(q));
    assert.deepEqual(requestIds(lens), [request.id, request.id]);
    lens.close();
  });

  it('sql.js: completions carrying a rebound parameters array are paired with their own start and request', () => {
    const lens = lensOf();
    const ds = { isInitialized: true, subscribers: [], options: { type: 'sqljs' } } as unknown as DataSource;
    const runner = {};
    const q1 = { query: 'SELECT ? AS one', parameters: ['fixture-1'], queryRunner: runner, dataSource: ds };
    const q2 = { query: 'SELECT ? AS two', parameters: ['fixture-2'], queryRunner: runner, dataSource: ds };
    const q3 = { query: 'SELECT 3', queryRunner: runner, dataSource: ds };
    const r1 = lens.beginRequest('GET', '/1');
    const r2 = lens.beginRequest('GET', '/2');
    instrumentDataSource(ds, lens);
    lens.context.run(r1, () => broadcast(ds, 'beforeQuery', { ...q1 }));
    lens.context.run(r2, () => broadcast(ds, 'beforeQuery', { ...q2 }));
    lens.context.run(r2, () => broadcast(ds, 'beforeQuery', { ...q3, parameters: [] }));
    broadcast(ds, 'afterQuery', sqljsCompleted(q2));
    broadcast(ds, 'afterQuery', sqljsCompleted(q1));
    broadcast(ds, 'afterQuery', sqljsCompleted(q3));
    assert.deepEqual(requestIds(lens), [r2.id, r1.id, r2.id]);
    assert.equal(stateOf(ds).unpaired, 0);
    assert.equal(stateOf(ds).pending?.get(runner)?.length ?? 0, 0, 'no start is left behind');
    lens.close();
  });

  it('separate runners pair independently, whatever their SQL and parameters', () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runnerA = {};
    const runnerB = {};
    const qa = { query: 'SELECT 1', queryRunner: runnerA, dataSource: ds };
    const qb = { query: 'SELECT 1', queryRunner: runnerB, dataSource: ds };
    const r1 = lens.beginRequest('GET', '/1');
    const r2 = lens.beginRequest('GET', '/2');
    instrumentDataSource(ds, lens);
    lens.context.run(r1, () => broadcast(ds, 'beforeQuery', qa));
    lens.context.run(r2, () => broadcast(ds, 'beforeQuery', qb));
    broadcast(ds, 'afterQuery', completed(qb));
    broadcast(ds, 'afterQuery', completed(qa));
    assert.deepEqual(requestIds(lens), [r2.id, r1.id]);
    lens.close();
  });

  it('events without a query runner share the fallback key: indistinguishable ones of two requests get no request', () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const q = { query: 'SELECT 1', dataSource: ds };
    const r1 = lens.beginRequest('GET', '/1');
    const r2 = lens.beginRequest('GET', '/2');
    instrumentDataSource(ds, lens);
    lens.context.run(r1, () => broadcast(ds, 'beforeQuery', q));
    lens.context.run(r2, () => broadcast(ds, 'beforeQuery', q));
    lens.context.run(r2, () => broadcast(ds, 'afterQuery', completed(q)));
    lens.context.run(r1, () => broadcast(ds, 'afterQuery', completed(q)));
    assert.deepEqual(requestIds(lens), [undefined, undefined]);
    lens.close();
  });

  it('documented limitation: a query already running when the first attachment is made can take a later query\'s start and request', () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runner = {};
    const x = { query: 'SELECT 1', queryRunner: runner, dataSource: ds };
    const requestX = lens.beginRequest('GET', '/x');
    const requestY = lens.beginRequest('GET', '/y');
    // X's beforeQuery ran before any SQLOrbit subscriber existed: no attachment of this lineage saw it.
    instrumentDataSource(ds, lens);
    lens.context.run(requestY, () => broadcast(ds, 'beforeQuery', { ...x }));
    lens.context.run(requestX, () => broadcast(ds, 'afterQuery', completed(x)));
    assert.deepEqual(requestIds(lens), [requestY.id], 'LIMITATIONS.md: TypeORM gives the two executions no identity that tells them apart');
    lens.close();
  });

  it('real TypeORM better-sqlite3: concurrent queries of different requests on its single runner keep their requests', async () => {
    const ds = await dataSource();
    const lens = lensOf();
    instrumentDataSource(ds, lens);
    const contexts = Array.from({ length: 6 }, (_, i) => lens.beginRequest('GET', `/r/${i}`));
    await Promise.all(contexts.map((ctx, i) => lens.context.run(ctx, () => (i % 2 ? ds.query('SELECT 1 AS same') : ds.query('SELECT ? AS v', [i])))));
    const events = lens.store.getEvents();
    assert.equal(events.length, contexts.length);
    for (const [i, ctx] of contexts.entries()) {
      const mine = events.filter((event) => event.request?.id === ctx.id);
      assert.equal(mine.length, 1, ctx.id);
      if (i % 2) assert.match(mine[0]!.info.sql, /AS same/);
      else assert.equal(mine[0]!.paramHash, digestOf('SELECT ? AS v', [i]), `request ${i} keeps its own bindings`);
    }
    assert.equal(stateOf(ds).unpaired, 0);
    lens.close();
    await ds.destroy();
  });
});

/**
 * Step 232: the supported lifecycle, missing callbacks and uncertain tracking state.
 * Outcomes are told apart as: attributed (the completing query's own request), unattributed (recorded without a
 * request), discarded (not recorded, counted in `discarded`), and unsupported lifecycle use (documented, pinned).
 */
interface Counters {
  pending?: WeakMap<object, Array<{ query: string; context?: unknown }>>;
  unpaired: number;
  dropped: number;
  discarded: number;
  ambiguous: number;
}

const countersOf = (subscriber: unknown): Counters => ((subscriber as object).constructor as unknown as { instrumentation: Counters }).instrumentation;
const tally = (c: Counters) => ({ discarded: c.discarded, ambiguous: c.ambiguous, unpaired: c.unpaired });
const microtasks = () => new Promise<void>((resolve) => setImmediate(resolve));

/** Starts and completes `query` in `request`'s context, one after the other, as a request handler does. */
function runQuery(lens: SQLOrbit, ds: DataSource, request: ReturnType<SQLOrbit['beginRequest']>, query: object): void {
  lens.context.run(request, () => broadcast(ds, 'beforeQuery', query));
  lens.context.run(request, () => broadcast(ds, 'afterQuery', completed(query)));
}

describe('Step 232: TypeORM lifecycle contract and missing callbacks', () => {
  const sameSql = 'SELECT 1 AS fixture';
  const otherSql = 'SELECT 2 AS other';

  it('A: a query that completes after detach is counted by the detached subscriber; after re-attaching, ordinary queries keep their own requests', async () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runner = {};
    const x = { query: sameSql, queryRunner: runner, dataSource: ds };
    const detach = instrumentDataSource(ds, lens);
    const first = ds.subscribers[0];
    lens.context.run(lens.beginRequest('GET', '/x'), () => broadcast(ds, 'beforeQuery', x));
    detach();
    assert.deepEqual(ds.subscribers, [first], 'still registered while X runs: TypeORM delivers completions only to registered subscribers');
    assert.equal(countersOf(first).pending, undefined, 'no SQL, bindings or requests are held after detach');
    broadcast(ds, 'afterQuery', completed(x));
    assert.equal(lens.store.eventCount, 0, 'X completed while detached: not recorded');
    await microtasks();
    assert.equal(ds.subscribers.length, 0, 'removed once nothing it saw start is in flight');

    instrumentDataSource(ds, lens);
    const expected: string[] = [];
    for (let i = 0; i < 6; i++) {
      const request = lens.beginRequest('GET', `/q/${i}`);
      expected.push(request.id);
      runQuery(lens, ds, request, { query: i % 2 ? otherSql : sameSql, queryRunner: runner, dataSource: ds });
    }
    assert.deepEqual(requestIds(lens), expected, 'every ordinary query is recorded with its own request');
    assert.deepEqual(tally(countersOf(attachedOf(ds))), { discarded: 0, ambiguous: 0, unpaired: 0 });
    lens.close();
  });

  it('A, re-attached before the detached query completes (unsupported): that completion alone is discarded; later queries keep their requests', async () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runner = {};
    const x = { query: sameSql, queryRunner: runner, dataSource: ds };
    const detach = instrumentDataSource(ds, lens);
    lens.context.run(lens.beginRequest('GET', '/x'), () => broadcast(ds, 'beforeQuery', x));
    detach();
    instrumentDataSource(ds, lens);
    await afterDispatch();
    assert.equal(ds.subscribers.length, 1, 'the new attachment replaces the one still counting');
    broadcast(ds, 'afterQuery', completed(x));
    const expected: string[] = [];
    for (let i = 0; i < 6; i++) {
      const request = lens.beginRequest('GET', `/q/${i}`);
      expected.push(request.id);
      runQuery(lens, ds, request, { query: i % 2 ? otherSql : sameSql, queryRunner: runner, dataSource: ds });
    }
    assert.deepEqual(requestIds(lens), expected);
    assert.deepEqual(tally(countersOf(attachedOf(ds))), { discarded: 1, ambiguous: 0, unpaired: 0 }, "only X's own completion is discarded");
    lens.close();
  });

  it("B, unsupported and undetectable: a query started after the detach completed can take a later query's start and request", async () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runner = {};
    const a = { query: sameSql, queryRunner: runner, dataSource: ds };
    const requestA = lens.beginRequest('GET', '/a');
    const requestB = lens.beginRequest('GET', '/b');
    const detach = instrumentDataSource(ds, lens);
    detach();
    await microtasks();
    assert.equal(ds.subscribers.length, 0, 'nothing is registered: no hook sees A start');
    lens.context.run(requestA, () => broadcast(ds, 'beforeQuery', a));
    instrumentDataSource(ds, lens);
    lens.context.run(requestB, () => broadcast(ds, 'beforeQuery', { ...a }));
    lens.context.run(requestA, () => broadcast(ds, 'afterQuery', completed(a)));
    lens.context.run(requestB, () => broadcast(ds, 'afterQuery', completed(a)));
    // LIMITATIONS.md: database activity between detach and re-attachment is not supported. TypeORM gives the two
    // executions no identity, and no SQLOrbit hook ran when A started.
    assert.deepEqual(requestIds(lens), [requestB.id, undefined]);
    assert.equal(countersOf(attachedOf(ds)).unpaired, 1);
    lens.close();
  });

  it("B while the detached subscriber still counts: the query started in between never takes the later query's request", () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runner = {};
    const elsewhere = { query: otherSql, queryRunner: {}, dataSource: ds };
    const a = { query: sameSql, queryRunner: runner, dataSource: ds };
    const requestA = lens.beginRequest('GET', '/a');
    const requestB = lens.beginRequest('GET', '/b');
    const detach = instrumentDataSource(ds, lens);
    broadcast(ds, 'beforeQuery', elsewhere); // still running: the detached subscriber keeps counting
    detach();
    lens.context.run(requestA, () => broadcast(ds, 'beforeQuery', a)); // counted, not recorded
    instrumentDataSource(ds, lens);
    lens.context.run(requestB, () => broadcast(ds, 'beforeQuery', { ...a }));
    lens.context.run(requestA, () => broadcast(ds, 'afterQuery', completed(a)));
    assert.equal(lens.store.eventCount, 0, "A started while detached: not recorded, and not under B's start");
    lens.context.run(requestB, () => broadcast(ds, 'afterQuery', completed(a)));
    broadcast(ds, 'afterQuery', completed(elsewhere));
    assert.deepEqual(requestIds(lens), [undefined], 'B cannot be told apart from A any more: recorded without a request');
    assert.deepEqual(tally(countersOf(attachedOf(ds))), { discarded: 2, ambiguous: 1, unpaired: 0 });
    const request = lens.beginRequest('GET', '/after');
    runQuery(lens, ds, request, { ...a });
    assert.equal(requestIds(lens).at(-1), request.id, 'later queries are attributed again');
    lens.close();
  });

  it('C: a start whose afterQuery never arrives costs later queries of the same SQL their request, never their event; others are unaffected', () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runner = {};
    instrumentDataSource(ds, lens);
    const requestX = lens.beginRequest('GET', '/x');
    lens.context.run(requestX, () => broadcast(ds, 'beforeQuery', { query: sameSql, queryRunner: runner, dataSource: ds }));
    const own: Array<string | undefined> = [];
    for (let i = 0; i < 6; i++) {
      const request = lens.beginRequest('GET', `/q/${i}`);
      own.push(i % 2 ? request.id : undefined);
      runQuery(lens, ds, request, { query: i % 2 ? otherSql : sameSql, queryRunner: runner, dataSource: ds });
    }
    assert.deepEqual(requestIds(lens), own, 'same SQL: unattributed (it may be the missing completion); other SQL: attributed');
    assert.ok(!requestIds(lens).includes(requestX.id), "no event takes X's request");
    const counters = countersOf(attachedOf(ds));
    assert.deepEqual(tally(counters), { discarded: 0, ambiguous: 3, unpaired: 0 });
    const left = counters.pending?.get(runner) ?? [];
    assert.equal(left.length, 1, 'one start of that SQL stays in flight: its own or the missing one');
    assert.equal(left[0]?.context, undefined, 'it keeps no request reference');
    lens.close();
  });

  it("C after eviction: queries of the missing start's pool are recorded without a request, never discarded; distinguishable ones keep theirs", () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runner = {};
    instrumentDataSource(ds, lens, { maxPendingPerRunner: 2 });
    broadcast(ds, 'beforeQuery', { query: sameSql, queryRunner: runner, dataSource: ds }); // never completes
    const p = { query: 'SELECT ? AS p', parameters: ['fixture-p'], queryRunner: runner, dataSource: ds };
    const q = { ...p, parameters: ['fixture-q'] };
    broadcast(ds, 'beforeQuery', p);
    broadcast(ds, 'beforeQuery', q); // evicts the missing start
    broadcast(ds, 'afterQuery', completed(p));
    broadcast(ds, 'afterQuery', completed(q));
    const before = lens.store.eventCount;
    const own: Array<string | undefined> = [];
    for (let i = 0; i < 8; i++) {
      const request = lens.beginRequest('GET', `/q/${i}`);
      const fresh = i % 2 === 1;
      own.push(fresh ? request.id : undefined);
      runQuery(lens, ds, request, fresh ? { query: 'SELECT ? AS v', parameters: [`fixture-${i}`], queryRunner: runner, dataSource: ds } : { query: i % 4 ? otherSql : sameSql, queryRunner: runner, dataSource: ds });
    }
    assert.deepEqual(requestIds(lens).slice(before), own);
    assert.deepEqual(tally(countersOf(attachedOf(ds))), { discarded: 0, ambiguous: 4, unpaired: 0 });
    lens.close();
  });

  it('C across detach and re-attach: at most one later completion is discarded, then queries are recorded again; no persistent suppression', () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const runner = {};
    const detach = instrumentDataSource(ds, lens);
    broadcast(ds, 'beforeQuery', { query: sameSql, queryRunner: runner, dataSource: ds }); // never completes
    detach();
    assert.equal(ds.subscribers.length, 1, 'it looks in flight, so the detached subscriber keeps counting');
    assert.equal(countersOf(attachedOf(ds)).pending, undefined);
    instrumentDataSource(ds, lens);
    const own: Array<string | undefined> = [];
    for (let i = 0; i < 20; i++) {
      const request = lens.beginRequest('GET', `/q/${i}`);
      const fresh = i % 2 === 1;
      own.push(fresh ? request.id : undefined);
      runQuery(lens, ds, request, fresh ? { query: 'SELECT ? AS v', parameters: [`fixture-${i}`], queryRunner: runner, dataSource: ds } : { query: i % 4 ? otherSql : sameSql, queryRunner: runner, dataSource: ds });
    }
    const counters = countersOf(attachedOf(ds));
    assert.equal(counters.discarded, 1, 'bounded: one completion for the one start the new attachment inherited');
    assert.deepEqual(requestIds(lens), own.slice(1), 'the first parameterless query is the one discarded; later ones are unattributed; fresh arrays keep their requests');
    assert.deepEqual(tally(counters), { discarded: 1, ambiguous: 9, unpaired: 0 });
    lens.close();
  });

  it('close() removes a detached subscriber that is still counting', async () => {
    const lens = lensOf();
    const ds = sqliteDataSource();
    const detach = instrumentDataSource(ds, lens);
    broadcast(ds, 'beforeQuery', { query: sameSql, queryRunner: {}, dataSource: ds });
    detach();
    assert.equal(ds.subscribers.length, 1);
    lens.close();
    await afterDispatch();
    assert.equal(ds.subscribers.length, 0);
  });

  it('real TypeORM better-sqlite3: the detached subscriber leaves without making a later subscriber miss an afterQuery', async () => {
    const ds = await dataSource();
    const lens = lensOf();
    const detach = instrumentDataSource(ds, lens);
    let open!: () => void;
    let entered!: () => void;
    const gateOpen = new Promise<void>((resolve) => (open = resolve));
    const gateEntered = new Promise<void>((resolve) => (entered = resolve));
    const gate = { beforeQuery: (e: { query: string }) => (e.query.includes('gated') ? (entered(), gateOpen) : undefined) };
    const witness = { calls: 0, afterQuery: () => void witness.calls++ };
    (ds.subscribers as unknown as object[]).push(gate, witness);
    const running = ds.query('SELECT 1 AS gated');
    await gateEntered;
    detach();
    assert.equal(ds.subscribers.length, 3, 'still counting the gated query');
    open();
    await running;
    assert.equal(witness.calls, 1, 'the subscriber after it received the afterQuery in which it finished counting');
    await microtasks();
    assert.equal(ds.subscribers.length, 2, 'then it left');
    await ds.query('SELECT 2');
    assert.equal(witness.calls, 2);
    assert.equal(lens.store.eventCount, 0, 'nothing is recorded after detach');
    lens.close();
    await ds.destroy();
  });

  it('real TypeORM better-sqlite3: a rejected beforeQuery leaves a start without afterQuery; later queries, also across re-attach, keep their requests', async () => {
    const ds = await dataSource();
    const lens = lensOf();
    let detach = instrumentDataSource(ds, lens);
    let veto = true;
    const vetoing = {
      beforeQuery: (e: { query: string }) => {
        if (!veto || !e.query.includes('vetoed')) return undefined;
        veto = false;
        return Promise.reject(new Error('fixture veto'));
      },
    };
    (ds.subscribers as unknown as object[]).push(vetoing);
    await assert.rejects(ds.query('SELECT 1 AS vetoed'), /fixture veto/);
    const live = () => countersOf(ds.subscribers.find((s) => s !== (vetoing as unknown))!);
    const check = async () => {
      const contexts = Array.from({ length: 4 }, (_, i) => lens.beginRequest('GET', `/r/${i}`));
      const before = lens.store.eventCount;
      await Promise.all(contexts.map((ctx, i) => lens.context.run(ctx, () => (i % 2 ? ds.query('SELECT 1 AS vetoed') : ds.query('SELECT ? AS v', [i])))));
      const ids = lens.store.getEvents().slice(before).map((e) => e.request?.id);
      assert.deepEqual([...ids].sort(), contexts.map((c) => c.id).sort(), 'each query keeps its own request');
    };
    await check();
    // TypeORM 1.1.2 better-sqlite3 passes a new parameters array per call, so the missing completion matches nothing.
    assert.deepEqual(tally(live()), { discarded: 0, ambiguous: 0, unpaired: 0 });
    detach();
    detach = instrumentDataSource(ds, lens);
    await check();
    assert.deepEqual(tally(live()), { discarded: 0, ambiguous: 0, unpaired: 0 });
    detach();
    lens.close();
    await ds.destroy();
  });
});

/**
 * TypeORM 1.1.2's real SqljsQueryRunner and Broadcaster, over a stub of the sql.js Database API (prepare, bind, step):
 * the sql.js package itself is not installed. TypeORM's own code decides which array reaches afterQuery.
 */
function sqljsRunner() {
  const { SqljsQueryRunner } = require('typeorm/driver/sqljs/SqljsQueryRunner') as {
    SqljsQueryRunner: new (driver: object) => { query(sql: string, parameters?: unknown[]): Promise<unknown> };
  };
  const logger = { logQuery() {}, logQueryError() {}, logQuerySlow() {} };
  const ds = { isInitialized: true, subscribers: [], options: { type: 'sqljs' }, logger } as unknown as DataSource;
  const db = {
    tableExists: true,
    prepare(sql: string) {
      if (sql.includes('fixture_items') && !db.tableExists) throw new Error('no such table: fixture_items');
      let stepped = false;
      return { bind() {}, step: () => (stepped ? false : (stepped = true)), getAsObject: () => ({ v: 1 }), free() {} };
    },
    getRowsModified: () => 0,
  };
  const runner = new SqljsQueryRunner({ dataSource: ds, databaseConnection: db, options: {} });
  // Holds a query inside TypeORM's awaited BeforeQuery dispatch until released, to choose the interleaving.
  const gates = new Map<unknown, Promise<void>>();
  (ds.subscribers as unknown as object[]).push({ beforeQuery: (e: { parameters?: unknown }) => gates.get(e.parameters) });
  const hold = (parameters: unknown[]) => {
    let open!: () => void;
    gates.set(parameters, new Promise<void>((resolve) => (open = resolve)));
    return () => {
      gates.delete(parameters);
      open();
    };
  };
  return { ds, db, runner, hold };
}
const outcomeOf = (p: Promise<unknown>) => p.then(() => 'success', () => 'failure');

/**
 * Step 236: the three remaining findings, with TypeORM 1.1.2's own dispatch.
 *  A  a detached subscriber still counting after a lost callback must not outlive the DataSource's initialization, and
 *     a restarted DataSource (destroy(), initialize()) can be attached again;
 *  B  sql.js: a completion's parameters reference is not its identity (a failing prepare() reports the original array,
 *     anything else a rebound one);
 *  C  removing SQLOrbit's subscriber during a dispatch must not make TypeORM skip the subscriber after it.
 */
describe('Step 236: restarts, sql.js identity and removal during a dispatch', () => {
  const sqlOrbitSubscribers = (ds: DataSource) =>
    ds.subscribers.filter((s) => (s.constructor as unknown as { instrumentation?: unknown }).instrumentation !== undefined);
  const stateName = (s: unknown) => (countersOf(s) as unknown as { state: string }).state;

  /** A subscriber whose beforeQuery rejects once for `fixture_veto`: TypeORM aborts that query and sends no afterQuery. */
  function vetoOnce(ds: DataSource): void {
    let armed = true;
    const vetoing = {
      beforeQuery: (e: { query: string }) => {
        if (!armed || !e.query.includes('fixture_veto')) return undefined;
        armed = false;
        return Promise.reject(new Error('fixture veto'));
      },
    };
    (ds.subscribers as unknown as object[]).push(vetoing);
  }

  it('A: after a lost callback, a restart ends the counting subscriber; attached again, an idle detach leaves nothing registered', async () => {
    const ds = await dataSource();
    const lens = lensOf();
    let detach = instrumentDataSource(ds, lens);
    vetoOnce(ds);
    await assert.rejects(ds.query('SELECT 1 AS fixture_veto'), /fixture veto/);
    detach();
    await afterDispatch();
    const [counting] = sqlOrbitSubscribers(ds);
    assert.equal(stateName(counting), 'counting', 'the vetoed start looks in flight: the detached subscriber keeps counting (documented)');
    await ds.destroy();
    await ds.initialize();
    detach = instrumentDataSource(ds, lens);
    assert.equal(stateName(counting), 'disposed', 'the counting subscriber of the earlier initialization is released');
    const request = lens.beginRequest('GET', '/after-restart');
    await lens.context.run(request, () => ds.query('SELECT ? AS fixture_v', [1]));
    assert.deepEqual(requestIds(lens), [request.id]);
    detach();
    await afterDispatch();
    assert.deepEqual(ds.subscribers, [], 'nothing it counted before the restart keeps the idle detach waiting');
    await ds.query('SELECT 2 AS fixture_after');
    assert.equal(lens.store.eventCount, 1, 'nothing is recorded after the detach');
    lens.close();
    await ds.destroy();
  });

  it('A: attaching again after destroy() and initialize() makes a new attachment that records; the earlier one is released and its disposer is stale', async () => {
    const ds = await dataSource();
    const lens = lensOf();
    const earlierDetach = instrumentDataSource(ds, lens);
    const earlier = attachedOf(ds);
    await ds.destroy();
    await ds.initialize();
    assert.deepEqual(ds.subscribers, [], 'initialize() replaced the subscribers list: TypeORM no longer dispatches to the earlier attachment');
    const detach = instrumentDataSource(ds, lens);
    assert.notEqual(detach, earlierDetach, 'a new attachment, not the earlier one');
    assert.equal(stateName(earlier), 'disposed', 'the earlier attachment holds nothing any more');
    const request = lens.beginRequest('GET', '/r');
    await lens.context.run(request, () => ds.query('SELECT ? AS fixture_v', [1]));
    assert.deepEqual(requestIds(lens), [request.id]);
    earlierDetach();
    await afterDispatch();
    assert.equal(sqlOrbitSubscribers(ds).length, 1, 'the stale disposer leaves the new attachment registered');
    detach();
    await afterDispatch();
    assert.deepEqual(ds.subscribers, []);
    lens.close();
    await ds.destroy();
  });

  it('A, documented limit (pinned): after a lost callback, an idle detach without a restart leaves an inert counting subscriber until the next attachment or close()', async () => {
    const ds = await dataSource();
    const lens = lensOf();
    const detach = instrumentDataSource(ds, lens);
    vetoOnce(ds);
    await assert.rejects(ds.query('SELECT 1 AS fixture_veto'), /fixture veto/);
    detach();
    await afterDispatch();
    const [counting] = sqlOrbitSubscribers(ds);
    assert.equal(stateName(counting), 'counting', 'SQLOrbit cannot tell the vetoed start from a query still running');
    assert.equal(countersOf(counting).pending, undefined, 'it holds no SQL, bindings or requests');
    await ds.query('SELECT 2 AS fixture_after');
    assert.equal(lens.store.eventCount, 0, 'it records nothing');
    lens.close();
    await afterDispatch();
    assert.equal(sqlOrbitSubscribers(ds).length, 0, 'close() removes it');
    await ds.destroy();
  });

  it("B, sql.js: a prepare() failure reports the original array; that failure never takes another query's request", async () => {
    const lens = lensOf();
    const { ds, db, runner, hold } = sqljsRunner();
    instrumentDataSource(ds, lens);
    const sql = 'SELECT v FROM fixture_items WHERE id = ?';
    const p1 = [1];
    const p2 = [2];
    const [r1, r2, r3] = ['/r1', '/r2', '/r3'].map((path) => lens.beginRequest('GET', path));
    const open1 = hold(p1);
    const q1 = outcomeOf(lens.context.run(r1!, () => runner.query(sql, p1)));
    const open2 = hold(p2);
    const q2 = outcomeOf(lens.context.run(r2!, () => runner.query(sql, p2)));
    await afterDispatch();
    open2();
    assert.equal(await q2, 'success', 'Q2 runs first: afterQuery receives the array rebound by parameters.map()');
    const open3 = hold(p1);
    const q3 = outcomeOf(lens.context.run(r3!, () => runner.query(sql, p1))); // Q3 reuses Q1's array
    await afterDispatch();
    db.tableExists = false;
    open1();
    open3();
    assert.deepEqual(await Promise.all([q1, q3]), ['failure', 'failure'], "Q1's and Q3's prepare() fail: afterQuery receives the original array");
    assert.deepEqual(
      lens.store.getEvents().map((e) => [e.request?.id, e.error !== undefined]),
      [[undefined, false], [undefined, true], [undefined, true]],
      "Q2 completed while Q1 ran the same SQL: these completions cannot be told apart and get no request; Q1's failure does not get Q3's",
    );
    lens.close();
  });

  it('B, sql.js control: queries that can be told apart keep their requests, on success and on a prepare() failure', async () => {
    const lens = lensOf();
    const { ds, db, runner } = sqljsRunner();
    instrumentDataSource(ds, lens);
    const sql = 'SELECT v FROM fixture_items WHERE id = ?';
    const ok = lens.beginRequest('GET', '/ok');
    await lens.context.run(ok, () => runner.query(sql, [1]));
    db.tableExists = false;
    const failed = lens.beginRequest('GET', '/failed');
    await assert.rejects(lens.context.run(failed, () => runner.query(sql, [2])));
    const concurrent = ['/a', '/b'].map((path) => lens.beginRequest('GET', path));
    await Promise.all(concurrent.map((ctx, i) => lens.context.run(ctx, () => runner.query(i ? 'SELECT 2 AS fixture_b' : 'SELECT 1 AS fixture_a'))));
    assert.deepEqual(requestIds(lens), [ok.id, failed.id, ...concurrent.map((c) => c.id)]);
    assert.equal(stateOf(ds).unpaired, 0);
    lens.close();
  });

  for (const variant of ['detach', 'close'] as const) {
    it(`C: ${variant === 'detach' ? 'detaching' : 'sqlOrbit.close()'} inside another subscriber's afterQuery does not make TypeORM skip the subscriber after it`, async () => {
      const ds = await dataSource();
      const lens = lensOf();
      const detach = instrumentDataSource(ds, lens);
      const witness = { before: 0, after: 0, beforeQuery() { this.before++; }, afterQuery() { this.after++; } };
      let done = false;
      const remover = {
        afterQuery: () => {
          if (done) return;
          done = true;
          if (variant === 'detach') detach();
          else lens.close();
        },
      };
      (ds.subscribers as unknown as object[]).push(remover, witness);
      await ds.query('SELECT 1 AS fixture_c');
      assert.equal(witness.after, 1, 'the subscriber after the remover received the afterQuery');
      await afterDispatch();
      assert.equal(sqlOrbitSubscribers(ds).length, 0, 'SQLOrbit left once the dispatch had ended');
      await ds.query('SELECT 2 AS fixture_c');
      assert.deepEqual([witness.before, witness.after], [2, 2]);
      assert.equal(lens.store.eventCount, 1, 'only the query before the removal is recorded');
      lens.close();
      await ds.destroy();
    });
  }

  it("C: sqlOrbit.close() inside another subscriber's beforeQuery does not make TypeORM skip the subscriber after it; SQLOrbit is inert at once", async () => {
    const ds = await dataSource();
    const lens = lensOf();
    instrumentDataSource(ds, lens);
    const witness = { before: 0, after: 0, beforeQuery() { this.before++; }, afterQuery() { this.after++; } };
    let done = false;
    const closer = {
      beforeQuery: () => {
        if (done) return;
        done = true;
        lens.close(); // SQLOrbit, before it in the array, has already counted this query's start
      },
    };
    (ds.subscribers as unknown as object[]).push(closer, witness);
    await ds.query('SELECT 1 AS fixture_c');
    assert.deepEqual([witness.before, witness.after], [1, 1], 'the witness received both dispatches');
    assert.equal(lens.store.eventCount, 0, 'closed before the completion: nothing recorded');
    await afterDispatch();
    assert.equal(sqlOrbitSubscribers(ds).length, 0);
    await ds.destroy();
  });

  it("C control: detached from an earlier subscriber's beforeQuery (SQLOrbit after it in the array), nobody is skipped and nothing is recorded", async () => {
    const ds = await dataSource();
    const lens = lensOf();
    let detach = (): void => undefined;
    let done = false;
    (ds.subscribers as unknown as object[]).push({
      beforeQuery: () => {
        if (done) return;
        done = true;
        detach();
      },
    });
    detach = instrumentDataSource(ds, lens);
    const witness = { before: 0, after: 0, beforeQuery() { this.before++; }, afterQuery() { this.after++; } };
    (ds.subscribers as unknown as object[]).push(witness);
    await ds.query('SELECT 1 AS fixture_c');
    assert.deepEqual([witness.before, witness.after], [1, 1], 'the witness received both dispatches');
    assert.equal(lens.store.eventCount, 0, 'detached before its own beforeQuery ran: nothing recorded');
    await afterDispatch();
    assert.equal(sqlOrbitSubscribers(ds).length, 0);
    lens.close();
    await ds.destroy();
  });

  it('C control: detached and attached again before the removed subscriber has left the array, the new attachment records each query once', async () => {
    const ds = await dataSource();
    const lens = lensOf();
    instrumentDataSource(ds, lens)();
    const detach = instrumentDataSource(ds, lens);
    const request = lens.beginRequest('GET', '/r');
    await lens.context.run(request, () => ds.query('SELECT ? AS fixture_v', [1]));
    assert.deepEqual(requestIds(lens), [request.id]);
    await afterDispatch();
    assert.equal(sqlOrbitSubscribers(ds).length, 1);
    detach();
    lens.close();
    await ds.destroy();
  });
});

/**
 * Step 239: duplicate completions. CHARACTERIZATION OF UNSUPPORTED BEHAVIOUR, not a claim that it is handled.
 * When another subscriber throws synchronously inside a successful afterQuery dispatch, the query runner's own
 * try/catch catches that exception and dispatches afterQuery again, as a failure, for the same execution (TypeORM
 * 1.1.2: sql.js and better-sqlite3 observed here; MySQL and PostgreSQL have the same structure in their source).
 * SQLOrbit cannot tell that second completion from another execution's. LIMITATIONS.md states the boundary.
 */
describe('Step 239: duplicate completions from a subscriber that throws in afterQuery (unsupported; characterization)', () => {
  const SQL = 'SELECT v FROM fixture_items WHERE id = ?';
  const events = (lens: SQLOrbit) => lens.store.getEvents().map((e) => [e.request?.id, e.error !== undefined]);

  /** After SQLOrbit in the array: records each afterQuery dispatch, then throws once for the chosen execution. */
  function throwingAfter(ds: DataSource, throwsFor: unknown) {
    const dispatches: string[] = [];
    let armed = true;
    (ds.subscribers as unknown as object[]).push({
      afterQuery: (e: { success: boolean; parameters?: unknown[] }) => {
        dispatches.push(`${String(e.parameters?.[0])}:${e.success ? 'success' : 'failure'}`);
        if (armed && e.success && e.parameters?.[0] === throwsFor) {
          armed = false;
          throw new Error('fixture subscriber throws');
        }
      },
    });
    return dispatches;
  }

  it('sql.js: one execution is dispatched twice, success then failure, and recorded twice; later queries are unaffected', async () => {
    const lens = lensOf();
    const { ds, runner } = sqljsRunner();
    instrumentDataSource(ds, lens);
    const dispatches = throwingAfter(ds, 1);
    const r1 = lens.beginRequest('GET', '/r1');
    await assert.rejects(lens.context.run(r1, () => runner.query(SQL, [1])), /fixture subscriber throws/, 'the query rejects with the subscriber error');
    assert.deepEqual(dispatches, ['1:success', '1:failure'], 'TypeORM dispatched afterQuery twice for one execution');
    assert.deepEqual(events(lens), [[r1.id, false], [undefined, true]], 'two events for one execution: the success with its request, a duplicate failure without one');
    assert.equal(stateOf(ds).unpaired, 1);
    const later = lens.beginRequest('GET', '/later');
    await lens.context.run(later, () => runner.query(SQL, [2]));
    assert.equal(requestIds(lens).at(-1), later.id, 'once nothing else is in flight, attribution is as before');
    lens.close();
  });

  it("sql.js, pinned unsupported outcome: the duplicate takes a concurrent identical execution's start, whose own completion then takes a later query's request", async () => {
    const lens = lensOf();
    const { ds, runner, hold } = sqljsRunner();
    instrumentDataSource(ds, lens);
    throwingAfter(ds, 1);
    const [p1, p2, p3] = [[1], [2], [3]];
    const [r1, r2, r3] = ['/r1', '/r2', '/r3'].map((path) => lens.beginRequest('GET', path));
    const open1 = hold(p1);
    const q1 = outcomeOf(lens.context.run(r1!, () => runner.query(SQL, p1)));
    const open2 = hold(p2);
    const q2 = outcomeOf(lens.context.run(r2!, () => runner.query(SQL, p2)));
    await afterDispatch();
    open1(); // its success is interrupted: success, then the duplicate failure
    await afterDispatch();
    const open3 = hold(p3);
    const q3 = outcomeOf(lens.context.run(r3!, () => runner.query(SQL, p3)));
    await afterDispatch();
    open2();
    await afterDispatch();
    open3();
    assert.deepEqual(await Promise.all([q1, q2, q3]), ['failure', 'success', 'success']);
    // Execution 2 belongs to R2 but is recorded with R3's request: INCORRECT ATTRIBUTION, outside the supported
    // callback behaviour. Pinned so the documented limitation stays visible; it is not a supported outcome.
    assert.deepEqual(events(lens), [[undefined, false], [undefined, true], [r3!.id, false], [undefined, false]]);
    lens.close();
  });

  it('control, supported callback behaviour: the same interleaving without a throwing subscriber gives no event another request', async () => {
    const lens = lensOf();
    const { ds, runner, hold } = sqljsRunner();
    instrumentDataSource(ds, lens);
    const [p1, p2, p3] = [[1], [2], [3]];
    const [r1, r2, r3] = ['/r1', '/r2', '/r3'].map((path) => lens.beginRequest('GET', path));
    const open1 = hold(p1);
    const q1 = lens.context.run(r1!, () => runner.query(SQL, p1));
    const open2 = hold(p2);
    const q2 = lens.context.run(r2!, () => runner.query(SQL, p2));
    await afterDispatch();
    open1();
    await afterDispatch();
    const open3 = hold(p3);
    const q3 = lens.context.run(r3!, () => runner.query(SQL, p3));
    await afterDispatch();
    open2();
    await afterDispatch();
    open3();
    await Promise.all([q1, q2, q3]);
    assert.deepEqual(events(lens), [[undefined, false], [undefined, false], [undefined, false]], 'identical concurrent SQL on sql.js: no request, never another one');
    lens.close();
  });

  it('control: a subscriber that returns a rejected promise from afterQuery causes no duplicate; requests are unchanged', async () => {
    const ds = await dataSource();
    const lens = lensOf();
    instrumentDataSource(ds, lens);
    let armed = true;
    (ds.subscribers as unknown as object[]).push({
      afterQuery: () => (armed ? ((armed = false), Promise.reject(new Error('fixture subscriber rejects'))) : undefined),
    });
    const contexts = ['/a', '/b'].map((path) => lens.beginRequest('GET', path));
    const outcomes = await Promise.all(contexts.map((ctx, i) => outcomeOf(lens.context.run(ctx, () => ds.query('SELECT ? AS fixture_v', [i])))));
    assert.deepEqual(outcomes, ['failure', 'success'], 'the rejection fails the query, after its single afterQuery');
    assert.deepEqual(requestIds(lens), contexts.map((c) => c.id), 'one event per execution, each with its own request');
    lens.close();
    await ds.destroy();
  });

  it('real better-sqlite3: the duplicate is dispatched and recorded too; with a new parameters array per call it pairs with no other execution', async () => {
    const ds = await dataSource();
    await ds.query('CREATE TABLE fixture_items (id INTEGER, v INTEGER)');
    const lens = lensOf();
    // better-sqlite3 passes a normalized copy of the parameters: hold by value.
    const gates = new Map<unknown, Promise<void>>();
    (ds.subscribers as unknown as object[]).push({ beforeQuery: (e: { parameters?: unknown[] }) => gates.get(e.parameters?.[0]) });
    const hold = (value: number) => {
      let open!: () => void;
      gates.set(value, new Promise<void>((resolve) => (open = resolve)));
      return () => {
        gates.delete(value);
        open();
      };
    };
    instrumentDataSource(ds, lens);
    const dispatches = throwingAfter(ds, 1);
    const [r1, r2, r3] = ['/r1', '/r2', '/r3'].map((path) => lens.beginRequest('GET', path));
    const open1 = hold(1);
    const q1 = outcomeOf(lens.context.run(r1!, () => ds.query(SQL, [1])));
    const open2 = hold(2);
    const q2 = outcomeOf(lens.context.run(r2!, () => ds.query(SQL, [2])));
    await afterDispatch();
    open1();
    await afterDispatch();
    const open3 = hold(3);
    const q3 = outcomeOf(lens.context.run(r3!, () => ds.query(SQL, [3])));
    await afterDispatch();
    open2();
    await afterDispatch();
    open3();
    assert.deepEqual(await Promise.all([q1, q2, q3]), ['failure', 'success', 'success']);
    assert.deepEqual(dispatches, ['1:success', '1:failure', '2:success', '3:success'], 'execution 1 is dispatched twice');
    assert.deepEqual(events(lens), [[r1!.id, false], [undefined, true], [r2!.id, false], [r3!.id, false]], 'a duplicate failure event, without a request; the others keep theirs');
    lens.close();
    await ds.destroy();
  });
});
