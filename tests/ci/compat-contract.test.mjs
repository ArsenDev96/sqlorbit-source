/**
 * Guards the compatibility contract (release gate G7): every declared peer range and Node.js floor must be
 * exercised by a test. Lowering a floor, adding a range, admitting pre-releases through a caret or
 * floating a CI Node.js version fails this test until the new floor is tested (tests/compat, CI).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => readFileSync(join(repo, ...p), 'utf8').replace(/\r\n/g, '\n');
const root = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));
const ci = read('.github', 'workflows', 'ci.yml');
const compat = read('tests', 'compat', 'driver-versions.mjs');
const manifests = readdirSync(join(repo, 'packages'), { withFileTypes: true })
  .filter((d) => d.isDirectory())
  .map((d) => JSON.parse(read('packages', d.name, 'package.json')));

/** Compat suite name -> the peer dependencies whose version it sets. */
const SUITE_LIBRARIES = {
  pg: ['pg'],
  mysql2: ['mysql2'],
  knex: ['knex'],
  sequelize: ['sequelize'],
  'mikro-orm': ['@mikro-orm/core'],
  prisma: ['@prisma/client'],
  drizzle: ['drizzle-orm'],
  kysely: ['kysely'],
  nestjs: ['@nestjs/common', '@nestjs/core', '@nestjs/platform-express'],
};

/** Every version some test installs, per package: compat defaults and their companions, TypeORM compat, the workspace. */
function testedVersions() {
  const tested = new Map();
  const add = (name, version) => tested.set(name, new Set([...(tested.get(name) ?? []), version]));
  const defaults = JSON.parse(compat.match(/const DEFAULT_SPECS = (\[[^\]]*\]);/)[1].replaceAll("'", '"'));
  for (const spec of defaults) {
    const at = spec.lastIndexOf('@');
    for (const name of SUITE_LIBRARIES[spec.slice(0, at)] ?? []) add(name, spec.slice(at + 1));
  }
  for (const [, list] of compat.matchAll(/^ {4}with: \[([^\]]*)\]/gm)) {
    for (const [, spec] of list.matchAll(/'([^']+)'/g)) {
      const at = spec.lastIndexOf('@');
      add(spec.slice(0, at), spec.slice(at + 1));
    }
  }
  for (const v of root.scripts['test:compat'].match(/typeorm-versions\.mjs ((?:[\d.]+ ?)+)/)[1].trim().split(' ')) add('typeorm', v);
  for (const [path, entry] of Object.entries(lock.packages)) {
    if (path.startsWith('node_modules/') && !path.slice('node_modules/'.length).includes('node_modules/')) add(path.slice('node_modules/'.length), entry.version);
  }
  return tested;
}

const STABLE = /^\d+\.\d+\.\d+$/;
const PRERELEASE = /^\d+\.\d+\.\d+-[0-9A-Za-z.-]+$/;

describe('compatibility contract (G7)', () => {
  const tested = testedVersions();

  it('declares each peer range as caret ranges on a stable floor, or exact versions, joined by ||', () => {
    for (const m of manifests) {
      for (const [dep, range] of Object.entries(m.peerDependencies ?? {})) {
        for (const alternative of range.split('||').map((a) => a.trim())) {
          // "^1.0.0-rc.5" would admit every later pre-release of 1.0.0, including unrelated builds such as
          // "1.0.0-rc.2-<hash>", which sort after "rc.5"; a pre-release must be pinned exactly.
          const ok = (alternative.startsWith('^') && STABLE.test(alternative.slice(1))) || STABLE.test(alternative) || PRERELEASE.test(alternative);
          assert.ok(ok, `${m.name}: peer ${dep} "${alternative}" must be ^<stable>, <stable> or an exact pre-release`);
        }
      }
    }
  });

  it('tests the floor of every peer range', () => {
    for (const m of manifests) {
      for (const [dep, range] of Object.entries(m.peerDependencies ?? {})) {
        for (const alternative of range.split('||').map((a) => a.trim())) {
          const floor = alternative.replace(/^\^/, '');
          assert.ok(tested.get(dep)?.has(floor), `${m.name}: the floor ${dep}@${floor} of "${range}" is not installed by any test (tests/compat or the workspace)`);
        }
      }
    }
  });

  it('runs the compatibility jobs on pinned Node.js versions, including the floors of engines', () => {
    const engines = new Set(manifests.map((m) => m.engines?.node));
    assert.deepEqual([...engines], ['^22.0.0 || ^24.0.0'], 'every package declares the same engines.node');
    const block = ci.slice(ci.indexOf('\n  compat:'), ci.indexOf('\n  windows:'));
    const nodes = [...block.matchAll(/^ +node: '([^']+)'$/gm)].map((m) => m[1]);
    assert.ok(nodes.length >= 4);
    for (const v of nodes) assert.match(v, STABLE, `compat Node.js version ${v} must be pinned`);
    for (const floor of ['22.0.0', '24.0.0']) assert.ok(nodes.includes(floor), `no compat job runs on Node.js ${floor}, the floor of engines`);
  });
});
