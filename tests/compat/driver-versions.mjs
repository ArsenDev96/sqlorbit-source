#!/usr/bin/env node
/**
 * Runs the real-database pg, mysql2, Knex, Sequelize, MikroORM, Prisma, Drizzle and Kysely adapter tests, and the
 * NestJS module's tests (every test file of packages/nestjs/test), against other library versions in isolated directories
 * (tests/compat/.work/<driver>-<version>), using the built @sqlorbit packages. The default versions are the
 * floors of the declared peer ranges (tests/ci/compat-contract.test.mjs keeps them in step with the manifests).
 *
 *   npm run build && npm run build:tests
 *   node tests/support/run-with-databases.mjs node tests/compat/driver-versions.mjs pg@8.11.0 kysely@0.29.0
 *
 * A bare suite name (e.g. `kysely`) runs that suite's default versions below; CI uses this.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCoveredTests } from '../support/db-coverage.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_SPECS = ['pg@8.11.0', 'mysql2@3.25.0', 'knex@3.0.1', 'sequelize@6.37.8', 'mikro-orm@6.6.14', 'mikro-orm@7.0.14', 'prisma@6.16.0', 'prisma@7.0.0', 'drizzle@0.45.2', 'drizzle@1.0.0-rc.5', 'kysely@0.28.17', 'kysely@0.29.0', 'kysely@0.29.7', 'nestjs@10.4.17', 'nestjs@11.0.0'];
const args = process.argv.slice(2);
const specs = args.length ? args.flatMap((a) => (a.includes('@') ? [a] : DEFAULT_SPECS.filter((s) => s.startsWith(`${a}@`)))) : DEFAULT_SPECS;
for (const a of args) if (!a.includes('@') && !DEFAULT_SPECS.some((s) => s.startsWith(`${a}@`))) throw new Error(`unknown suite ${a}`);
const win = process.platform === 'win32';
const npm = win ? 'npm.cmd' : 'npm';
const SUITES = {
  pg: { adapters: ['pg'], test: 'pg.test.js' },
  mysql2: { adapters: ['mysql2'], test: 'mysql2.test.js' },
  // The Knex suite also runs the hand-off to the pg and mysql2 adapters, with the repository's driver versions.
  knex: { adapters: ['knex', 'pg', 'mysql2'], test: 'knex.test.js', with: ['pg@8.23.1', 'mysql2@3.27.0'] },
  sequelize: { adapters: ['sequelize', 'pg', 'mysql2'], test: 'sequelize.test.js', with: ['pg@8.23.1', 'mysql2@3.27.0'] },
  // mikro-orm@<version> installs @mikro-orm/core, /postgresql and /mariadb at that version.
  'mikro-orm': {
    adapters: ['mikro-orm', 'pg', 'mysql2'],
    test: 'mikro-orm.test.js',
    with: ['pg@8.23.1', 'mysql2@3.27.0'],
    packages: (v) => ['core', 'postgresql', 'mariadb'].map((p) => `@mikro-orm/${p}@${v}`),
  },
  // prisma@<version> installs the CLI, @prisma/client and the pg and mariadb driver adapters at that version;
  // the test clients are then generated with that CLI into the work directory.
  prisma: {
    adapters: ['prisma', 'pg'],
    test: 'prisma.test.js',
    with: ['pg@8.23.1'],
    packages: (v) => ['prisma', '@prisma/client', '@prisma/adapter-pg', '@prisma/adapter-mariadb'].map((p) => `${p}@${v}`),
    prepare: (dir) => {
      execFileSync(process.execPath, [join(repo, 'tests', 'support', 'prisma-generate.mjs'), join(dir, 'generated'), dir], { stdio: 'inherit' });
      return { SO_PRISMA_GENERATED: join(dir, 'generated') };
    },
  },
  // drizzle@<version> installs drizzle-orm at that version, with the repository's pg and mysql2 and the
  // current better-sqlite3 major (the workspace tests use 12.x).
  drizzle: {
    adapters: ['drizzle', 'pg', 'mysql2'],
    test: 'drizzle.test.js',
    with: ['pg@8.23.1', 'mysql2@3.27.0', 'better-sqlite3@13.0.3'],
    packages: (v) => [`drizzle-orm@${v}`],
  },
  kysely: {
    adapters: ['kysely', 'pg', 'mysql2'],
    test: 'kysely.test.js',
    with: ['pg@8.23.1', 'pg-cursor@2.22.1', 'mysql2@3.27.0', 'better-sqlite3@13.0.3'],
  },
  // nestjs@<version> installs @nestjs/common, /core and /platform-express at that version with the floors of
  // the other peers (reflect-metadata, rxjs), runs all of the module's test files (HTTP, no database; their
  // helpers are copied with them) and type-checks a consumer against those versions' declarations.
  nestjs: {
    adapters: ['nestjs', 'http', 'dashboard'],
    tests: 'all',
    from: ['packages', 'nestjs', 'test'],
    with: ['reflect-metadata@0.1.13', 'rxjs@7.1.0', '@types/express@5.0.0', '@types/node@22'],
    packages: (v) => ['common', 'core', 'platform-express'].map((p) => `@nestjs/${p}@${v}`),
    typecheck: join(repo, 'tests', 'compat', 'nestjs-consumer.ts'),
  },
};
let failed = 0;

for (const spec of specs) {
  const [driver, version] = spec.split('@');
  const suite = SUITES[driver];
  if (!suite || !version) throw new Error(`unknown spec ${spec}; use pg@, mysql2@, knex@, sequelize@, mikro-orm@, prisma@, drizzle@ or kysely@<version>`);
  // No dots in the directory name: MikroORM 6 resolves its packages from the working directory and
  // treats a name like "mikro-orm-6.6.17" as a file (extension ".17"), i.e. starts one level up.
  const dir = join(repo, 'tests', 'compat', '.work', `${driver}-${version.replaceAll('.', '_')}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'tests', 'integration'), { recursive: true });
  mkdirSync(join(dir, 'tests', 'support'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `compat-${driver}-${version}`, private: true }));
  console.log(`\n=== ${driver}@${version}`);
  // CHECKPOINT_DISABLE: no update check / usage telemetry from Prisma's install scripts and CLI.
  const env = { ...process.env, CHECKPOINT_DISABLE: '1' };
  execFileSync(npm, ['install', ...(suite.packages ? suite.packages(version) : [`${driver}@${version}`]), ...(suite.with ?? []), '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir, stdio: 'inherit', shell: win, env });
  for (const pkg of ['core', ...suite.adapters]) {
    const source = join(repo, 'packages', pkg);
    const target = join(dir, 'node_modules', '@sqlorbit', pkg);
    mkdirSync(target, { recursive: true });
    const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
    for (const entry of manifest.files.filter((e) => !e.startsWith('!'))) cpSync(join(source, entry), join(target, entry), { recursive: true });
    cpSync(join(source, 'package.json'), join(target, 'package.json'));
  }
  const from = join(repo, '.test-build', ...(suite.from ?? ['tests', 'integration']));
  // tests: 'all' copies every .js file of the folder (test files and their helpers) and runs the *.test.js ones.
  const copied = suite.tests === 'all' ? readdirSync(from).filter((f) => f.endsWith('.js')) : [suite.test];
  const tests = copied.filter((f) => f.endsWith('.test.js'));
  if (!tests.length) throw new Error(`no test files in ${from}`);
  for (const f of copied) cpSync(join(from, f), join(dir, 'tests', 'integration', f));
  cpSync(join(repo, '.test-build', 'tests', 'support', 'db.js'), join(dir, 'tests', 'support', 'db.js'));
  if (suite.typecheck) {
    // Type-checks the consumer against the installed versions' declarations (and SQLOrbit's), with lib checking on.
    cpSync(suite.typecheck, join(dir, 'consumer.ts'));
    try {
      execFileSync(process.execPath, [join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '--noEmit', '--strict', '--skipLibCheck', 'false',
        '--target', 'ES2022', '--module', 'nodenext', '--moduleResolution', 'nodenext', '--experimentalDecorators', '--emitDecoratorMetadata',
        '--types', 'node', 'consumer.ts'], { cwd: dir, stdio: 'inherit' });
      console.log(`typecheck: consumer.ts against ${driver}@${version} passed`);
    } catch {
      console.log(`typecheck: consumer.ts against ${driver}@${version} FAILED`);
      failed++;
    }
  }
  try {
    // CI-1: the run fails unless its tests executed: a suite skipped for want of a database does not pass (tests/support/db-coverage.mjs).
    // SO_COMPAT_COPIED_PACKAGES: the @sqlorbit packages are copied into node_modules here, not linked as in the workspace (a test whose
    // condition needs the link skips with a reason the compat profile registers).
    if (runCoveredTests({ profileName: 'compat', files: tests.map((t) => join('tests', 'integration', t)), cwd: dir, env: { ...env, SO_COMPAT_COPIED_PACKAGES: '1', ...suite.prepare?.(dir) } }) !== 0) failed++;
  } catch {
    failed++;
  }
}
process.exit(failed ? 1 : 0);
