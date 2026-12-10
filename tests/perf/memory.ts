import { spawnSync } from 'node:child_process';
import pg from 'pg';
import { SQLOrbit } from '@sqlorbit/core';
import { instrumentPg } from '@sqlorbit/pg';
import { silentLogger, testPg } from '../support/db';

/**
 * Memory retention with real PostgreSQL: heap after a full GC, and the process's resident set size,
 * while QUERIES statements run through an instrumented pg pool (concurrency 8, one request scope per
 * statement, default limits: maxEvents 5 000, maxRequests 2 000). Each scenario runs in its own
 * process (`--expose-gc`). Longer runs add a checkpoint at every doubling from 40 000.
 *
 *   npm run bench:memory
 *   SO_BENCH_MEMORY_QUERIES=320000 npm run bench:memory   (sustained volume)
 */

const QUERIES = Number(process.env.SO_BENCH_MEMORY_QUERIES ?? 30_000);
const CHECKPOINTS = [0, 2_500, 5_000, 10_000, 20_000];
for (let c = 40_000; c < QUERIES; c *= 2) CHECKPOINTS.push(c);
CHECKPOINTS.push(QUERIES);
type Point = { queries: number; heapMB: number; rssMB: number; heapTotalMB: number; externalMB: number; events: number; fingerprints: number };
const PAD = Array.from({ length: 60 }, (_, i) => `name AS c${i}`).join(', ');

const SCENARIOS: Record<string, { enabled: boolean; sql: (i: number) => string }> = {
  'disabled, 20 shapes': { enabled: false, sql: (i) => `SELECT ${i % 20} AS shape_${i % 20}, $1::int AS v` },
  'enabled, 20 shapes': { enabled: true, sql: (i) => `SELECT ${i % 20} AS shape_${i % 20}, $1::int AS v` },
  'enabled, a distinct shape per statement': { enabled: true, sql: (i) => `SELECT $1::int AS shape_${i}` },
  'enabled, distinct ~1 KB statements': { enabled: true, sql: (i) => `SELECT $1::int AS shape_${i}, ${PAD} FROM (SELECT 'x'::text AS name) t` },
};

async function child(name: string): Promise<void> {
  const scenario = SCENARIOS[name]!;
  const gc = (globalThis as { gc?: () => void }).gc!;
  const lens = scenario.enabled ? new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' }) : new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
  const pool = new pg.Pool({ ...testPg()!, max: 8 });
  instrumentPg(pool, lens);
  await pool.query('SELECT 1'); // connect before the baseline
  const points: Point[] = [];
  const sample = (queries: number) => {
    gc();
    gc();
    const usage = process.memoryUsage();
    points.push({ queries, heapMB: usage.heapUsed / 1024 / 1024, rssMB: usage.rss / 1024 / 1024, heapTotalMB: usage.heapTotal / 1024 / 1024, externalMB: usage.external / 1024 / 1024, events: lens.store.eventCount, fingerprints: lens.store.fingerprintCount });
  };
  sample(0);
  let next = 0;
  for (const target of CHECKPOINTS.slice(1)) {
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        while (next < target) {
          const i = next++;
          const run = () => pool.query(scenario.sql(i), [i]);
          if (!lens.enabled) {
            await run();
            continue;
          }
          const ctx = lens.beginRequest('GET', `/items/${i}`);
          await lens.context.run(ctx, run);
          lens.endRequest(ctx, 200, '/items/:id');
        }
      }),
    );
    sample(target);
  }
  lens.close();
  await pool.end();
  process.stdout.write(`@@RESULT ${JSON.stringify(points)}\n`);
}

function main(): void {
  if (!testPg()) {
    console.log('skipped: no PostgreSQL settings (use "npm run bench:memory")');
    return;
  }
  console.log(`Node ${process.version}, ${process.platform}/${process.arch}; ${QUERIES} statements per scenario; heap after GC (MB) and retained events / fingerprints\n`);
  console.log(`| Scenario | ${CHECKPOINTS.map((c) => `after ${c}`).join(' | ')} | growth 5 000 → ${QUERIES} |`);
  console.log(`|---|${CHECKPOINTS.map(() => '---').join('|')}|---|`);
  const rss: string[] = [];
  for (const name of Object.keys(SCENARIOS)) {
    const out = spawnSync(process.execPath, ['--expose-gc', __filename], { env: { ...process.env, SO_BENCH_CHILD: name }, encoding: 'utf8' });
    const line = out.stdout.split('\n').find((l) => l.startsWith('@@RESULT '));
    if (out.status !== 0 || !line) {
      console.error(`${name} failed:\n${out.stderr}`);
      process.exitCode = 1;
      continue;
    }
    const points = JSON.parse(line.slice(9)) as Point[];
    const at = (n: number) => points.find((p) => p.queries === n)!;
    const cells = points.map((p) => `${p.heapMB.toFixed(1)} (${p.events} / ${p.fingerprints})`);
    console.log(`| ${name} | ${cells.join(' | ')} | ${(at(QUERIES).heapMB - at(5_000).heapMB >= 0 ? '+' : '')}${(at(QUERIES).heapMB - at(5_000).heapMB).toFixed(1)} MB |`);
    const rssGrowth = at(QUERIES).rssMB - at(5_000).rssMB;
    rss.push(`| ${name} | ${points.map((p) => `${p.rssMB.toFixed(1)} (${p.heapTotalMB.toFixed(1)} / ${p.externalMB.toFixed(1)})`).join(' | ')} | ${rssGrowth >= 0 ? '+' : ''}${rssGrowth.toFixed(1)} MB |`);
  }
  console.log(`
Resident set size (MB, after the same full GC; includes code, buffers and freed memory the allocator keeps), with V8's reserved heap (heapTotal) / external memory
`);
  console.log(`| Scenario | ${CHECKPOINTS.map((c) => `after ${c}`).join(' | ')} | growth 5 000 → ${QUERIES} |`);
  console.log(`|---|${CHECKPOINTS.map(() => '---').join('|')}|---|`);
  for (const row of rss) console.log(row);
}

if (process.env.SO_BENCH_CHILD) {
  child(process.env.SO_BENCH_CHILD).catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  main();
}
