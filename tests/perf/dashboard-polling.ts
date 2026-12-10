import { createServer, request as httpRequest, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { DashboardHandler, SQLOrbit, type DashboardRequest, type DashboardRoute } from '@sqlorbit/core';
import { randomToken, silentLogger } from '../support/db';

/**
 * Dashboard polling under live application traffic (SEC4-07 / P1).
 *
 * The main thread serves the real DashboardHandler and a cheap application route that records one
 * query per request, so the store changes continuously. A worker thread (its own event loop) runs
 * 16 concurrent application clients and N dashboard clients that either poll the snapshot every
 * `interval` ms, poll it back to back ("tight"), or flood the fingerprint / request details
 * endpoints back to back. Each client has its own session or address.
 *
 * Reported per scenario: application requests/s and p50/p95/p99 latency, event-loop delay,
 * dashboard responses by status, how many snapshots were built and the synchronous time spent
 * building them, and the size of the cached response.
 *
 * After the table, the responses are checked: unauthenticated clients may only get 401; clients
 * polling at an interval only 200; back-to-back clients 200, then 429 once their own API budget is
 * spent; details clients also 404, because the ids they ask for are picked before the run and the
 * live traffic evicts them from the bounded store. Any other status (a 403 above all) fails the
 * run, so a refused dashboard is never reported as measured.
 *
 *   npm run bench:dashboard-polling            (SO_LOAD_DURATION_MS, default 5000 per scenario)
 *   SO_SNAPSHOT_MAX_AGE_MS=0 SO_API_RATE_LIMIT=off npm run bench:dashboard-polling   (the behaviour before SEC4-07)
 */

const DURATION_MS = Number(process.env.SO_LOAD_DURATION_MS ?? 5000);
const APP_CONCURRENCY = 16;
const PAD = 'x'.repeat(1900);
/**
 * Snapshot reuse window. 0 reproduces the behaviour before SEC4-07 (a fresh snapshot and
 * serialization per request; details reuse the analysis only while the store is unchanged).
 */
const MAX_AGE_MS = process.env.SO_SNAPSHOT_MAX_AGE_MS === undefined ? undefined : Number(process.env.SO_SNAPSHOT_MAX_AGE_MS);
/** SO_API_RATE_LIMIT=off: no effective per-principal limit (with SO_SNAPSHOT_MAX_AGE_MS=0, the behaviour before SEC4-07). */
const RATE_LIMIT = process.env.SO_API_RATE_LIMIT === 'off' ? { burst: 1_000_000_000, perSecond: 1_000_000_000 } : undefined;

interface Client {
  /** 'unauthenticated': snapshot requests without credentials (401), the cost of the HTTP requests alone. */
  kind: 'snapshot' | 'fingerprint' | 'request' | 'unauthenticated';
  /** Delay between a response and the next request; 0 = back to back. */
  intervalMs: number;
}

interface Scenario {
  name: string;
  worst: boolean;
  clients: Client[];
}

interface Plan {
  port: number;
  token: string;
  clients: Client[];
  durationMs: number;
  fingerprints: string[];
  requestIds: string[];
}

interface LoadResult {
  app: number[];
  dash: number[];
  statuses: Record<string, number>;
}

function get(port: number, path: string, headers: Record<string, string>): Promise<{ ms: number; status: number }> {
  const t0 = performance.now();
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, headers, agent: false }, (res: IncomingMessage) => {
      res.resume();
      res.on('end', () => resolve({ ms: performance.now() - t0, status: res.statusCode ?? 0 }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function generateLoad(plan: Plan): Promise<LoadResult> {
  const result: LoadResult = { app: [], dash: [], statuses: {} };
  const end = Date.now() + plan.durationMs;
  const app = Array.from({ length: APP_CONCURRENCY }, async () => {
    while (Date.now() < end) result.app.push((await get(plan.port, '/app', {})).ms);
  });
  const dash = plan.clients.map(async (client, c) => {
    // Every client is its own principal: a bearer token from its own (simulated) address.
    const headers: Record<string, string> = client.kind === 'unauthenticated' ? { 'x-bench-client': String(c) } : { authorization: `Bearer ${plan.token}`, 'x-bench-client': String(c) };
    await new Promise((r) => setTimeout(r, (client.intervalMs / Math.max(1, plan.clients.length)) * c));
    for (let i = 0; Date.now() < end; i++) {
      const path =
        client.kind === 'snapshot' || client.kind === 'unauthenticated'
          ? '/__sqlorbit/api/snapshot'
          : client.kind === 'fingerprint'
            ? `/__sqlorbit/api/fingerprints/${plan.fingerprints[(i * 7 + c) % plan.fingerprints.length]}`
            : `/__sqlorbit/api/requests/${plan.requestIds[(i * 7 + c) % plan.requestIds.length]}`;
      const r = await get(plan.port, path, headers);
      result.dash.push(r.ms);
      result.statuses[r.status] = (result.statuses[r.status] ?? 0) + 1;
      if (client.intervalMs) await new Promise((res) => setTimeout(res, client.intervalMs));
    }
  });
  await Promise.all([...app, ...dash]);
  return result;
}

/**
 * The DashboardRequest for a request to this harness's dashboard routes. `remoteAddress` is the
 * simulated client address (10.0.0.<client + 1>), so every dashboard client is its own principal
 * for the API rate limit. `peerAddress` is the connection's real peer (SA-02), kept apart from it:
 * without it the handler refuses every request with 403 remote_access_disabled. The server listens
 * on 127.0.0.1 only, so the peer is loopback. Exercised by tests/ci/bench-dashboard-requests.test.mjs.
 */
export function dashboardRequest(req: IncomingMessage): DashboardRequest {
  const parts = (req.url ?? '').split('/');
  const route: DashboardRoute = parts[3] === 'snapshot' ? 'api-snapshot' : parts[3] === 'fingerprints' ? 'api-fingerprint' : 'api-request';
  const client = req.headers['x-bench-client'];
  return {
    route,
    param: parts[4],
    basePath: '/__sqlorbit',
    headers: req.headers,
    secure: false,
    raw: req,
    remoteAddress: `10.0.0.${Number(client) + 1}`,
    peerAddress: req.socket.remoteAddress,
  };
}

/** Statuses a client may receive (see the header comment). */
function allowedStatuses(client: Client): number[] {
  if (client.kind === 'unauthenticated') return [401];
  const allowed = client.intervalMs > 0 ? [200] : [200, 429];
  return client.kind === 'snapshot' ? allowed : [...allowed, 404];
}

/** What is wrong with a scenario's responses, or an empty list. */
function unexpectedResponses(scenario: Scenario, statuses: Record<string, number>): string[] {
  const allowed = new Set(scenario.clients.flatMap(allowedStatuses));
  const problems = Object.entries(statuses)
    .filter(([status]) => !allowed.has(Number(status)))
    .map(([status, n]) => `${n} × HTTP ${status}`);
  if (scenario.clients.some((c) => c.kind !== 'unauthenticated') && !statuses['200']) problems.push('no authenticated request was answered 200');
  return problems;
}

function sqlFor(worst: boolean, i: number): string {
  return worst ? `SELECT col_${i % 5000}_${PAD} FROM t${i % 5000} WHERE id = ?` : `SELECT \`t${i % 200}\`.\`id\` FROM \`t${i % 200}\` WHERE \`t${i % 200}\`.\`id\` = ?`;
}

function recordOne(lens: SQLOrbit, worst: boolean, i: number): void {
  const route = `/r${i % 50}`;
  const ctx = lens.beginRequest('GET', route);
  lens.context.run(ctx, () => lens.record({ sql: sqlFor(worst, i), parameters: [i], durationMs: (i * 7) % 300, startedAt: Date.now(), engine: 'mariadb', source: 'bench' }));
  lens.endRequest(ctx, 200, route);
}

const pct = (samples: number[], q: number): number => {
  const s = [...samples].sort((a, b) => a - b);
  return s.length ? (s[Math.min(s.length - 1, Math.ceil(q * s.length) - 1)] as number) : 0;
};

/** Runs one scenario, prints its row and returns what was wrong with its responses (empty when nothing). */
async function run(scenario: Scenario): Promise<string[]> {
  const token = randomToken();
  const lens = new SQLOrbit({ enabled: true }, silentLogger, { NODE_ENV: 'test' });
  for (let i = 0; i < 5000; i++) recordOne(lens, scenario.worst, i);
  let next = 5000;

  // Count snapshot builds and the synchronous time they take (works on any version of the handler).
  const builds = { count: 0, ms: 0, bytes: 0 };
  const original = lens.snapshot.bind(lens);
  lens.snapshot = (now?: number) => {
    const t = performance.now();
    const s = original(now);
    builds.ms += performance.now() - t;
    builds.count++;
    return s;
  };

  const handler = new DashboardHandler(lens, { auth: { token }, assets: { get: () => undefined }, snapshotMaxAgeMs: MAX_AGE_MS, apiRateLimit: RATE_LIMIT });
  const server = createServer((req, res) => {
    if (req.url === '/app') {
      recordOne(lens, scenario.worst, next++);
      setImmediate(() => res.end('{"ok":true}'));
      return;
    }
    const request = dashboardRequest(req);
    void handler
      .handle(request)
      .then((r) => {
        res.statusCode = r.status;
        for (const [k, v] of Object.entries(r.headers)) res.setHeader(k, v);
        if (request.route === 'api-snapshot' && r.status === 200) builds.bytes = Buffer.byteLength(r.body);
        res.end(r.body);
      });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  const snap = lens.snapshot();
  const plan: Plan = {
    port,
    token,
    clients: scenario.clients,
    durationMs: DURATION_MS,
    fingerprints: snap.fingerprints.slice(0, 200).map((f) => f.fingerprint),
    requestIds: lens.store.getRequests().slice(-200).map((r) => r.id),
  };
  builds.count = 0;
  builds.ms = 0;
  const cpu0 = process.cpuUsage();
  const loop = monitorEventLoopDelay({ resolution: 1 });
  loop.enable();
  const worker = new Worker(__filename, { workerData: plan });
  const result = await new Promise<LoadResult>((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
  });
  loop.disable();
  const cpu = process.cpuUsage(cpu0);
  server.close();
  lens.close();

  const s = DURATION_MS / 1000;
  const ms = (ns: number) => (ns / 1e6).toFixed(1);
  const statuses = Object.entries(result.statuses)
    .map(([k, v]) => `${k}:${v}`)
    .join(' ');
  console.log(
    `| ${scenario.name} | ${(result.app.length / s).toFixed(0)} | ${pct(result.app, 0.5).toFixed(2)} / ${pct(result.app, 0.95).toFixed(2)} / ${pct(result.app, 0.99).toFixed(2)} | ` +
      `${ms(loop.percentile(99))} / ${ms(loop.max)} | ${statuses || '–'} | ${pct(result.dash, 0.5).toFixed(1)} | ` +
      `${(builds.count / s).toFixed(1)} | ${builds.ms.toFixed(0)} (${((builds.ms / DURATION_MS) * 100).toFixed(1)} %) | ` +
      `${(((cpu.user + cpu.system) / 1000 / DURATION_MS) * 100).toFixed(0)} % | ${(builds.bytes / 1e6).toFixed(2)} |`,
  );
  return unexpectedResponses(scenario, result.statuses);
}

const SCENARIOS: Scenario[] = [
  { name: 'worst, no dashboard', worst: true, clients: [] },
  { name: 'worst, 3 clients every 1 s', worst: true, clients: Array.from({ length: 3 }, () => ({ kind: 'snapshot', intervalMs: 1000 })) },
  { name: 'worst, 3 clients every 5 s (UI)', worst: true, clients: Array.from({ length: 3 }, () => ({ kind: 'snapshot', intervalMs: 5000 })) },
  { name: 'worst, 1 client back to back', worst: true, clients: [{ kind: 'snapshot', intervalMs: 0 }] },
  { name: 'worst, 8 clients back to back', worst: true, clients: Array.from({ length: 8 }, () => ({ kind: 'snapshot', intervalMs: 0 })) },
  { name: 'worst, 8 unauthenticated clients back to back (HTTP floor)', worst: true, clients: Array.from({ length: 8 }, () => ({ kind: 'unauthenticated', intervalMs: 0 })) },
  { name: 'worst, 4 clients flood fingerprint details', worst: true, clients: Array.from({ length: 4 }, () => ({ kind: 'fingerprint', intervalMs: 0 })) },
  { name: 'worst, 4 clients flood request details', worst: true, clients: Array.from({ length: 4 }, () => ({ kind: 'request', intervalMs: 0 })) },
  { name: 'typical, 8 clients back to back', worst: false, clients: Array.from({ length: 8 }, () => ({ kind: 'snapshot', intervalMs: 0 })) },
];

async function main(): Promise<void> {
  const only = process.env.SO_BENCH_ONLY;
  console.log(
    `snapshotMaxAgeMs ${MAX_AGE_MS ?? 'default'}, API rate limit ${RATE_LIMIT ? 'off' : 'default'}; Node ${process.version} on ${process.platform}/${process.arch}; ${DURATION_MS / 1000} s per scenario; ${APP_CONCURRENCY} application clients ` +
      `(each request records one query) and the dashboard clients in a worker thread; 5 000 retained events\n`,
  );
  console.log(
    '| Scenario | app req/s | app p50 / p95 / p99 ms | loop delay p99 / max ms | dashboard responses | dashboard p50 ms | snapshot builds/s | build time ms (share of wall time) | server CPU | cached body MB |',
  );
  console.log('|---|---|---|---|---|---|---|---|---|---|');
  const failures: string[] = [];
  for (const scenario of SCENARIOS) {
    if (only && !scenario.name.includes(only)) continue;
    const problems = await run(scenario);
    if (problems.length) failures.push(`${scenario.name}: ${problems.join(', ')}`);
  }
  if (failures.length) {
    // Correctness, reported apart from the measurements: such a row did not measure what it names.
    console.error(`\nUnexpected dashboard responses (the rows above are not valid measurements):\n${failures.map((f) => `  - ${f}`).join('\n')}`);
    process.exitCode = 1;
  }
}

if (!isMainThread) {
  void generateLoad(workerData as Plan).then((r) => parentPort!.postMessage(r));
} else if (require.main === module) {
  // Run only when executed; tests import dashboardRequest() without starting the benchmark.
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
