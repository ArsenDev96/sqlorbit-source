import { performance } from 'node:perf_hooks';
import { QueryHandoff, SQLOrbit, normalizeSql } from '@sqlorbit/core';
import { silentLogger } from '../support/db';

/**
 * In-process costs, no database: SQL normalization and record() by statement size, the hand-off
 * operations, and the analysis behind the dashboard (N+1 detection, endpoint statistics) over a
 * full, bounded store. Each measurement is repeated SO_BENCH_REPEATS times (default 7) after a
 * warm-up; the median and range of the repeats are reported.
 *
 *   npm run bench:micro
 */

const REPEATS = Number(process.env.SO_BENCH_REPEATS ?? 7);

/** Lets queued microtasks and timers run, outside the timed loops. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

async function measure(iterations: number, fn: (i: number) => void): Promise<{ median: number; min: number; max: number }> {
  for (let i = 0; i < Math.min(5000, iterations); i++) fn(i); // warm-up
  await settle();
  const runs: number[] = [];
  for (let r = 0; r < REPEATS; r++) {
    const t0 = performance.now();
    for (let i = 0; i < iterations; i++) fn(i);
    runs.push(((performance.now() - t0) * 1000) / iterations);
    // Every hand-off offer queues its own expiry microtask; without yielding, millions of them would
    // pile up across repeats (more than a 2 GB heap holds). Real adapters yield after each statement.
    await settle();
  }
  runs.sort((a, b) => a - b);
  return { median: runs[Math.floor(runs.length / 2)]!, min: runs[0]!, max: runs[runs.length - 1]! };
}

const fmt = (m: { median: number; min: number; max: number }, unit = 'µs') => `${m.median.toFixed(2)} ${unit} (${m.min.toFixed(2)}–${m.max.toFixed(2)})`;
const row = (label: string, value: string) => console.log(`| ${label} | ${value} |`);

/** A statement of about `bytes` characters: a SELECT with `columns` columns, string literals and an IN list. */
function statement(bytes: number): string {
  const parts = ['SELECT u.id, u.email'];
  let k = 0;
  while (parts.join('').length < bytes - 120) parts.push(`, u.col_${k} AS alias_${k++}`);
  return `${parts.join('')} FROM users u WHERE u.status = 'active' AND u.id IN (1, 2, 3, 4) AND u.name LIKE $1 ORDER BY u.id LIMIT 20`;
}

const lensWith = (options = {}) => new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });

async function main(): Promise<void> {
  console.log(`Node ${process.version}, ${process.platform}/${process.arch}; ${REPEATS} repeats, median (min–max)\n`);
  console.log('| Operation | Cost per call |');
  console.log('|---|---|');
  for (const bytes of [100, 1_000, 10_000, 100_000]) {
    const sql = statement(bytes);
    const iterations = Math.max(50, Math.round(2_000_000 / bytes));
    row(`normalizeSql, ${sql.length} chars (postgres)`, fmt(await measure(iterations, () => normalizeSql(sql, { dialect: 'postgres' }))));
    const lens = lensWith();
    const ctx = lens.beginRequest('GET', '/x');
    row(`record() in a request, ${sql.length} chars, 4 parameters`, fmt(await measure(iterations, (i) => lens.record({ sql, parameters: [i, 'a', 'b', 'c'], durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'bench', context: ctx }))));
  }
  const disabled = new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
  row('record() with SQLOrbit disabled', fmt(await measure(1_000_000, (i) => disabled.record({ sql: 'SELECT 1', parameters: [i], durationMs: 1, startedAt: 0, engine: 'postgres', source: 'bench' }))));
  const sampled = lensWith({ sampleRate: 0 });
  const kb = statement(1000);
  row('record() sampled out (sampleRate 0), 1 000 chars', fmt(await measure(500_000, (i) => sampled.record({ sql: kb, parameters: [i], durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'bench', context: null }))));
  const lens = lensWith();
  row('beginRequest + context.run + endRequest (no query)', fmt(await measure(200_000, () => {
    const c = lens.beginRequest('GET', '/items/1');
    lens.context.run(c, () => undefined);
    lens.endRequest(c, 200, '/items/:id');
  })));

  // Hand-off: what a builder adapter and a driver adapter add per statement.
  const h = new QueryHandoff();
  row('handoff: offer(array) + take (matched)', fmt(await measure(500_000, (i) => {
    const values = [i];
    h.offer(values, 'SELECT $1');
    h.take(values, 'SELECT $1');
  })));
  row('handoff: offer(text) + withdraw (unmatched)', fmt(await measure(500_000, () => {
    h.withdraw(h.offer(undefined, 'SELECT 1'));
  })));
  row('handoff: take with nothing offered (driver adapter alone)', fmt(await measure(1_000_000, (i) => h.take([i], 'SELECT $1'))));
  row('handoff: scope(fn) + take (Prisma, Kysely 0.28)', fmt(await measure(200_000, () => h.scope('SELECT 1', null, () => h.take([1], 'SELECT 1')))));

  // Dashboard analysis over a full store: bounded by maxEvents (default 5000) and maxRequests (2000).
  console.log('\n| Snapshot (dashboard collection) over a full store | Time per uncached snapshot | Response size |');
  console.log('|---|---|---|');
  for (const [label, shapes, nPlusOne] of [
    ['2 000 requests × 2 queries, 1 shape', 1, false],
    ['2 000 requests × 2 queries, 200 shapes', 200, false],
    ['2 000 requests × 2 queries, all distinct shapes', 5000, false],
    ['2 000 requests × 6 queries, N+1 in every request', 200, true],
  ] as const) {
    const store = lensWith();
    for (let r = 0; r < 2000; r++) {
      const c = store.beginRequest('GET', `/items/${r}`);
      store.context.run(c, () => {
        const per = nPlusOne ? 6 : 2;
        for (let q = 0; q < per; q++) {
          const n = r * per + q;
          const sql = nPlusOne && q > 0 ? 'SELECT * FROM item_price WHERE item_id = $1' : `SELECT * FROM t_${n % shapes} WHERE id = $1`;
          store.record({ sql, parameters: [n], durationMs: 1 + (n % 7), startedAt: Date.now(), engine: 'postgres', source: 'bench' });
        }
      });
      store.endRequest(c, 200, '/items/:id');
    }
    let size = 0;
    const m = await measure(1, () => {
      store.store.counters.requests++; // invalidate the cached analysis: measure a fresh one each time
      size = JSON.stringify(store.snapshot()).length;
    });
    console.log(`| ${label} (${store.store.eventCount} events retained, ${store.store.fingerprintCount} fingerprints) | ${fmt({ median: m.median / 1000, min: m.min / 1000, max: m.max / 1000 }, 'ms')} | ${(size / 1024).toFixed(0)} kB |`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
