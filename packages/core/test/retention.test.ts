import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { getHeapSnapshot } from 'node:v8';
import { CSRF_HEADER, DashboardHandler, type DashboardRequest } from '@sqlorbit/core';
import { makeLens } from './helpers';

/**
 * Raw statement text, parameter values and request URLs must not stay reachable from retained
 * SQLOrbit state once the application has dropped them (phase 4 security audit, SEC4-04).
 *
 * Inputs are flat strings built at runtime (a heap snapshot only shows the text of flat strings),
 * and the test keeps only reversed copies of the markers, so a marker found in the snapshot is
 * held by SQLOrbit. Taking a snapshot runs a full garbage collection first.
 */
const flat = (s: string): string => Buffer.from(s, 'utf8').toString('utf8');
const reverse = (s: string): string => [...s].reverse().join('');

async function heapText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of getHeapSnapshot()) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

describe('retained state does not keep raw input alive', () => {
  it('holds no raw SQL text, parameter value or raw URL after the application dropped them', async () => {
    const lens = makeLens();
    const reversed: Record<string, string> = {};
    const mark = (name: string): string => {
      const m = `ZQ${name}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      reversed[name] = flat(reverse(m));
      return m;
    };
    ((): void => {
      const base = { durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'test', context: null };
      // Normalizes to a single token of 13+ characters: used to be stored as a slice of the raw SQL.
      lens.record({ ...base, sql: flat(`refresh_materialized_reporting_views /* user=${mark('single')} */`), parameters: [] });
      lens.record({ ...base, sql: flat(`SELECT customer_identifier FROM customer_accounts WHERE password_hash = '${mark('literal')}'`), parameters: [] });
      lens.record({ ...base, sql: flat('SELECT * FROM users WHERE email = $1'), parameters: [flat(mark('param'))] });
      const ctx = lens.beginRequest('GET', flat(`/notifications?api_key=${mark('url')}`));
      lens.endRequest(ctx, 200, undefined);
    })();
    assert.equal(lens.store.eventCount, 3);

    const text = await heapText();
    const retained = Object.keys(reversed).filter((name) => text.includes(reverse(reversed[name] as string)));
    assert.deepEqual(retained, []);
  });
});

/**
 * Production readiness audit PRD-01, milestone M1. Same method as above, with two more constraints:
 *  - A heap snapshot holds only about the first 1 024 characters of a string's text, so every marker sits within that many characters of
 *    the start of the string that would hold it. A marker further in would not be found even when held.
 *  - V8 keeps the subject of the last successful RegExp match anywhere in the process (RegExp.input). Only one subject is held at a time, so
 *    each case is recorded and checked on its own: a later case would replace an earlier one's subject and hide it.
 * Each test also checks a control the method must find, so a pass is not a snapshot that shows nothing.
 */
describe('M1: retained and process-wide state keeps no raw or discarded text', () => {
  const base = { durationMs: 1, startedAt: Date.now(), source: 'test', context: null };
  const reversed: Record<string, string> = {};
  const mark = (name: string): string => {
    const m = `ZQ${name}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
    reversed[name] = flat(reverse(m));
    return m;
  };
  /** Names of the markers now found in the heap. Waits a turn first: WeakRef targets and the like stay alive until the current job ends. */
  async function held(names: string[]): Promise<string[]> {
    await new Promise((resolve) => setImmediate(resolve));
    const text = await heapText();
    return names.filter((name) => text.includes(reverse(reversed[name] as string)));
  }
  /** Columns that push a marker past a cut at 100 characters but keep it within the first 1 024 of the statement. */
  const wide = (table: string, tail: string) => flat(`SELECT ${Array.from({ length: 12 }, (_, i) => `${table}_column_${i}`).join(', ')}, ${tail} FROM ${table} WHERE id = ?`);

  it('PRD-01: nothing past maxQueryLength of a long statement is held', async () => {
    const lens = makeLens({ maxQueryLength: 100 });
    ((): void => {
      for (const engine of ['postgres', 'mariadb', 'sqlite']) lens.record({ ...base, engine, sql: wide(`t_${engine}`, `${mark(`cut_${engine}`)}_col`).replace('?', engine === 'postgres' ? '$1' : '?'), parameters: [] });
      lens.record({ ...base, engine: 'postgres', sql: flat(`SELECT ${mark('kept')}_col FROM t`), parameters: [] });
    })();
    assert.ok(lens.store.getEvents().slice(0, 3).every((e) => e.info.sql.length === 101));
    assert.deepEqual(await held(['cut_postgres', 'cut_mariadb', 'cut_sqlite', 'kept']), ['kept'], 'only the control, stored by design, is found');
  });

  it('PRD-01: heap growth of long distinct statements is that of statements of the stored length (no snapshot taken)', async (t) => {
    // Heap in use after a full garbage collection: taking a heap snapshot runs one (no --expose-gc needed).
    const heapAfterGc = async (): Promise<number> => {
      for await (const chunk of getHeapSnapshot()) void chunk;
      return process.memoryUsage().heapUsed;
    };
    const n = 1000;
    const statement = (i: number, columns: number) =>
      `SELECT ${Array.from({ length: columns }, (_, c) => `t${i}_column_${c}`).join(', ')} FROM t${i} WHERE id = $1`;
    const fill = (lens: ReturnType<typeof makeLens>, columns: number) => {
      for (let i = 0; i < n; i++) lens.record({ ...base, engine: 'postgres', sql: flat(statement(i, columns)), parameters: [i] });
    };
    const h0 = await heapAfterGc();
    const short = makeLens({ maxQueryLength: 100 });
    fill(short, 8); // about 140 characters: stored as 101, like the long ones
    const h1 = await heapAfterGc();
    const long = makeLens({ maxQueryLength: 100 });
    fill(long, 600); // about 10 000 characters, 100 times maxQueryLength
    const h2 = await heapAfterGc();
    const shortGrowth = h1 - h0;
    const longGrowth = h2 - h1;
    assert.equal(short.store.fingerprintCount, n);
    assert.equal(long.store.fingerprintCount, n);
    assert.ok(long.store.getEvents().every((e) => e.info.sql.length === 101));
    // Holding the whole statements would add about 10 MB (n × 10 000 one-byte characters). M1 acceptance criterion 1: at most 1.5 times the
    // growth of statements of the stored length, plus 0.5 MB for allocation noise.
    const MB = 1024 * 1024;
    t.diagnostic(`heap growth: long ${(longGrowth / MB).toFixed(2)} MB, short ${(shortGrowth / MB).toFixed(2)} MB`);
    assert.ok(longGrowth <= 1.5 * shortGrowth + 0.5 * MB, `long statements grew the heap by ${(longGrowth / MB).toFixed(2)} MB, short ones by ${(shortGrowth / MB).toFixed(2)} MB`);
  });

  it('PRD-07: no raw statement is held after reading MariaDB or MySQL SQL, a paged SELECT or a SET statement', async () => {
    const cases: Array<[string, string, (m: string) => string, unknown]> = [
      ['mariadbNonAscii', 'mariadb', (m) => `SELECT id FROM customers WHERE name = 'Jos\u00e9' AND token = '${m}'`, undefined],
      ['mysqlNonAscii', 'mysql', (m) => `SELECT id FROM customers WHERE name = '\u00c5sa' AND token = '${m}'`, undefined],
      ['mariadbNonAsciiFailed', 'mariadb', (m) => `SELECT id FROM t WHERE x = 'Jos\u00e9' AND y = '${m}'`, Object.assign(new Error('x'), { errno: 1062 })],
      ['postgresOffsetPaging', 'postgres', (m) => `SELECT id FROM orders WHERE note = '${m}' ORDER BY id LIMIT $1 OFFSET $2`, undefined],
      ['mysqlOffsetPaging', 'mysql', (m) => `SELECT id FROM orders WHERE note = '${m}' ORDER BY id LIMIT ? OFFSET ?`, undefined],
      ['sqliteLiteralPaging', 'sqlite', (m) => `SELECT id FROM orders WHERE note = '${m}' ORDER BY id LIMIT 10 OFFSET 20`, undefined],
      ['mysqlSetCollation', 'mysql', (m) => `SET @tag = '${m}', collation_connection = utf8mb4_general_ci`, undefined],
    ];
    const found: string[] = [];
    for (const [name, engine, make, error] of cases) {
      const lens = makeLens();
      ((): void => {
        lens.record({ ...base, engine, sql: flat(make(mark(name))), parameters: [10, 20], ...(error ? { error } : {}) });
      })();
      found.push(...(await held([name])));
      assert.equal(lens.store.eventCount, 1, name);
    }
    assert.deepEqual(found, []);
    // Control: a raw statement kept as the last RegExp subject is found.
    ((): void => void /ZQ/.test(flat(`SELECT '${mark('regexControl')}'`)))();
    assert.deepEqual(await held(['regexControl']), ['regexControl']);
    /(?:)/.test('');
  });

  it('PRD-07: no raw URL is held by a request record under a learned route word', async () => {
    const lens = makeLens();
    lens.context.learnRoute('/notifications/:id');
    lens.context.learnRoute('/subscriptions');
    const cases: Array<[string, (m: string) => string, string]> = [
      ['nested', (m) => `/notifications/42?api_key=${m}`, '/notifications/…'],
      ['single', (m) => `/subscriptions?api_key=${m}`, '/subscriptions'],
      ['fragment', (m) => `/notifications/42#token=${m}`, '/notifications/…'],
    ];
    const found: string[] = [];
    for (const [name, make, path] of cases) {
      ((): void => {
        const ctx = lens.beginRequest('GET', flat(make(mark(name))));
        lens.endRequest(ctx, 200, undefined);
      })();
      // Before the path is read: comparing a string flattens it, which would drop what it holds and hide the case.
      found.push(...(await held([name])));
      assert.equal(lens.store.getRequests().at(-1)?.path, path, name);
    }
    assert.deepEqual(found, []);
  });

  /**
   * M1.1 (F1): a framework adapter can build the route template from slices of the request URL (@sqlorbit/http builds an Express mount's
   * template from `req.baseUrl`). The route is built here the same way: "/" + a slice of the URL + "/:id". Learning a route word flattened
   * the string as a side effect, so the URL stayed reachable only once the 256 route words were learned, when learning stops.
   */
  it('M1.1: no raw URL is held by a stored route, before, at or after the learned route-word limit', async () => {
    const found: string[] = [];
    for (const learned of [0, 255, 256, 300]) {
      const lens = makeLens();
      for (let i = 0; i < learned; i++) lens.context.learnRoute(`/w${i}x/:id`);
      const name = `route${learned}`;
      ((): void => {
        const url = flat(`/organizations/42?api_key=${mark(name)}`);
        const ctx = lens.beginRequest('GET', url);
        lens.endRequest(ctx, 200, `/${url.slice(1, 14)}` + '/:id');
      })();
      found.push(...(await held([name])));
      // Read only after the snapshot (see above). The template is kept, and learned only while there is room for another word.
      assert.equal(lens.store.getRequests().at(-1)?.route, '/organizations/:id', name);
      assert.equal(lens.beginRequest('GET', '/organizations/1').path, learned < 256 ? '/organizations/…' : '/:param/…', name);
    }
    assert.deepEqual(found, []);
    // Control: a route that keeps a slice of the URL is found.
    const kept = ((): string => flat(`/organizations/42?api_key=${mark('routeControl')}`).slice(0, 14))();
    assert.deepEqual(await held(['routeControl']), ['routeControl']);
    assert.equal(kept, '/organizations');
  });

  it('PRD-17: reset() releases the analysis and the dashboard\'s cached snapshot body, programmatic or through the API', async () => {
    const TOKEN = randomBytes(32).toString('base64url');
    for (const via of ['reset()', 'api/reset']) {
      const lens = makeLens();
      const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets: { get: () => undefined } });
      const req = (route: 'api-snapshot' | 'api-reset'): DashboardRequest => ({
        route,
        basePath: '/__sqlorbit',
        headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}`, [CSRF_HEADER]: '1' },
        secure: false,
        peerAddress: '127.0.0.1',
        raw: {},
      });
      const names = [0, 1, 2].map((i) => `${via === 'reset()' ? 'programmatic' : 'api'}_${i}`);
      ((): void => {
        for (const [i, name] of names.entries()) lens.record({ ...base, engine: 'postgres', sql: flat(`SELECT ${mark(name)}_c FROM reset_table_${i}`), parameters: [] });
      })();
      // The response is not kept, only a WeakRef to its body: the handler's cached Buffer, whose bytes a heap snapshot does not show as text.
      const body = await (async () => new WeakRef((await handler.handle(req('api-snapshot'))).body as object))();
      assert.deepEqual(await held(names), names, `${via}: stored and analysed before the reset`);
      assert.ok(body.deref(), `${via}: the snapshot body is cached before the reset`);
      if (via === 'reset()') lens.reset();
      else assert.equal((await handler.handle(req('api-reset'))).status, 200);
      assert.deepEqual(await held(names), [], `${via}: nothing is held after the reset`);
      assert.equal(body.deref(), undefined, `${via}: the cached snapshot body is released`);
      lens.record({ ...base, engine: 'postgres', sql: 'SELECT 1', parameters: [] });
      assert.equal(JSON.parse(String((await handler.handle(req('api-snapshot'))).body)).window.retainedEvents, 1, `${via}: recording continues`);
      lens.close();
    }
  });
});
