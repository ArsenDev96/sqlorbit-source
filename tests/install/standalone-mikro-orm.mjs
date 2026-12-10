#!/usr/bin/env node
/**
 * Standalone installation test for MikroORM: a plain Node.js application (no
 * web framework, no NestJS) using MikroORM 7 with PostgreSQL, as an ES module.
 *
 * 1. `npm pack`s @sqlorbit/core, dashboard, http and mikro-orm (nothing is published).
 * 2. Copies examples/plain-node-mikro-orm/app.js unchanged into
 *    tests/install/.work-standalone-mikro-orm/app, outside the monorepo.
 * 3. Installs the tarballs plus @mikro-orm/core and @mikro-orm/postgresql from the
 *    registry and checks that no web framework, other ORM or other database driver
 *    was installed.
 * 4. Type-checks the published declarations against MikroORM's own types
 *    (skipLibCheck: false), as an ES module importing the CommonJS packages.
 * 5. Runs the application against PostgreSQL: responses, route attribution,
 *    N+1, repeated and slow queries, transactions, the protected dashboard, and
 *    a graceful shutdown (sqlOrbit.close(), server.close(), orm.close())
 *    after which the process exits on its own. A second run with
 *    NODE_ENV=production registers nothing.
 *
 * Run: npm run test:standalone:mikro-orm   (starts a disposable PostgreSQL container)
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const work = join(here, '.work-standalone-mikro-orm');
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

console.log('\n[standalone-mikro-orm] packing packages');
const packed = {};
for (const pkg of ['core', 'dashboard', 'http', 'mikro-orm']) {
  const info = JSON.parse(capture(npm, ['pack', '--json', '--pack-destination', tarballs], join(repo, 'packages', pkg)))[0];
  packed[info.name] = `file:${join(tarballs, info.filename).replace(/\\/g, '/')}`;
  console.log(`  ${info.name}: ${info.files.length} files, ${(info.size / 1024).toFixed(1)} kB packed`);
}

writeFileSync(
  join(app, 'package.json'),
  JSON.stringify(
    {
      name: 'plain-node-mikro-orm-app',
      private: true,
      type: 'module',
      dependencies: { '@mikro-orm/core': '7.2.5', '@mikro-orm/postgresql': '7.2.5', ...packed },
      overrides: { '@sqlorbit/core': packed['@sqlorbit/core'], '@sqlorbit/dashboard': packed['@sqlorbit/dashboard'] },
      devDependencies: { typescript: '~6.0.3', '@types/node': '^22.19.0' },
    },
    null,
    2,
  ),
);
copyFileSync(join(repo, 'examples', 'plain-node-mikro-orm', 'app.js'), join(app, 'app.js'));

// Type check of the published declarations with MikroORM's own types, as a TypeScript user would see them
// (an ES module, like the application: MikroORM 7 is ESM only, the SQLOrbit packages are CommonJS).
mkdirSync(join(app, 'types'), { recursive: true });
writeFileSync(
  join(app, 'types', 'check.ts'),
  `import { DefaultLogger, type Logger, type LoggerOptions } from '@mikro-orm/core';
import { MikroORM, type Options } from '@mikro-orm/postgresql';
import { createSQLOrbit } from '@sqlorbit/core';
import { instrumentMikroOrm, type MikroOrmInstrumentation, type MikroOrmInstrumentationStats } from '@sqlorbit/mikro-orm';

const lens = createSQLOrbit({ slowQueryThresholdMs: 100 });
// As documented: an unannotated factory, and the instrumented one passed straight to MikroORM.
const so = instrumentMikroOrm(lens, { engine: 'postgresql', loggerFactory: (o) => new DefaultLogger(o) });
const options: Options = { dbName: 'app', entities: [], loggerFactory: so.loggerFactory };
// Typed: the application's own logger type is kept.
const typed: MikroOrmInstrumentation<LoggerOptions, DefaultLogger> = instrumentMikroOrm(createSQLOrbit(), {
  engine: 'postgresql',
  loggerFactory: (o: LoggerOptions) => new DefaultLogger(o),
});
const logger: Logger = typed.loggerFactory({ writer: () => undefined });
const stats: MikroOrmInstrumentationStats = so.stats();
void [stats.recorded, stats.failed, stats.untimed, stats.skipped, logger];
export async function start(): Promise<void> {
  const orm = await MikroORM.init(options);
  await orm.close();
}
so.dispose();
typed.dispose();
lens.close();
`,
);
// esnext.temporal: postgres-interval 4.1 (a dependency of @mikro-orm/postgresql 7) declares Temporal types,
// which any MikroORM 7 + PostgreSQL project needs with skipLibCheck: false, SQLOrbit or not.
writeFileSync(
  join(app, 'tsconfig.json'),
  JSON.stringify({ compilerOptions: { target: 'ES2022', lib: ['ES2022', 'esnext.temporal'], module: 'nodenext', moduleResolution: 'nodenext', types: ['node'], strict: true, skipLibCheck: false, noEmit: true }, include: ['types'] }),
);

console.log('\n[standalone-mikro-orm] npm install in a fresh directory (registry + local tarballs)');
run(npm, ['install', '--no-audit', '--no-fund', '--loglevel=error'], app);

console.log('\n[standalone-mikro-orm] checks');
const tree = JSON.parse(capture(npm, ['ls', '--all', '--json', '--omit=dev'], app));
const names = new Set();
const walk = (deps) => {
  for (const [name, node] of Object.entries(deps ?? {})) {
    if (node.missing || !node.version) continue; // optional peers listed but not installed (pg-native, MikroORM's optional tools)
    names.add(name);
    walk(node.dependencies);
  }
};
walk(tree.dependencies);
// MikroORM 7 itself brings @mikro-orm/sql, kysely and pg; nothing else of a database kind is expected.
const forbidden = [...names].filter(
  (n) =>
    /^@nestjs\//.test(n) ||
    ['@mikro-orm/mysql', '@mikro-orm/mariadb', '@mikro-orm/sqlite', '@mikro-orm/mssql', '@mikro-orm/knex'].includes(n) ||
    ['express', 'fastify', 'koa', 'typeorm', 'sequelize', 'mysql2', 'mysql', 'mariadb', 'sqlite3', 'better-sqlite3', 'tedious', 'oracledb', 'rxjs', 'knex', '@sqlorbit/nestjs', '@sqlorbit/typeorm', '@sqlorbit/pg', '@sqlorbit/mysql2', '@sqlorbit/knex', '@sqlorbit/sequelize'].includes(n),
);
check('no web framework, other ORM or other driver installed', forbidden.length === 0, forbidden.join(', ') || `${names.size} runtime packages`);
check('SQLOrbit runtime packages are core, dashboard, http and mikro-orm only', [...names].filter((n) => n.startsWith('@sqlorbit/')).sort().join(',') === '@sqlorbit/core,@sqlorbit/dashboard,@sqlorbit/http,@sqlorbit/mikro-orm');

let typesOk = true;
try {
  run(join(app, 'node_modules', '.bin', win ? 'tsc.cmd' : 'tsc'), ['-p', 'tsconfig.json'], app);
} catch {
  typesOk = false;
}
check('published declarations compile against MikroORM types from an ES module (skipLibCheck: false)', typesOk);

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
// MikroORM logs begin/commit without a duration: only the UPDATE and SELECT are recorded.
check('transaction queries attributed to GET /transfer (UPDATE, SELECT; begin/commit untimed)', route('/transfer')?.queries === 2, JSON.stringify(route('/transfer')?.queries));
check('engine label as passed to instrumentMikroOrm (the only adapter installed)', snap.fingerprints?.length > 0 && snap.fingerprints.every((f) => JSON.stringify(f.engines) === '["postgresql"]'), [...new Set(snap.fingerprints?.flatMap((f) => f.engines))].join(','));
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
console.log(failed.length ? `\n[standalone-mikro-orm] ${failed.length} check(s) FAILED` : '\n[standalone-mikro-orm] all checks passed');
process.exit(failed.length ? 1 : 0);
