import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { DashboardHandler, SQLOrbit, type DashboardRequest } from '@sqlorbit/core';
import { randomToken, silentLogger } from '../support/db';

/**
 * Dashboard load measurement: what an open dashboard costs the host process.
 *
 * The main thread serves the real DashboardHandler and a minimal
 * "application" route. A worker thread (its own event loop) drives concurrent
 * application traffic, with and without dashboard clients polling the
 * snapshot API. Reported: snapshot latency and size, application latency
 * (p50/p95/p99) and the server's event-loop delay. No database: query
 * recording is simulated, so the numbers isolate the dashboard's cost.
 *
 * "static": the store does not change while the dashboard polls (an idle app).
 * "live": every application request records one more query, so every poll
 * analyzes new data (an app under load with the dashboard open).
 *
 * Every snapshot poll must be answered 200; any other status stops the run with the
 * handler's error code. All pollers authenticate with the bearer token from the same
 * loopback address, so they share one API rate-limit budget (burst 20, then 2/s): the
 * three-tab scenario stays within it up to about 19 s per scenario; longer
 * SO_LOAD_DURATION_MS values end in 429 too_many_requests.
 *
 *   npm run bench:dashboard
 *
 * Numbers depend on hardware; compare runs on the same machine only.
 */

const DURATION_MS = Number(process.env.SO_LOAD_DURATION_MS ?? 10_000);
const APP_CONCURRENCY = 16;
const PAD = 'x'.repeat(1900);

type Scenario = 'typical' | 'worst';

interface LoadPlan {
  port: number;
  token: string;
  pollers: number;
  pollIntervalMs: number;
  durationMs: number;
}

interface LoadResult {
  app: number[];
  snap: number[];
  snapBytes: number;
}

interface Reply {
  ms: number;
  bytes: number;
  status: number;
  /** For a status other than 200: the handler's error code, see {@link errorCode}. */
  error?: string;
}

/** The `error` field of a dashboard error response if it is a plain lower-case code, else "unknown"; nothing else is echoed. */
function errorCode(body: Buffer): string {
  try {
    const e = (JSON.parse(body.toString('utf8')) as { error?: unknown }).error;
    return typeof e === 'string' && /^[a-z_]{1,64}$/.test(e) ? e : 'unknown';
  } catch {
    return 'unknown';
  }
}

function get(port: number, path: string, headers: Record<string, string> = {}): Promise<Reply> {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers, agent: false }, (res: IncomingMessage) => {
      let bytes = 0;
      // Only an error answer is kept (a few hundred bytes at most), so measured polls copy nothing.
      const failed = res.statusCode !== 200;
      const kept: Buffer[] = [];
      res.on('data', (c: Buffer) => {
        bytes += c.length;
        if (failed && bytes <= 4096) kept.push(c);
      });
      res.on('end', () => resolve({ ms: performance.now() - t0, bytes, status: res.statusCode ?? 0, ...(failed ? { error: errorCode(Buffer.concat(kept)) } : {}) }));
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * The DashboardRequest for a request to this harness's dashboard route. `peerAddress` is the
 * connection's own peer (SA-02): without it the handler refuses every request with 403
 * remote_access_disabled. The server listens on 127.0.0.1 only, so the peer is loopback.
 * Exercised by tests/ci/bench-dashboard-requests.test.mjs.
 */
export function dashboardRequest(req: IncomingMessage): DashboardRequest {
  return {
    route: 'api-snapshot',
    basePath: '/__sqlorbit',
    headers: req.headers,
    secure: false,
    raw: req,
    remoteAddress: req.socket.remoteAddress,
    peerAddress: req.socket.remoteAddress,
  };
}

/** Worker side: generates load and reports raw samples. */
async function generateLoad(plan: LoadPlan): Promise<LoadResult> {
  const auth = { authorization: `Bearer ${plan.token}` };
  const result: LoadResult = { app: [], snap: [], snapBytes: 0 };
  const end = Date.now() + plan.durationMs;
  const appWorkers = Array.from({ length: APP_CONCURRENCY }, async () => {
    while (Date.now() < end) result.app.push((await get(plan.port, '/app')).ms);
  });
  const pollWorkers = Array.from({ length: plan.pollers }, async (_, i) => {
    await new Promise((r) => setTimeout(r, (plan.pollIntervalMs / plan.pollers) * i)); // stagger like independent tabs
    while (Date.now() < end) {
      const r = await get(plan.port, '/__sqlorbit/api/snapshot', auth);
      if (r.status !== 200) throw new Error(`snapshot status ${r.status} (${r.error})`);
      result.snap.push(r.ms);
      result.snapBytes = r.bytes;
      await new Promise((res) => setTimeout(res, plan.pollIntervalMs));
    }
  });
  await Promise.all([...appWorkers, ...pollWorkers]);
  return result;
}

/** typical: 200 short shapes; worst: 5 000 distinct ~2 000-character shapes (the documented worst case). */
function sqlFor(scenario: Scenario, i: number): string {
  const t = `t${i % 200}`;
  return scenario === 'typical' ? `SELECT \`${t}\`.\`id\`, \`${t}\`.\`name\` FROM \`${t}\` WHERE \`${t}\`.\`id\` = ?` : `SELECT col_${i % 5000}_${PAD} FROM t${i % 5000} WHERE id = ?`;
}

function recordOne(lens: SQLOrbit, scenario: Scenario, i: number): void {
  const route = `/r${i % 50}`;
  const ctx = lens.beginRequest('GET', route);
  lens.context.run(ctx, () => lens.record({ sql: sqlFor(scenario, i), parameters: [i], durationMs: (i * 7) % 300, startedAt: Date.now(), engine: 'mariadb', source: 'bench' }));
  lens.endRequest(ctx, 200, route);
}

function pct(samples: number[], q: number): number {
  const s = [...samples].sort((a, b) => a - b);
  return s.length ? (s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] as number) : 0;
}

