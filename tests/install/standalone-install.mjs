#!/usr/bin/env node
/**
 * Standalone installation test: SQLOrbit without NestJS or any web framework.
 *
 * 1. `npm pack`s @sqlorbit/core, dashboard, http and pg (nothing is published).
 * 2. Writes a plain Node.js application (CommonJS JavaScript, node:http, pg)
 *    into tests/install/.work-standalone/app, outside the monorepo.
 * 3. Installs the tarballs plus `pg` from the registry and checks that no web
 *    framework, ORM or other database driver was installed.
 * 4. Type-checks the published declarations (skipLibCheck: false).
 * 5. Runs the application against PostgreSQL: queries are captured and
 *    attributed, N+1 is detected, the dashboard is protected, and a graceful
 *    shutdown (sqlOrbit.close(), server.close(), pool.end()) lets the process
 *    exit on its own. A second run with NODE_ENV=production registers nothing.
 *
 * Run: npm run test:standalone   (starts a disposable PostgreSQL container)
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const work = join(here, '.work-standalone');
const tarballs = join(work, 'tarballs');
const app = join(work, 'app');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const win = process.platform === 'win32';
const q = (args) => (win ? args.map((a) => (/[\s&()]/.test(a) ? `"${a}"` : a)) : args);
const run = (cmd, args, cwd, env) => execFileSync(win && cmd.includes(' ') ? `"${cmd}"` : cmd, q(args), { cwd, stdio: 'inherit', shell: win, env: env ?? process.env });
const capture = (cmd, args, cwd) => execFileSync(win && cmd.includes(' ') ? `"${cmd}"` : cmd, q(args), { cwd, encoding: 'utf8', shell: win });

if (!process.env.SO_TEST_PG_HOST) {
  run(process.execPath, [join(repo, 'tests', 'support', 'run-with-databases.mjs'), process.execPath, fileURLToPath(import.meta.url)], repo, {
    ...process.env,
    SO_TEST_DATABASES: 'postgres',
  });
  process.exit(0);
}

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
  console.log(`  ${ok ? '✔' : '✖'} ${name}${detail ? ` (${detail})` : ''}`);
};

rmSync(work, { recursive: true, force: true });
mkdirSync(tarballs, { recursive: true });
mkdirSync(app, { recursive: true });

console.log('\n[standalone] packing packages');
const packed = {};
for (const pkg of ['core', 'dashboard', 'http', 'pg']) {
  const info = JSON.parse(capture(npm, ['pack', '--json', '--pack-destination', tarballs], join(repo, 'packages', pkg)))[0];
  packed[info.name] = `file:${join(tarballs, info.filename).replace(/\\/g, '/')}`;
  console.log(`  ${info.name}: ${info.files.length} files, ${(info.size / 1024).toFixed(1)} kB packed`);
}

writeFileSync(
  join(app, 'package.json'),
  JSON.stringify(
    {
      name: 'plain-node-app',
      private: true,
      type: 'commonjs',
      dependencies: { pg: '8.23.1', ...packed },
      overrides: { '@sqlorbit/core': packed['@sqlorbit/core'], '@sqlorbit/dashboard': packed['@sqlorbit/dashboard'] },
      devDependencies: { typescript: '~6.0.3', '@types/node': '^22.19.0', '@types/pg': '^8.11.0' },
    },
    null,
    2,
  ),
);

// The application: plain JavaScript, node:http, pg. No framework.
writeFileSync(
  join(app, 'app.js'),
  `'use strict';
const http = require('node:http');
const { Pool } = require('pg');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentPg } = require('@sqlorbit/pg');

const pool = new Pool({ host: process.env.PGHOST, port: Number(process.env.PGPORT), user: process.env.PGUSER, password: process.env.PGPASSWORD, database: process.env.PGDATABASE, max: 4 });
const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 }); // enabled only in development/test
instrumentPg(pool, sqlOrbit);
const so = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } });
const sqlOrbitMiddleware = so.middleware();

const server = http.createServer((req, res) => {
  sqlOrbitMiddleware(req, res, async () => {
    try {
      const item = /^\\/items\\/(\\d+)$/.exec(req.url);
      if (item) {
        so.setRoute(req, '/items/:id');
        const { rows } = await pool.query('SELECT id, name FROM sa_item WHERE id = $1', [Number(item[1])]);
        res.setHeader('content-type', 'application/json');
        return res.end(JSON.stringify(rows[0] ?? null));
      }
      if (req.url === '/orders') {
        so.setRoute(req, '/orders');
        const { rows } = await pool.query('SELECT id FROM sa_item ORDER BY id');
        for (const row of rows) await pool.query('SELECT secret FROM sa_item WHERE id = $1', [row.id]);
        return res.end('ok');
      }
      res.statusCode = 404;
      res.end('not found');
    } catch (err) {
      res.statusCode = 500;
      res.end(String(err && err.code));
    }
  });
});

async function main() {
  await pool.query('CREATE TABLE IF NOT EXISTS sa_item (id integer PRIMARY KEY, name text, secret text)');
  await pool.query("INSERT INTO sa_item SELECT g, 'n' || g, 'hunter2-' || g FROM generate_series(1, 6) g ON CONFLICT DO NOTHING");
  server.listen(0, '127.0.0.1', () => console.log('LISTENING ' + server.address().port + ' enabled=' + sqlOrbit.enabled));
}

// Graceful shutdown on "shutdown" from stdin (portable; Windows has no SIGTERM handlers).
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  if (!String(d).includes('shutdown')) return;
  process.stdin.destroy(); // the control pipe itself must not keep the process alive
  sqlOrbit.close();
  server.close(() =>
    pool.end().then(() => {
      console.log('CLOSED');
      // Diagnostics only: if anything still holds the event loop, name it.
      setTimeout(() => console.log('STILL OPEN ' + JSON.stringify(process.getActiveResourcesInfo())), 3000).unref();
    }),
  );
});
main().catch((err) => {
  console.error(err);
  process.exit(1);
});
`,
);

// Type check of the published declarations, as a TypeScript user would see them.
mkdirSync(join(app, 'types'), { recursive: true });
writeFileSync(
  join(app, 'types', 'check.ts'),
  `import { createServer } from 'node:http';
import { Pool, Client } from 'pg';
import { createSQLOrbit, type SQLOrbitOptions, type Snapshot } from '@sqlorbit/core';
import { createSQLOrbitHttp, type SQLOrbitHttp, type DashboardServer } from '@sqlorbit/http';
import { instrumentPg, pgInstrumentationStats } from '@sqlorbit/pg';

const options: SQLOrbitOptions = { slowQueryThresholdMs: 100, nPlusOne: { minRepeats: 5 } };
const lens = createSQLOrbit(options);
const dispose: () => void = instrumentPg(new Pool(), lens);
instrumentPg(new Client(), lens, { engine: 'postgres' });
const so: SQLOrbitHttp = createSQLOrbitHttp(lens, { auth: { token: 'x' }, path: '/__sqlorbit', clientAddress: (req) => req.socket.remoteAddress });
createServer((req, res) => so.middleware()(req, res, () => res.end()));
void so.listen({ port: 0 }).then((s: DashboardServer | undefined) => s?.close());
const snap: Snapshot = lens.snapshot();
void snap.summary.possibleNPlusOne;
void pgInstrumentationStats(new Pool(), lens);
dispose();
lens.close();
`,
);
writeFileSync(
  join(app, 'tsconfig.json'),
  JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'nodenext', moduleResolution: 'nodenext', types: ['node'], strict: true, skipLibCheck: false, noEmit: true }, include: ['types'] }),
);

console.log('\n[standalone] npm install in a fresh directory (registry + local tarballs)');
run(npm, ['install', '--no-audit', '--no-fund', '--loglevel=error'], app);

console.log('\n[standalone] checks');
const tree = JSON.parse(capture(npm, ['ls', '--all', '--json', '--omit=dev'], app));
const names = new Set();
const walk = (deps) => {
  for (const [name, node] of Object.entries(deps ?? {})) {
    if (node.missing || !node.version) continue; // e.g. pg's optional peer pg-native, listed but not installed
    names.add(name);
    walk(node.dependencies);
  }
};
walk(tree.dependencies);
const forbidden = [...names].filter((n) => /^@nestjs\//.test(n) || ['express', 'fastify', 'koa', 'typeorm', 'mysql2', 'mysql', 'reflect-metadata', 'rxjs', '@sqlorbit/nestjs', '@sqlorbit/typeorm'].includes(n));
check('no web framework, ORM or other driver installed', forbidden.length === 0, forbidden.join(', ') || `${names.size} runtime packages: ${[...names].sort().join(', ')}`);

let typesOk = true;
try {
  run(join(app, 'node_modules', '.bin', win ? 'tsc.cmd' : 'tsc'), ['-p', 'tsconfig.json'], app);
} catch {
  typesOk = false;
}
check('published type declarations compile (skipLibCheck: false)', typesOk);

const TOKEN = randomBytes(32).toString('base64url');
const pgEnv = {
  PGHOST: process.env.SO_TEST_PG_HOST,
  PGPORT: process.env.SO_TEST_PG_PORT,
  PGUSER: process.env.SO_TEST_PG_USER,
  PGPASSWORD: process.env.SO_TEST_PG_PASSWORD,
  PGDATABASE: process.env.SO_TEST_PG_NAME,
};

function startApp(nodeEnv) {
  const child = spawn(process.execPath, ['app.js'], { cwd: app, env: { ...process.env, ...pgEnv, NODE_ENV: nodeEnv, SQLORBIT_TOKEN: TOKEN }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  child.stdout.on('data', (d) => (out += d));
  child.stderr.on('data', (d) => (out += d));
  const ready = new Promise((resolveReady, rejectReady) => {
    const timer = setTimeout(() => rejectReady(new Error(`app did not start:\n${out}`)), 20_000);
    child.stdout.on('data', () => {
      const m = /LISTENING (\d+) enabled=(\w+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolveReady({ port: Number(m[1]), enabled: m[2] === 'true' });
      }
    });
    child.on('exit', (code) => rejectReady(new Error(`app exited early (${code}):\n${out}`)));
  });
  const exited = new Promise((r) => child.on('exit', (code) => r(code)));
  return { child, ready, exited, output: () => out };
}

async function gracefulExit(proc) {
  proc.child.stdin.write('shutdown\n');
  const code = await Promise.race([proc.exited, new Promise((r) => setTimeout(() => r('timeout'), 10_000))]);
  if (code === 'timeout') proc.child.kill();
  return code;
}

const dev = startApp('development');
const { port, enabled } = await dev.ready;
const base = `http://127.0.0.1:${port}`;
check('SQLOrbit enabled in development', enabled === true);
const items = await Promise.all(Array.from({ length: 12 }, (_, i) => fetch(`${base}/items/${(i % 6) + 1}`).then((r) => r.json())));
check('application responses unchanged', items.every((it, i) => it && it.id === (i % 6) + 1));
await fetch(`${base}/orders`);
await new Promise((r) => setTimeout(r, 50));
const anon = await fetch(`${base}/__sqlorbit/api/snapshot`);
check('dashboard API rejects unauthenticated requests', anon.status === 401, String(anon.status));
const ui = await fetch(`${base}/__sqlorbit/`, { redirect: 'manual' });
check('dashboard UI redirects to login', ui.status === 303 && ui.headers.get('location') === '/__sqlorbit/login');
const snapRes = await fetch(`${base}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${TOKEN}` } });
const snap = await snapRes.json();
const itemRoute = snap.endpoints?.find((e) => e.route === '/items/:id');
check('queries captured and attributed to routes', itemRoute?.requests === 12 && itemRoute?.queries === 12, JSON.stringify(itemRoute && { requests: itemRoute.requests, queries: itemRoute.queries }));
check('N+1 detected for GET /orders', snap.warnings?.some((w) => w.kind === 'possible-n-plus-one' && w.endpoint === 'GET /orders'));
check('parameter values not in the API', !JSON.stringify(snap).includes('hunter2'));
const assetRes = await fetch(`${base}/__sqlorbit/assets/app.js`, { headers: { authorization: `Bearer ${TOKEN}` } });
check('dashboard script served from the installed @sqlorbit/dashboard', assetRes.status === 200);
const devExit = await gracefulExit(dev);
check('graceful shutdown: process exits on its own (no open handles)', devExit === 0, `exit ${devExit}; output: ${dev.output().trim().split('\n').slice(-2).join(' | ')}`);

const prod = startApp('production');
const prodInfo = await prod.ready;
check('production default: SQLOrbit disabled', prodInfo.enabled === false);
const prodDash = await fetch(`http://127.0.0.1:${prodInfo.port}/__sqlorbit/api/snapshot`);
check('production default: no dashboard (the application answers)', prodDash.status === 404 && (await prodDash.text()) === 'not found');
const prodExit = await gracefulExit(prod);
check('production: graceful shutdown', prodExit === 0, `exit ${prodExit}`);

const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `\n[standalone] ${failed.length} check(s) FAILED` : '\n[standalone] all checks passed');
process.exit(failed.length ? 1 : 0);
