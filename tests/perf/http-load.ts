import { fork } from 'node:child_process';
import { Agent, createServer, request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { performance } from 'node:perf_hooks';
import pg from 'pg';
import { SQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { instrumentPg } from '@sqlorbit/pg';
import { randomToken, silentLogger, testPg } from '../support/db';

/**
 * HTTP requests per second with SQLOrbit disabled and enabled: a node:http server with
 * @sqlorbit/http request scopes and an instrumented pg pool (10 connections); every request runs
 * three statements (two by primary key, one returning 20 rows). Load comes from a separate process
 * (keep-alive, closed loop), so the server's CPU time per request excludes the load generator.
 * Modes alternate over rounds; each mode gets a fresh SQLOrbit and server.
 *
 *   npm run bench:http
 */

const ROUNDS = Number(process.env.SO_BENCH_ROUNDS ?? 5);
const DURATION_MS = Number(process.env.SO_BENCH_DURATION_MS ?? 3000);
const LEVELS = [16, 64];

interface LoadResult {
  requests: number;
  errors: number;
  latencies: number[];
}

/** Load generator (child process): `concurrency` keep-alive clients for `duration` ms. */
async function loadChild(): Promise<void> {
  const port = Number(process.env.SO_LOAD_PORT);
  const concurrency = Number(process.env.SO_LOAD_CONCURRENCY);
  const duration = Number(process.env.SO_LOAD_DURATION_MS);
  const agent = new Agent({ keepAlive: true, maxSockets: concurrency });
  const latencies: number[] = [];
  let errors = 0;
  const get = (path: string) =>
    new Promise<number>((resolve) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, agent }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', () => resolve(0));
      req.end();
    });
  // Warm-up, then the measured window.
  for (const [ms, record] of [[Math.min(1000, duration / 3), false], [duration, true]] as const) {
    const deadline = performance.now() + ms;
    await Promise.all(
      Array.from({ length: concurrency }, async (_, w) => {
        for (let i = w; performance.now() < deadline; i += concurrency) {
          const t = performance.now();
          const status = await get(`/items/${(i % 1000) + 1}`);
          if (!record) continue;
          if (status !== 200) errors++;
          latencies.push(performance.now() - t);
        }
      }),
    );
    if (!record) process.send!({ warmedUp: true });
  }
  agent.destroy();
  process.send!({ requests: latencies.length, errors, latencies } satisfies LoadResult);
}

async function startServer(enabled: boolean, pool: pg.Pool): Promise<{ server: Server; lens: SQLOrbit; port: number }> {
  const lens = enabled ? new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' }) : new SQLOrbit({}, silentLogger, { NODE_ENV: 'production' });
  instrumentPg(pool, lens);
  const http = createSQLOrbitHttp(lens, { auth: { token: randomToken() }, logger: { info() {}, warn() {}, error() {} } });
  const server = createServer((req, res) =>
    http.trackRequest(req, res, async () => {
      const id = Number(/\/items\/(\d+)/.exec(req.url ?? '')?.[1] ?? 1);
      http.setRoute(req, '/items/:id');
      try {
        const { rows } = await pool.query('SELECT id, name FROM bench_item WHERE id = $1', [id]);
        await pool.query('SELECT payload FROM bench_item WHERE id = $1', [id]);
        await pool.query('SELECT id, name FROM bench_item WHERE id > $1 ORDER BY id LIMIT 20', [id]);
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(rows[0] ?? null));
      } catch {
        res.statusCode = 500;
        res.end();
      }
    }),
  );
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, lens, port: (server.address() as AddressInfo).port };
}

