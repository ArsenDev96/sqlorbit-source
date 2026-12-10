#!/usr/bin/env node
/**
 * Clean installation test.
 *
 * 1. `npm pack`s the nine SQLOrbit packages listed below (nothing is published).
 * 2. Writes a small, independent "existing" NestJS 11 + TypeORM app into
 *    tests/install/.work/app (it does not use the monorepo's node_modules).
 * 3. Installs the tarballs plus the app's own dependencies from the registry,
 *    compiles it with tsc, starts it against MariaDB and checks that queries
 *    are captured and the dashboard is protected.
 *
 * Run: npm run test:install   (starts a disposable MariaDB container)
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
const work = join(here, '.work');
const tarballs = join(work, 'tarballs');
const app = join(work, 'app');
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
// npm.cmd can only be spawned through a shell on Windows; quote arguments so paths with spaces survive.
const win = process.platform === 'win32';
const q = (args) => (win ? args.map((a) => (/[\s&()]/.test(a) ? `"${a}"` : a)) : args);
const run = (cmd, args, cwd) => execFileSync(win && cmd.includes(' ') ? `"${cmd}"` : cmd, q(args), { cwd, stdio: 'inherit', shell: win });
const capture = (cmd, args, cwd) => execFileSync(win && cmd.includes(' ') ? `"${cmd}"` : cmd, q(args), { cwd, encoding: 'utf8', shell: win });

if (!process.env.SO_TEST_DB_HOST) {
  // Re-run this script under the disposable database helper.
  run(process.execPath, [join(repo, 'tests', 'support', 'run-with-mariadb.mjs'), process.execPath, fileURLToPath(import.meta.url)], repo);
  process.exit(0);
}

rmSync(work, { recursive: true, force: true });
mkdirSync(tarballs, { recursive: true });
mkdirSync(join(app, 'src'), { recursive: true });

console.log('\n[install] packing packages');
const packed = {};
// All publishable packages are packed and checked; the NestJS app installs the ones it uses.
for (const pkg of ['core', 'dashboard', 'typeorm', 'http', 'pg', 'mysql2', 'knex', 'sequelize', 'nestjs']) {
  const out = JSON.parse(capture(npm, ['pack', '--json', '--pack-destination', tarballs], join(repo, 'packages', pkg)));
  const info = out[0];
  packed[info.name] = join(tarballs, info.filename);
  const files = info.files.map((f) => f.path);
  const leaked = files.filter((f) => /(^|\/)(src|test)\//.test(f) && !f.startsWith('dist/') && pkg !== 'dashboard');
  if (leaked.length) throw new Error(`${info.name} tarball contains sources/tests: ${leaked.join(', ')}`);
  if (!files.includes('LICENSE')) throw new Error(`${info.name} tarball has no LICENSE`);
  if (readFileSync(join(repo, 'packages', pkg, 'LICENSE'), 'utf8') !== readFileSync(join(repo, 'LICENSE'), 'utf8')) {
    throw new Error(`packages/${pkg}/LICENSE differs from the repository LICENSE`);
  }
  // No source maps are published (release gate G8): no map files, and no JavaScript file points at one.
  const maps = files.filter((f) => f.endsWith('.map'));
  if (maps.length) throw new Error(`${info.name} tarball contains source maps: ${maps.join(', ')}`);
  for (const js of files.filter((f) => f.endsWith('.js'))) {
    if (/sourceMappingURL=/.test(readFileSync(join(repo, 'packages', pkg, js), 'utf8'))) throw new Error(`${info.name}: ${js} references a source map`);
  }
  console.log(`  ${info.name}: ${files.length} files, ${(info.size / 1024).toFixed(1)} kB packed`);
}

const fileSpec = (name) => `file:${packed[name].replace(/\\/g, '/')}`;
writeFileSync(
  join(app, 'package.json'),
  JSON.stringify(
    {
      name: 'existing-nest-app',
      private: true,
      type: 'commonjs',
      scripts: { build: 'tsc -p tsconfig.json' },
      dependencies: {
        '@nestjs/common': '^11.1.0',
        '@nestjs/core': '^11.1.0',
        '@nestjs/platform-express': '^11.1.0',
        'reflect-metadata': '^0.2.2',
        rxjs: '^7.8.2',
        typeorm: '1.1.2',
        mysql2: '^3.24.6',
        '@sqlorbit/core': fileSpec('@sqlorbit/core'),
        '@sqlorbit/dashboard': fileSpec('@sqlorbit/dashboard'),
        '@sqlorbit/typeorm': fileSpec('@sqlorbit/typeorm'),
        '@sqlorbit/nestjs': fileSpec('@sqlorbit/nestjs'),
      },
      // Make the packages' internal dependencies resolve to the local tarballs.
      overrides: {
        '@sqlorbit/core': fileSpec('@sqlorbit/core'),
        '@sqlorbit/dashboard': fileSpec('@sqlorbit/dashboard'),
        '@sqlorbit/http': fileSpec('@sqlorbit/http'),
      },
      devDependencies: { typescript: '~6.0.3', '@types/node': '^22.19.0' },
    },
    null,
    2,
  ),
);
writeFileSync(
  join(app, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      target: 'ES2022', module: 'nodenext', moduleResolution: 'nodenext', types: ['node'], strict: true,
      experimentalDecorators: true, emitDecoratorMetadata: true, strictPropertyInitialization: false, skipLibCheck: false,
      outDir: 'dist', rootDir: 'src',
    },
    include: ['src'],
  }),
);
// An "existing" application: one entity, one controller, its own DataSource provider.
writeFileSync(
  join(app, 'src', 'main.ts'),
  `import 'reflect-metadata';
import { Controller, Get, Inject, Injectable, Module, type OnModuleDestroy, type OnModuleInit } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import { Column, DataSource, Entity, PrimaryGeneratedColumn } from 'typeorm';
// --- SQLOrbit: the only additions to the existing app ---
import { createSQLOrbit, type SQLOrbit } from '@sqlorbit/core';
import { SQLORBIT, SQLOrbitModule } from '@sqlorbit/nestjs';
import { instrumentDataSource } from '@sqlorbit/typeorm';
const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 });
// ----------------------------------------------------------

@Entity('cat')
class Cat {
  @PrimaryGeneratedColumn() id: number;
  @Column({ type: 'varchar', length: 50 }) name: string;
}

const DB = 'DB';
@Injectable()
class Lifecycle implements OnModuleInit, OnModuleDestroy {
  constructor(@Inject(DB) private readonly ds: DataSource, @Inject(SQLORBIT) private readonly lens: SQLOrbit) {}
  onModuleInit() { instrumentDataSource(this.ds, this.lens); } // runtime attach to an already-initialized DataSource
  async onModuleDestroy() { await this.ds.destroy(); }
}

@Controller('cats')
class CatsController {
  constructor(@Inject(DB) private readonly ds: DataSource) {}
  @Get() list() { return this.ds.getRepository(Cat).find(); }
}

@Module({
  imports: [SQLOrbitModule.forRoot({ sqlOrbit, auth: { token: process.env.SQLORBIT_TOKEN } })],
  controllers: [CatsController],
  providers: [
    {
      provide: DB,
      useFactory: async () => {
        const e = process.env;
        const ds = new DataSource({ type: 'mariadb', host: e.SO_TEST_DB_HOST, port: Number(e.SO_TEST_DB_PORT), username: e.SO_TEST_DB_USER,
          password: e.SO_TEST_DB_PASSWORD, database: e.SO_TEST_DB_NAME, entities: [Cat], synchronize: true, dropSchema: true });
        await ds.initialize();
        await ds.getRepository(Cat).save([{ name: 'Tom' }, { name: 'Felix' }]);
        return ds;
      },
    },
    Lifecycle,
  ],
})
class AppModule {}

async function bootstrap() {
  const app = await NestFactory.create(AppModule);
  app.enableShutdownHooks();
  await app.listen(Number(process.env.PORT), '127.0.0.1');
  console.log('READY');
}
bootstrap();
`,
);

console.log('\n[install] npm install in a fresh directory (registry + local tarballs)');
run(npm, ['install', '--no-audit', '--no-fund', '--loglevel=error'], app);
console.log(capture(npm, ['ls', '@sqlorbit/core', '@sqlorbit/nestjs', '@sqlorbit/typeorm', '@nestjs/core', 'typeorm'], app));
console.log('[install] compiling the app with tsc (skipLibCheck: false, so SQLOrbit typings are checked too)');
run(npm, ['run', 'build', '--silent'], app);

const token = randomBytes(32).toString('base64url');
const port = 30000 + Math.floor(Math.random() * 20000);
console.log(`[install] starting the app on port ${port} (NODE_ENV=development)`);
const child = spawn(process.execPath, [join(app, 'dist', 'main.js')], {
  cwd: app,
  env: { ...process.env, NODE_ENV: 'development', PORT: String(port), SQLORBIT_TOKEN: token },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', (d) => (output += d));
child.stderr.on('data', (d) => (output += d));

const failures = [];
const check = (ok, label) => {
  console.log(`  ${ok ? '✔' : '✖'} ${label}`);
  if (!ok) failures.push(label);
};
try {
  const deadline = Date.now() + 60_000;
  while (!output.includes('READY')) {
    if (child.exitCode !== null || Date.now() > deadline) throw new Error(`app did not start:\n${output}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  const base = `http://127.0.0.1:${port}`;
  const cats = await (await fetch(`${base}/cats`)).json();
  check(Array.isArray(cats) && cats.length === 2, 'existing route still works (GET /cats)');
  await new Promise((r) => setTimeout(r, 50));
  check((await fetch(`${base}/__sqlorbit/api/snapshot`)).status === 401, 'dashboard API rejects unauthenticated requests');
  check((await fetch(`${base}/__sqlorbit/`, { redirect: 'manual' })).status === 303, 'dashboard UI redirects to login');
  const snap = await (await fetch(`${base}/__sqlorbit/api/snapshot`, { headers: { authorization: `Bearer ${token}` } })).json();
  check(snap.endpoints?.some((e) => e.endpoint === 'GET /cats' && e.queries === 1), 'query of GET /cats captured and attributed to the route');
  const html = await (await fetch(`${base}/__sqlorbit/`, { headers: { authorization: `Bearer ${token}` } })).text();
  check(html.includes('assets/app.js'), 'dashboard HTML served from the installed @sqlorbit/dashboard package');
  const js = await fetch(`${base}/__sqlorbit/assets/app.js`, { headers: { authorization: `Bearer ${token}` } });
  check(js.status === 200 && (await js.text()).length > 1000, 'dashboard script served');
  check(!/deprecat/i.test(output), 'no deprecation warnings at startup');
} finally {
  child.kill();
}
console.log(failures.length ? `\n[install] FAILED: ${failures.length} check(s)` : '\n[install] all checks passed');
if (failures.length) {
  console.log(output);
  process.exit(1);
}
void readdirSync;
