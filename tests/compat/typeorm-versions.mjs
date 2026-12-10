#!/usr/bin/env node
/**
 * Runs the real-database TypeORM hook tests against other TypeORM versions in
 * isolated directories (tests/compat/.work/typeorm-<version>), using the built
 * @sqlorbit/core and @sqlorbit/typeorm.
 *
 *   npm run build && npm run build:tests
 *   node tests/support/run-with-mariadb.mjs node tests/compat/typeorm-versions.mjs 0.3.31 1.1.2
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCoveredTests } from '../support/db-coverage.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const versions = process.argv.slice(2).length ? process.argv.slice(2) : ['0.3.31'];
const win = process.platform === 'win32';
const npm = win ? 'npm.cmd' : 'npm';
let failed = 0;

for (const version of versions) {
  const dir = join(repo, 'tests', 'compat', '.work', `typeorm-${version}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(join(dir, 'tests', 'integration'), { recursive: true });
  mkdirSync(join(dir, 'tests', 'support'), { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: `compat-typeorm-${version}`, private: true }));
  console.log(`\n=== typeorm@${version}`);
  execFileSync(npm, ['install', `typeorm@${version}`, 'mysql2@3', 'reflect-metadata', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: dir, stdio: 'inherit', shell: win });
  for (const pkg of ['core', 'typeorm']) {
    const target = join(dir, 'node_modules', '@sqlorbit', pkg);
    mkdirSync(target, { recursive: true });
    cpSync(join(repo, 'packages', pkg, 'dist'), join(target, 'dist'), { recursive: true });
    cpSync(join(repo, 'packages', pkg, 'package.json'), join(target, 'package.json'));
  }
  cpSync(join(repo, '.test-build', 'tests', 'integration', 'typeorm-hooks.test.js'), join(dir, 'tests', 'integration', 'typeorm-hooks.test.js'));
  cpSync(join(repo, '.test-build', 'tests', 'support', 'db.js'), join(dir, 'tests', 'support', 'db.js'));
  try {
    // CI-1: the run fails unless its tests executed (tests/support/db-coverage.mjs).
    if (runCoveredTests({ profileName: 'compat-mariadb', files: [join('tests', 'integration', 'typeorm-hooks.test.js')], cwd: dir, args: [] }) !== 0) failed++;
  } catch {
    failed++;
  }
}
process.exit(failed ? 1 : 0);
