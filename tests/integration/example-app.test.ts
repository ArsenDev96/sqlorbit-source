import 'reflect-metadata';
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { FingerprintDetails, RequestDetails, Snapshot } from '@sqlorbit/core';
import { createExampleApp, type ExampleApp } from 'sqlorbit-example-nestjs-typeorm-mariadb';
import { SKIP_REASON, randomToken, testDb } from '../support/db';

// The example app builds its SQLOrbit from process.env: this suite runs as a test environment.
// (Outside "development" and "test", enabled: true alone is refused.)
process.env.NODE_ENV = 'test';
const db = testDb();
const TOKEN = randomToken();

/**
 * End-to-end instrumentation correctness: the real example app (NestJS +
 * TypeORM + MariaDB) is driven over HTTP and the dashboard API must report
 * exactly what each route is documented to produce.
 */
describe('example app against MariaDB: metrics shown by the dashboard API', { skip: db ? false : SKIP_REASON }, () => {
  let ex: ExampleApp;
  let url: string;
  const auth = { authorization: `Bearer ${TOKEN}` };

  const get = (path: string, init: RequestInit = {}) => fetch(`${url}${path}`, init);
  const snapshot = async (): Promise<Snapshot> => (await (await get('/__sqlorbit/api/snapshot', { headers: auth })).json()) as Snapshot;
  const settle = () => delay(30); // let 'finish' handlers run
  async function only(path: string, init?: RequestInit): Promise<Snapshot> {
    await get('/__sqlorbit/api/reset', { method: 'POST', headers: { ...auth, 'x-sqlorbit-csrf': '1' } });
    const res = await get(path, init);
    await res.arrayBuffer();
    await settle();
    return snapshot();
  }

  before(async () => {
    ex = await createExampleApp({
      db: db!,
      sqlOrbitToken: TOKEN,
      sqlOrbit: { enabled: true, slowQueryThresholdMs: 200 },
      resetSchema: true,
      logger: false,
    });
    await ex.app.listen(0, '127.0.0.1');
    url = (await ex.app.getUrl()).replace('[::1]', '127.0.0.1');
  });
  after(async () => ex?.app.close());

  it('captured the startup seed queries outside any request', async () => {
    const snap = await snapshot();
    assert.ok(snap.summary.outsideRequestQueries > 0);
    assert.equal(snap.summary.requests, 0);
  });

  it('normal query: GET /users -> 1 query, no warnings', async () => {
    const snap = await only('/users');
    assert.equal(snap.summary.totalQueries, 1);
    assert.equal(snap.warnings.length, 0);
    assert.equal(snap.endpoints[0]?.endpoint, 'GET /users');
  });

  it('parameterized query: GET /users/3 is grouped under the route template', async () => {
    const snap = await only('/users/3');
    assert.equal(snap.endpoints[0]?.endpoint, 'GET /users/:id');
    assert.equal(snap.fingerprints[0]?.count, 1);
    assert.ok(!JSON.stringify(snap).includes('/users/3'));
  });

  it('N+1: GET /posts/n-plus-one -> possible N+1 with evidence (10 children, 10 distinct parameter sets)', async () => {
    const snap = await only('/posts/n-plus-one');
    assert.equal(snap.summary.totalQueries, 11);
    assert.equal(snap.summary.possibleNPlusOne, 1);
    const w = snap.warnings.find((x) => x.kind === 'possible-n-plus-one')!;
    assert.equal(w.heuristic, true);
    assert.equal(w.endpoint, 'GET /posts/n-plus-one');
    assert.match(w.sql, /FROM `post`/);
    const sample = w.evidence.samples[0]!;
    assert.equal(sample.repeats, 10);
    assert.equal(sample.distinctParameterSets, 10);
    assert.match(sample.precedingSql ?? '', /FROM `user`/);
    assert.equal(snap.endpoints[0]?.avgQueriesPerRequest, 11);

    const details = (await (await get(`/__sqlorbit/api/requests/${sample.requestId}`, { headers: auth })).json()) as RequestDetails;
    assert.equal(details.queries.length, 11);
    assert.equal(details.warnings[0]?.kind, 'possible-n-plus-one');
  });

  it('the joined variant of the same data produces no warning', async () => {
    const snap = await only('/posts/joined');
    assert.equal(snap.summary.totalQueries, 1);
    assert.equal(snap.warnings.length, 0);
  });

  it('slow query: GET /slow -> 1 slow query (>= 300 ms measured), no other warning', async () => {
    const snap = await only('/slow');
    assert.equal(snap.summary.slowQueries, 1);
    assert.ok(snap.summary.maxMs >= 295, `max ${snap.summary.maxMs}`);
    assert.deepEqual(snap.warnings.map((w) => w.kind), ['slow-query']);
  });

  it('legitimate repetition below the threshold is not flagged', async () => {
    const snap = await only('/repeated/few');
    assert.equal(snap.summary.totalQueries, 3);
    assert.equal(snap.warnings.length, 0);
  });

  it('pagination loop is not reported as N+1', async () => {
    const snap = await only('/repeated/paginated');
    assert.equal(snap.summary.totalQueries, 6);
    assert.equal(snap.summary.possibleNPlusOne, 0);
    assert.match(snap.fingerprints[0]?.sql ?? '', /LIMIT \? OFFSET \?/);
  });

  it('bulk inserts in a transaction are not flagged', async () => {
    const snap = await only('/repeated/bulk-insert', { method: 'POST' });
    assert.equal(snap.fingerprints.find((f) => f.statementType === 'INSERT')?.count, 10);
    assert.equal(snap.warnings.length, 0);
  });

  it('identical repeated SELECT is reported as info, not as N+1', async () => {
    const snap = await only('/repeated/identical');
    assert.equal(snap.summary.possibleNPlusOne, 0);
    assert.deepEqual(snap.warnings.map((w) => [w.kind, w.severity]), [['repeated-identical-query', 'info']]);
  });

  it('SQL errors are captured and classified', async () => {
    let snap = await only('/errors/missing-table');
    assert.equal(snap.summary.errorQueries, 1);
    let w = snap.warnings.find((x) => x.kind === 'query-error')!;
    assert.equal(w.evidence.samples[0]?.errorCategory, 'missing-object');
    assert.equal(snap.endpoints[0]?.statusClasses['5xx'], 1);

    snap = await only('/errors/duplicate', { method: 'POST' });
    w = snap.warnings.find((x) => x.kind === 'query-error')!;
    assert.equal(w.evidence.samples[0]?.errorCode, 'ER_DUP_ENTRY');
    assert.equal(w.evidence.samples[0]?.errorCategory, 'constraint');
    assert.ok(!JSON.stringify(snap).includes('alice@example.test'), 'duplicate value must be redacted');
  });

  it('sensitive parameter and literal values never reach the API', async () => {
    await get('/__sqlorbit/api/reset', { method: 'POST', headers: { ...auth, 'x-sqlorbit-csrf': '1' } });
    const password = 'Correct-Horse-Battery-Staple-42';
    await (await get('/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ email: 'bob@example.test', password }) })).json();
    await (await get('/sensitive/inline')).json();
    await settle();
    const snap = await snapshot();
    const bodies = [JSON.stringify(snap)];
    for (const fp of snap.fingerprints) bodies.push(await (await get(`/__sqlorbit/api/fingerprints/${fp.fingerprint}`, { headers: auth })).text());
    const all = bodies.join('\n');
    for (const secret of [password, 'bob@example.test', 'carol.secret@example.test', 'sk_test_INLINE_SECRET_123']) {
      assert.ok(!all.includes(secret), `leaked: ${secret}`);
    }
    assert.ok(snap.fingerprints.some((f) => f.sql.includes('`User`.`passwordHash` = ?')));
    assert.ok(snap.fingerprints.some((f) => f.sql.includes("email = ? OR name = ?")));
  });

  it('concurrent requests: 40 parallel requests each get exactly their own 2 queries', async () => {
    await get('/__sqlorbit/api/reset', { method: 'POST', headers: { ...auth, 'x-sqlorbit-csrf': '1' } });
    await Promise.all(Array.from({ length: 40 }, (_, i) => get(`/concurrency/${i}`).then((r) => r.json())));
    await settle();
    const snap = await snapshot();
    assert.equal(snap.summary.totalQueries, 80);
    const ep = snap.endpoints.find((e) => e.endpoint === 'GET /concurrency/:id')!;
    assert.equal(ep.requests, 40);
    assert.equal(ep.avgQueriesPerRequest, 2);
    assert.equal(ep.maxQueriesPerRequest, 2);
    assert.equal(snap.summary.possibleNPlusOne, 0, 'queries of different requests must not be merged');
    const ids = new Set(ex.sqlOrbit.store.getEvents().map((e) => e.request?.id));
    assert.equal(ids.size, 40);
    for (const id of ids) assert.equal(ex.sqlOrbit.store.getEvents().filter((e) => e.request?.id === id).length, 2);
  });

  it('fingerprint details expose executions without parameter values', async () => {
    const snap = await only('/users/5');
    const fp = snap.fingerprints[0]!;
    const d = (await (await get(`/__sqlorbit/api/fingerprints/${fp.fingerprint}`, { headers: auth })).json()) as FingerprintDetails;
    assert.equal(d.executions.length, 1);
    assert.equal(d.executions[0]?.paramCount, 1);
    assert.equal(d.executions[0]?.endpoint, 'GET /users/:id');
    assert.ok(!('paramHash' in (d.executions[0] as object)));
  });

  it('dashboard API is protected in the real app as well', async () => {
    assert.equal((await get('/__sqlorbit/api/snapshot')).status, 401);
    assert.equal((await get('/__sqlorbit/api/snapshot', { headers: { authorization: 'Bearer wrong' } })).status, 401);
    assert.equal((await get('/__sqlorbit/', { redirect: 'manual' })).status, 303);
  });
});