function runLoad(port: number, concurrency: number): Promise<{ result: LoadResult; cpuUsPerRequest: number; seconds: number }> {
  return new Promise((resolve, reject) => {
    const child = fork(__filename, [], { env: { ...process.env, SO_LOAD_CHILD: '1', SO_LOAD_PORT: String(port), SO_LOAD_CONCURRENCY: String(concurrency), SO_LOAD_DURATION_MS: String(DURATION_MS) } });
    let cpu0 = process.cpuUsage();
    let t0 = performance.now();
    child.on('message', (m: Partial<LoadResult> & { warmedUp?: boolean }) => {
      if (m.warmedUp) {
        cpu0 = process.cpuUsage();
        t0 = performance.now();
        return;
      }
      const cpu = process.cpuUsage(cpu0);
      const result = m as LoadResult;
      resolve({ result, cpuUsPerRequest: (cpu.user + cpu.system) / Math.max(1, result.requests), seconds: (performance.now() - t0) / 1000 });
    });
    child.on('error', reject);
    child.on('exit', (code) => code !== 0 && reject(new Error(`load generator exited with ${code}`)));
  });
}

function quantile(values: number[], q: number): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(q * s.length) - 1))] ?? NaN;
}
const median = (v: number[]) => quantile(v, 0.5);

async function main(): Promise<void> {
  const conf = testPg();
  if (!conf) {
    console.log('skipped: no PostgreSQL settings (use "npm run bench:http")');
    return;
  }
  const setup = new pg.Pool({ ...conf, max: 1 });
  await setup.query('drop table if exists bench_item');
  await setup.query('create table bench_item (id int primary key, name varchar(64) not null, payload varchar(255) not null)');
  await setup.query("insert into bench_item select g, 'item-' || g, 'payload-' || g || '-' || repeat('p', 180) from generate_series(1, 1000) g");
  await setup.end();

  const modes = ['disabled', 'enabled'] as const;
  type Cell = { rps: number[]; cpu: number[]; latencies: number[]; captured: number[]; errors: number };
  const cells: Record<string, Cell> = {};
  for (let round = 0; round < ROUNDS; round++) {
    for (const concurrency of LEVELS) {
      for (const mode of round % 2 === 0 ? modes : [...modes].reverse()) {
        const pool = new pg.Pool({ ...conf, max: 10 });
        const { server, lens, port } = await startServer(mode === 'enabled', pool);
        const { result, cpuUsPerRequest, seconds } = await runLoad(port, concurrency);
        const cell = (cells[`${mode}@${concurrency}`] ??= { rps: [], cpu: [], latencies: [], captured: [], errors: 0 });
        cell.rps.push(result.requests / seconds);
        cell.cpu.push(cpuUsPerRequest);
        cell.latencies.push(...result.latencies);
        cell.captured.push(lens.store.counters.captured);
        cell.errors += result.errors;
        lens.close();
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await pool.end();
      }
    }
  }
  console.log(`Node ${process.version}, ${process.platform}/${process.arch}; ${ROUNDS} rounds × ${DURATION_MS} ms per mode and concurrency; 3 statements per request\n`);
  console.log('| Concurrency | Mode | requests/s (median of rounds; range) | Δ vs disabled | p50 ms | p95 ms | p99 ms | server CPU µs/request (median; range) | errors |');
  console.log('|---|---|---|---|---|---|---|---|---|');
  for (const concurrency of LEVELS) {
    const base = median(cells[`disabled@${concurrency}`]!.rps);
    for (const mode of modes) {
      const c = cells[`${mode}@${concurrency}`]!;
      const rps = median(c.rps);
      const delta = mode === 'disabled' ? '–' : `${(((rps - base) / base) * 100).toFixed(1)}%`;
      console.log(
        `| ${concurrency} | ${mode} | ${rps.toFixed(0)} (${Math.min(...c.rps).toFixed(0)}–${Math.max(...c.rps).toFixed(0)}) | ${delta} | ${median(c.latencies).toFixed(2)} | ${quantile(c.latencies, 0.95).toFixed(2)} | ${quantile(c.latencies, 0.99).toFixed(2)} | ${median(c.cpu).toFixed(0)} (${Math.min(...c.cpu).toFixed(0)}–${Math.max(...c.cpu).toFixed(0)}) | ${c.errors} |`,
      );
    }
  }
}

if (process.env.SO_LOAD_CHILD) {
  loadChild().catch((err) => {
    console.error(err);
    process.exit(1);
  });
} else {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
