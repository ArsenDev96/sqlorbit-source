#!/usr/bin/env node
/**
 * Standalone installation test for Drizzle ORM: a plain Node.js application (no
 * web framework, no NestJS) using Drizzle with node-postgres and PostgreSQL.
 *
 * 1. `npm pack`s @sqlorbit/core, dashboard, http, pg, mysql2 and drizzle (nothing
 *    is published; drizzle depends on the pg and mysql2 adapters).
 * 2. Copies examples/plain-node-drizzle/app.js unchanged into
 *    tests/install/.work-standalone-drizzle/app, outside the monorepo.
 * 3. Installs the tarballs plus drizzle-orm and pg from the registry and checks
 *    that no web framework, other ORM or other database driver was installed.
 * 4. Type-checks the published declarations on their own (skipLibCheck: false)
 *    and against Drizzle's and pg's types (skipLibCheck: true, see below).
 * 5. Runs the application against PostgreSQL: responses, route attribution,
 *    N+1, repeated and slow queries, transactions, the protected dashboard, and
 *    a graceful shutdown (sqlOrbit.close(), server.close(), pool.end())
 *    after which the process exits on its own. A second run with
 *    NODE_ENV=production registers nothing.
 *
 * Run: npm run test:standalone:drizzle   (starts a disposable PostgreSQL container)
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const work = join(here, '.work-standalone-drizzle');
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

console.log('\n[standalone-drizzle] packing packages');
const packed = {};
for (const pkg of ['core', 'dashboard', 'http', 'pg', 'mysql2', 'drizzle']) {
  const info = JSON.parse(capture(npm, ['pack', '--json', '--pack-destination', tarballs], join(repo, 'packages', pkg)))[0];
  packed[info.name] = `file:${join(tarballs, info.filename).replace(/\\/g, '/')}`;
  console.log(`  ${info.name}: ${info.files.length} files, ${(info.size / 1024).toFixed(1)} kB packed`);
}

writeFileSync(
  join(app, 'package.json'),
  JSON.stringify(
    {
      name: 'plain-node-drizzle-app',
      private: true,
      type: 'commonjs',
      dependencies: { 'drizzle-orm': '0.45.4', pg: '8.23.1', ...packed },
      overrides: Object.fromEntries(['core', 'dashboard', 'pg', 'mysql2'].map((p) => [`@sqlorbit/${p}`, packed[`@sqlorbit/${p}`]])),
      devDependencies: { typescript: '~6.0.3', '@types/node': '^22.19.0', '@types/pg': '8.23.1' },
    },
    null,
    2,
  ),
);
copyFileSync(join(repo, 'examples', 'plain-node-drizzle', 'app.js'), join(app, 'app.js'));

// Type checks of the published declarations, as a TypeScript user would see them. drizzle-orm's own
// declarations do not compile with skipLibCheck: false (errors inside drizzle-orm 0.45.4's .d.ts files),
// so SQLOrbit's declarations are checked strictly without Drizzle, and with Drizzle's types under
// skipLibCheck: true, as Drizzle applications compile.
mkdirSync(join(app, 'types', 'own'), { recursive: true });
mkdirSync(join(app, 'types', 'drizzle'), { recursive: true });
writeFileSync(
  join(app, 'types', 'own', 'check.ts'),
  `import { createSQLOrbit } from '@sqlorbit/core';
import { drizzleInstrumentationStats, instrumentDrizzle, type BetterSqlite3Stats, type DrizzleDatabaseLike, type DrizzleInstrumentationOptions } from '@sqlorbit/drizzle';

const lens = createSQLOrbit({ slowQueryThresholdMs: 100 });
const db: DrizzleDatabaseLike = { $client: {} };
const options: DrizzleInstrumentationOptions = { engine: 'mariadb', filter: (info) => info.serverPort === 3306 };
const dispose: () => void = instrumentDrizzle(db, lens, options);
const sqlite: Readonly<BetterSqlite3Stats> | undefined = drizzleInstrumentationStats(db, lens)?.sqlite;
void sqlite?.iteratorsSkipped;
dispose();
`,
);
writeFileSync(
  join(app, 'types', 'drizzle', 'check.ts'),
  `import { Pool } from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import { createSQLOrbit } from '@sqlorbit/core';
import { drizzleInstrumentationStats, instrumentDrizzle, type DrizzleDriver, type DrizzleInstrumentationStats } from '@sqlorbit/drizzle';

const lens = createSQLOrbit({ slowQueryThresholdMs: 100 });
const db = drizzle({ client: new Pool() });
const dispose: () => void = instrumentDrizzle(db, lens);
instrumentDrizzle(db, lens, { engine: 'postgres', filter: (info) => info.database === 'app' });
const stats: DrizzleInstrumentationStats | undefined = drizzleInstrumentationStats(db, lens);
const driver: DrizzleDriver | undefined = stats?.driver;
void driver;
void stats?.sqlite?.recorded;
dispose();
lens.close();
`,
);
const compilerOptions = { target: 'ES2022', module: 'nodenext', moduleResolution: 'nodenext', types: ['node'], strict: true, noEmit: true };
writeFileSync(join(app, 'tsconfig.json'), JSON.stringify({ compilerOptions: { ...compilerOptions, skipLibCheck: false }, include: ['types/own'] }));
writeFileSync(join(app, 'tsconfig.drizzle.json'), JSON.stringify({ compilerOptions: { ...compilerOptions, skipLibCheck: true }, include: ['types/drizzle'] }));

console.log('\n[standalone-drizzle] npm install in a fresh directory (registry + local tarballs)');
run(npm, ['install', '--no-audit', '--no-fund', '--loglevel=error'], app);

console.log('\n[standalone-drizzle] checks');
const tree = JSON.parse(capture(npm, ['ls', '--all', '--json', '--omit=dev'], app));
const names = new Set();
const walk = (deps) => {
  for (const [name, node] of Object.entries(deps ?? {})) {
    if (node.missing || !node.version) continue; // optional peers listed but not installed (pg-native, Drizzle's other drivers)
    names.add(name);
    walk(node.dependencies);
  }
};
walk(tree.dependencies);
const forbidden = [...names].filter(
  (n) => /^@nestjs\//.test(n) || /^@prisma\//.test(n) || ['express', 'fastify', 'koa', 'typeorm', 'sequelize', 'knex', 'prisma', 'mysql2', 'mysql', 'mariadb', 'postgres', 'sqlite3', 'better-sqlite3', '@libsql/client', 'tedious', 'oracledb', 'reflect-metadata', 'rxjs', '@sqlorbit/nestjs', '@sqlorbit/typeorm', '@sqlorbit/knex'].includes(n),
);
check('no web framework, ORM or other driver installed', forbidden.length === 0, forbidden.join(', ') || `${names.size} runtime packages`);
check('SQLOrbit runtime packages are core, dashboard, http, drizzle and the pg and mysql2 adapters only', [...names].filter((n) => n.startsWith('@sqlorbit/')).sort().join(',') === '@sqlorbit/core,@sqlorbit/dashboard,@sqlorbit/drizzle,@sqlorbit/http,@sqlorbit/mysql2,@sqlorbit/pg');

const typecheck = (project) => {
  try {
    run(join(app, 'node_modules', '.bin', win ? 'tsc.cmd' : 'tsc'), ['-p', project], app);
    return true;
  } catch {
    return false;
  }
};
check('published declarations compile on their own (skipLibCheck: false)', typecheck('tsconfig.json'));
check("published declarations accept Drizzle's node-postgres database (with Drizzle's and pg's types)", typecheck('tsconfig.drizzle.json'));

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
check('application responses unchanged', items.every((it, i) => it && it.id === (i % 6) + 1 && it.name === `item-${(i % 6) + 1}`));
const statuses = await Promise.all(['/orders', '/settings', '/slow', '/transfer'].map((p) => fetch(`${base}${p}`).then((r) => r.status)));
check('other endpoints answer 200', statuses.every((s) => s === 200), statuses.join(','));
await new Promise((r) => setTimeout(r, 50));
const anon = await fetch(`${base}/__sqlorbit/api/snapshot`);
check('dashboard API rejects unauthenticated requests', anon.status === 401, String(anon.status));
const snap = await (await fetch(`${base}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
const route = (r) => snap.endpoints?.find((e) => e.route === r);
check('queries captured and attributed to routes', route('/items/:id')?.requests === 12 && route('/items/:id')?.queries === 12, JSON.stringify(route('/items/:id') && { requests: route('/items/:id').requests, queries: route('/items/:id').queries }));
check('N+1 detected for GET /orders', snap.warnings?.some((w) => w.kind === 'possible-n-plus-one' && w.endpoint === 'GET /orders'));
check('repeated identical query detected for GET /settings', snap.warnings?.some((w) => w.kind === 'repeated-identical-query' && w.endpoint === 'GET /settings'));
check('slow query detected and counted for GET /slow', snap.warnings?.some((w) => w.kind === 'slow-query') && route('/slow')?.slowQueries === 1, JSON.stringify(route('/slow')?.slowQueries));
check('transaction statements (BEGIN, UPDATE, SELECT, COMMIT) attributed to GET /transfer', route('/transfer')?.queries === 4, JSON.stringify(route('/transfer')?.queries));
check('engine label from the Drizzle driver (node-postgres)', snap.fingerprints?.length > 0 && snap.fingerprints.every((f) => JSON.stringify(f.engines) === '["postgres"]'), [...new Set(snap.fingerprints?.flatMap((f) => f.engines))].join(','));
check('parameter values not in the API', !JSON.stringify(snap).includes('hunter2'));
const devExit = await gracefulExit(dev);
check('graceful shutdown: process exits on its own (no open handles)', devExit === 0, `exit ${devExit}; output: ${dev.output().trim().split('\n').slice(-2).join(' | ')}`);

const prod = startApp('production');
const prodInfo = await prod.ready;
check('production default: SQLOrbit disabled', prodInfo.enabled === false);
const prodDash = await fetch(`http://127.0.0.1:${prodInfo.port}/__sqlorbit/api/snapshot`);
check('production default: no dashboard (the application answers)', prodDash.status === 404 && (await prodDash.text()) === 'not found');
const prodItem = await (await fetch(`http://127.0.0.1:${prodInfo.port}/items/2`)).json();
check('production: application works', prodItem?.name === 'item-2');
const prodExit = await gracefulExit(prod);
check('production: graceful shutdown', prodExit === 0, `exit ${prodExit}`);

const failed = results.filter((r) => !r.ok);
console.log(failed.length ? `\n[standalone-drizzle] ${failed.length} check(s) FAILED` : '\n[standalone-drizzle] all checks passed');
process.exit(failed.length ? 1 : 0);