async function run(scenario: Scenario, live: boolean, pollers: number, pollIntervalMs: number): Promise<void> {
  const token = randomToken();
  const lens = new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
  for (let i = 0; i < 5000; i++) recordOne(lens, scenario, i);
  let next = 5000;
  const handler = new DashboardHandler(lens, { auth: { token }, assets: { get: () => undefined } });
  const server = createServer((req, res) => {
    if (req.url === '/app') {
      if (live) recordOne(lens, scenario, next++);
      setImmediate(() => res.end('{"ok":true}')); // a cheap application route with one async hop
      return;
    }
    void handler.handle(dashboardRequest(req)).then((r) => {
      res.statusCode = r.status;
      for (const [k, v] of Object.entries(r.headers)) res.setHeader(k, v);
      res.end(r.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  // Warm-up, and proof that the dashboard answers this harness before anything is measured.
  const warm = await get(port, '/__sqlorbit/api/snapshot', { authorization: `Bearer ${token}` });
  if (warm.status !== 200) {
    server.close();
    lens.close();
    throw new Error(`warm-up snapshot status ${warm.status} (${warm.error}); expected 200`);
  }

  const loop = monitorEventLoopDelay({ resolution: 1 });
  loop.enable();
  const plan: LoadPlan = { port, token, pollers, pollIntervalMs, durationMs: DURATION_MS };
  const worker = new Worker(__filename, { workerData: plan });
  const result = await new Promise<LoadResult>((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  loop.disable();
  server.close();

  const ms = (ns: number) => (ns / 1e6).toFixed(1);
  console.log(
    `  ${scenario.padEnd(7)} ${live ? 'live  ' : 'static'} pollers=${pollers}@${pollIntervalMs / 1000}s  ` +
      `app p50 ${pct(result.app, 0.5).toFixed(2)} p95 ${pct(result.app, 0.95).toFixed(2)} p99 ${pct(result.app, 0.99).toFixed(2)} ms (${result.app.length} req)  ` +
      `loop delay p50 ${ms(loop.percentile(50))} p99 ${ms(loop.percentile(99))} max ${ms(loop.max)} ms` +
      (pollers
        ? `  snapshot p50 ${pct(result.snap, 0.5).toFixed(1)} p95 ${pct(result.snap, 0.95).toFixed(1)} ms, ${(result.snapBytes / 1e6).toFixed(2)} MB (${result.snap.length} polls)`
        : ''),
  );
}

async function main(): Promise<void> {
  console.log(
    `Node ${process.version} on ${process.platform}/${process.arch}; ${DURATION_MS / 1000} s per scenario, ` +
      `${APP_CONCURRENCY} concurrent app clients in a worker thread, 5 000 retained events`,
  );
  for (const live of [false, true]) {
    for (const scenario of ['typical', 'worst'] as const) {
      await run(scenario, live, 0, 1000);
      await run(scenario, live, 1, 5000); // one dashboard tab at the UI's 5 s refresh
      await run(scenario, live, 3, 1000); // three tabs refreshing every second (stress)
    }
  }
}

if (!isMainThread) void generateLoad(workerData as LoadPlan).then((r) => parentPort?.postMessage(r));
else if (require.main === module) {
  // Run only when executed; tests import dashboardRequest() without starting the benchmark.
  main().catch((err: unknown) => {
    console.error(err);
    process.exit(1);
  });
}
