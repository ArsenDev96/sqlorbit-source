/**
 * Guards CI coverage: a workspace package, installation test or compatibility suite added later
 * fails this test until it is built, kept private (until the release commit) and run by .github/workflows/ci.yml.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseState } from '../support/release-state.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => readFileSync(join(repo, ...p), 'utf8').replace(/\r\n/g, '\n');
const root = JSON.parse(read('package.json'));
const ci = read('.github', 'workflows', 'ci.yml');
const packages = readdirSync(join(repo, 'packages'), { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
// A `run: npm run x` step, or a `npm run x` line of a multi-line `run: |` step.
const ciRuns = (script) => new RegExp(`^ +(- )?(run: )?npm (run )?${script.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm').test(ci);

describe('CI coverage', () => {
  it('has the 13 workspace packages, each private until the release commit, a workspace and built', () => {
    assert.equal(packages.length, 13);
    const state = releaseState(repo);
    assert.deepEqual(state.problems, []);
    const build = root.scripts.build;
    for (const p of packages) {
      const manifest = JSON.parse(read('packages', p, 'package.json'));
      assert.equal(manifest.private === true, state.phase === 'preparation', `${p} must stay private until the release commit`);
      assert.ok(root.workspaces.includes(`packages/${p}`), `${p} is not a workspace`);
      assert.ok(p === 'dashboard' ? build.includes('-w @sqlorbit/dashboard') : build.split(' ').includes(`packages/${p}`), `${p} is not built`);
    }
  });

  it('runs typecheck, unit, integration, e2e, the NestJS install and the dependency gate', () => {
    for (const s of ['typecheck', 'test', 'test:integration', 'test:e2e', 'test:install', 'audit:gate', 'test:compat', 'test:encoding']) assert.ok(ciRuns(s), `CI does not run ${s}`);
    assert.match(root.scripts['test:integration'], /\.test-build\/tests\/integration\/\*\*\/\*\.test\.js/);
  });

  it('runs the whole integration suite on MySQL 8.0 and 8.4 through the integration-mysql profile', () => {
    assert.ok(ciRuns('test:integration:mysql'), 'CI does not run test:integration:mysql');
    assert.match(root.scripts['test:integration:mysql'], /^node tests\/support\/run-with-databases\.mjs --mysql node tests\/support\/db-coverage\.mjs integration-mysql "\.test-build\/tests\/integration\/\*\*\/\*\.test\.js"$/);
    const job = ci.slice(ci.indexOf('\n  mysql:\n'), ci.indexOf('\n  windows:\n'));
    assert.ok(job.startsWith('\n  mysql:\n'), 'no mysql job');
    const images = [...job.matchAll(/^ +- mysql: '(8\.\d)'\n +image: (mysql@sha256:[0-9a-f]{64})$/gm)].map((m) => [m[1], m[2]]);
    assert.deepEqual(images.map(([v]) => v), ['8.0', '8.4'], 'one job per MySQL version, each image pinned by digest');
    assert.match(job, /\n +run: npm run test:integration:mysql\n +env:\n +SO_TEST_DB_IMAGE: \$\{\{ matrix\.image \}\}\n/);
    // The one condition every job has: no paid minutes in a private repository (release-workflow.test.mjs).
    const rest = job.replace("    if: ${{ !github.event.repository.private || github.event_name == 'workflow_dispatch' }}\n", '');
    assert.doesNotMatch(rest, /continue-on-error|if:/);
  });

  it('runs the live encoding and sql_mode tests on all four servers: neither is reached by the integration run alone', () => {
    const matrix = read('tests', 'support', 'run-encoding-matrix.mjs');
    for (const test of ['encoding-live.test.js', 'sql-mode-live.test.js']) assert.ok(matrix.includes(`.test-build/tests/integration/${test}`), `the matrix does not run ${test}`);
    for (const image of ['mariadb:10.11', 'mariadb:11.4', 'mysql:8.0', 'mysql:8.4']) assert.ok(matrix.includes(image), `the matrix does not run on ${image}`);
    assert.ok(read('tests', 'integration', 'sql-mode-live.test.ts').includes('MARIADB_FLAGS'), 'the sql_mode test no longer checks the flags it was read for');
  });

  it('keeps the dependency gate blocking: unconditional step, no continue-on-error, no plain npm audit step', () => {
    assert.equal(root.scripts['audit:gate'], 'node tests/security/audit-gate.mjs');
    assert.match(ci, /^ +- name: Dependency security gate\n +run: npm run audit:gate\n/m);
    assert.doesNotMatch(ci, /continue-on-error/);
    assert.doesNotMatch(ci, /^\s*(- )?(run: )?npm audit\b/m);
  });

  it('runs every packed-tarball installation test', () => {
    const scripts = readdirSync(join(repo, 'tests', 'install')).filter((f) => f.endsWith('.mjs'));
    assert.ok(scripts.length >= 8);
    for (const file of scripts) {
      const name = Object.keys(root.scripts).find((k) => root.scripts[k].includes(`tests/install/${file}`));
      assert.ok(name, `no npm script runs tests/install/${file}`);
      assert.ok(ciRuns(name), `CI does not run ${name}`);
    }
  });

  it('runs every compatibility suite with a default version', () => {
    const source = read('tests', 'compat', 'driver-versions.mjs');
    const block = source.slice(source.indexOf('const SUITES = {'), source.indexOf('\n};', source.indexOf('const SUITES = {')));
    const suites = [...block.matchAll(/^ {2}'?([a-z0-9-]+)'?: \{/gm)].map((m) => m[1]);
    const defaults = JSON.parse(source.match(/const DEFAULT_SPECS = (\[[^\]]*\]);/)[1].replaceAll("'", '"'));
    const inCi = [...ci.matchAll(/^ +suites: (.+)$/gm)].flatMap((m) => m[1].trim().split(/\s+/));
    assert.ok(suites.length >= 8);
    for (const s of suites) {
      assert.ok(defaults.some((d) => d.startsWith(`${s}@`)), `compat suite ${s} has no default version`);
      assert.ok(inCi.includes(s), `CI does not run compat suite ${s}`);
    }
    assert.equal(inCi.length, new Set(inCi).size, 'a compat suite runs in two CI groups');
  });
});
