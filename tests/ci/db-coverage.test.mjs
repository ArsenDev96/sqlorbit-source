/**
 * CI-1: the database-coverage gate. A run whose databases are missing must fail, however Node's summary reads; legitimate, registered skips
 * must not. Includes the negative control: the real integration profile, run with no database configured, fails.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { checkCoverage, expandPattern, loadPolicy } from '../support/db-coverage.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...p) => readFileSync(join(repo, ...p), 'utf8');
const policy = loadPolicy();

const profile = {
  requireEnv: ['DB'],
  files: { 'a.test.js': { minExecuted: 2 }, 'b.test.js': { minExecuted: 1, allowSkip: ['^needs v2$'] } },
};
const env = { DB: 'x' };
const files = ['dir/a.test.js', 'dir/b.test.js'];
const test = (file, name, extra = {}) => ({ outcome: 'pass', kind: 'test', file: `/x/dir/${file}`, name, nesting: 1, skip: null, todo: null, ...extra });
const full = [test('a.test.js', 'a1'), test('a.test.js', 'a2'), test('b.test.js', 'b1'), test('b.test.js', 'b2', { skip: 'needs v2' })];

describe('database-coverage gate (CI-1)', () => {
  it('passes a run that executed what it registers, with a registered skip', () => {
    const r = checkCoverage(profile, { events: full, files, env });
    assert.deepEqual(r.violations, []);
    assert.deepEqual(r.counts, { 'a.test.js': { executed: 2, allowedSkips: 0 }, 'b.test.js': { executed: 1, allowedSkips: 1 } });
  });

  it('fails a suite skipped at describe level, which Node does not count as skipped', () => {
    const events = [{ ...test('a.test.js', 'suite'), kind: 'suite', nesting: 0, skip: 'no database' }, ...full.slice(2)];
    const v = checkCoverage(profile, { events, files, env }).violations;
    assert.ok(v.some((x) => /a\.test\.js: suite "suite" was skipped \(no database\)/.test(x)), v.join('\n'));
    assert.ok(v.some((x) => /a\.test\.js: 0 tests executed, at least 2 required/.test(x)), v.join('\n'));
  });

  it('fails missing database configuration, even when every test passed', () => {
    assert.deepEqual(checkCoverage(profile, { events: full, files, env: {} }).violations, ['missing database configuration: DB is not set']);
  });

  it('fails a skip whose reason is not registered for that file, and any todo', () => {
    const v1 = checkCoverage(profile, { events: [...full.slice(0, 3), test('b.test.js', 'b2', { skip: 'no database' })], files, env }).violations;
    assert.equal(v1.length, 1);
    assert.match(v1[0], /b\.test\.js: test "b2" was skipped \(no database\)/);
    const v2 = checkCoverage(profile, { events: [...full, test('a.test.js', 'later', { todo: 'write it' })], files, env }).violations;
    assert.match(v2.join('\n'), /a\.test\.js: test "later" was marked todo/);
    const v3 = checkCoverage(profile, { events: [...full.slice(0, 3), test('a.test.js', 'x', { skip: 'needs v2' })], files, env }).violations;
    assert.match(v3.join('\n'), /a\.test\.js: test "x" was skipped \(needs v2\)/, "a reason registered for another file does not count");
  });

  it('fails an unregistered file, a registered file not run, and a run that reported nothing', () => {
    assert.match(checkCoverage(profile, { events: full, files: [...files, 'dir/new.test.js'], env }).violations.join('\n'), /new\.test\.js: not registered/);
    assert.match(checkCoverage(profile, { events: full.slice(0, 2), files: ['dir/a.test.js'], env }).violations.join('\n'), /b\.test\.js: registered but not run/);
    assert.match(checkCoverage(profile, { events: [], files, env }).violations.join('\n'), /nothing ran/);
  });

  it('a file that fails to load counts as no executed test, and is named as such, on Windows and on Linux', () => {
    // As Node reports it: one failed "test" at nesting 0 named after the file by its relative path, with the host's separator (seen with
    // NestJS 12 in the compat run). Both shapes are checked on every host: CI runs this file on Windows and on Linux.
    const any = { requireEnv: [], anyFile: { minExecuted: 1 } };
    const shapes = {
      windows: { file: ['C:', 'w', 'tests', 'integration', 'a.test.js'].join('\\'), name: 'tests\\integration\\a.test.js' },
      linux: { file: '/w/tests/integration/a.test.js', name: 'tests/integration/a.test.js' },
    };
    for (const [os, shape] of Object.entries(shapes)) {
      const loadFailure = { ...test('a.test.js', shape.name), ...shape, outcome: 'fail', nesting: 0 };
      const r = checkCoverage(any, { events: [loadFailure], files: ['tests/integration/a.test.js'], env: {} });
      assert.ok(r.violations.includes('a.test.js: the file failed before its tests ran'), `${os}: ${r.violations.join('\n')}`);
      assert.ok(r.violations.includes('a.test.js: 0 tests executed, at least 1 required'), `${os}: ${r.violations.join('\n')}`);
      assert.deepEqual(r.counts, { 'a.test.js': { executed: 0, allowedSkips: 0 } }, os);
      // Control: a passing top-level test of the same file, named as tests are, counts as executed.
      const ok = { ...test('a.test.js', 'works'), file: shape.file, nesting: 0 };
      assert.deepEqual(checkCoverage(any, { events: [ok], files: ['tests/integration/a.test.js'], env: {} }).violations, [], os);
    }
  });

  it('a real file that fails to load, run through node --test and the gate reporter on this host, fails the gate', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sqlorbit-load-failure-'));
    try {
      mkdirSync(join(dir, 'tests', 'integration'), { recursive: true });
      writeFileSync(join(dir, 'tests', 'integration', 'broken.test.js'), "throw new Error('fails on load');\n");
      writeFileSync(join(dir, 'tests', 'integration', 'fine.test.js'), "const { it } = require('node:test');\nit('works', () => {});\n");
      const files = ['tests/integration/broken.test.js', 'tests/integration/fine.test.js'];
      const out = join(dir, 'events.jsonl');
      const reporter = pathToFileURL(join(repo, 'tests', 'support', 'db-coverage-reporter.mjs')).href;
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const r = spawnSync(process.execPath, ['--test', `--test-reporter=${reporter}`, `--test-reporter-destination=${out}`, '--test-concurrency=1', ...files], { cwd: dir, env, encoding: 'utf8' });
      assert.equal(r.status, 1, r.stderr);
      const events = readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
      assert.ok(events.some((e) => e.outcome === 'fail' && e.nesting === 0 && /broken\.test\.js$/.test(e.name)), JSON.stringify(events));
      const c = checkCoverage({ requireEnv: [], anyFile: { minExecuted: 1 } }, { events, files, env: {} });
      assert.deepEqual(c.violations, ['broken.test.js: the file failed before its tests ran', 'broken.test.js: 0 tests executed, at least 1 required'], `${process.platform}: ${JSON.stringify(events)}`);
      assert.deepEqual(c.counts, { 'broken.test.js': { executed: 0, allowedSkips: 0 }, 'fine.test.js': { executed: 1, allowedSkips: 0 } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a profile without a file list applies one rule to every file run', () => {
    const any = { requireEnv: [], anyFile: { minExecuted: 1 } };
    assert.deepEqual(checkCoverage(any, { events: [test('z.test.js', 'z')], files: ['z.test.js'], env: {} }).violations, []);
    assert.match(checkCoverage(any, { events: [{ ...test('z.test.js', 's'), kind: 'suite', skip: 'no db' }], files: ['z.test.js'], env: {} }).violations.join('\n'), /skipped \(no db\)/);
  });

  it('registers every integration test file, with a minimum of at least one executed test', () => {
    const sources = readdirSync(join(repo, 'tests', 'integration')).filter((f) => f.endsWith('.test.ts')).map((f) => f.replace(/\.ts$/, '.js')).sort();
    assert.deepEqual(Object.keys(policy.integration.files).sort(), sources);
    for (const [name, p] of Object.entries(policy)) {
      if (name.startsWith('$')) continue;
      for (const rule of [...Object.values(p.files ?? {}), ...(p.anyFile ? [p.anyFile] : [])]) assert.ok(rule.minExecuted >= 1, name);
    }
  });

  it('no registered skip reason accepts a missing database', () => {
    const db = read('tests', 'support', 'db.ts');
    const reasons = [...db.matchAll(/_REASON = '([^']+)'/g)].map((m) => m[1]);
    assert.equal(reasons.length, 2);
    reasons.push("SO_TEST_DB_HOST is not set (use tests/support/run-with-databases.mjs)", 'no PostgreSQL', 'no database');
    for (const [name, p] of Object.entries(policy)) {
      if (name.startsWith('$')) continue;
      for (const rule of [...Object.values(p.files ?? {}), ...(p.anyFile ? [p.anyFile] : [])]) {
        for (const pattern of rule.allowSkip ?? []) for (const reason of reasons) assert.doesNotMatch(reason, new RegExp(pattern), `${name}: ${pattern}`);
      }
    }
  });

  it('the MySQL profile runs the same files; each profile accepts only the other family\'s skips, never its own', () => {
    const mariadb = policy.integration;
    const mysql = policy['integration-mysql'];
    assert.deepEqual(Object.keys(mysql.files).sort(), Object.keys(mariadb.files).sort());
    assert.deepEqual(mysql.requireEnv, mariadb.requireEnv);
    // The reasons the tests skip with (tests/support/db.ts FAMILY_SKIP), as the tests write them.
    const db = read('tests', 'support', 'db.ts');
    const reasons = [...db.matchAll(/^\s+(\w+): '([^']+)',$/gm)].map((m) => ({ key: m[1], reason: m[2] }));
    for (const construct of ['executable comment M!', 'CREATE OR REPLACE PROCEDURE', 'SET STATEMENT FOR', 'BEGIN NOT ATOMIC']) reasons.push({ key: 'mariadbGrammar', reason: `MariaDB only grammar: ${construct}` });
    assert.equal(reasons.length, 9, 'every FAMILY_SKIP reason read');
    const accepts = (p, reason) => Object.values(p.files).some((rule) => (rule.allowSkip ?? []).some((pattern) => new RegExp(pattern).test(reason)));
    for (const { key, reason } of reasons) {
      // A test that needs MariaDB is skipped only in the MySQL run, and the reverse; a MariaDB run that skipped one would fail the gate.
      const mariadbNeeded = key.startsWith('mariadb') || key === 'mysqlSleepNoError';
      assert.equal(accepts(mariadb, reason), !mariadbNeeded, `integration and ${reason}`);
      assert.equal(accepts(mysql, reason), mariadbNeeded, `integration-mysql and ${reason}`);
    }
    // MariaDB keeps every minimum it had before the MySQL profile existed.
    for (const [file, rule] of Object.entries(mariadb.files)) assert.ok(rule.minExecuted >= (({ 'fail-closed-live.test.js': 7, 'knex.test.js': 22, 'redaction-differential.test.js': 115, 'typeorm-hooks.test.js': 21 })[file] ?? 1), file);
  });

  it('every database runner goes through the gate', () => {
    const root = JSON.parse(read('package.json'));
    assert.match(root.scripts['test:integration'], /^node tests\/support\/run-with-databases\.mjs node tests\/support\/db-coverage\.mjs integration "\.test-build\/tests\/integration\/\*\*\/\*\.test\.js"$/);
    assert.match(root.scripts['test:integration:mysql'], /^node tests\/support\/run-with-databases\.mjs --mysql node tests\/support\/db-coverage\.mjs integration-mysql "\.test-build\/tests\/integration\/\*\*\/\*\.test\.js"$/);
    for (const f of [['tests', 'support', 'run-encoding-matrix.mjs'], ['tests', 'compat', 'driver-versions.mjs'], ['tests', 'compat', 'typeorm-versions.mjs']]) {
      const source = read(...f);
      assert.match(source, /runCoveredTests\(\{ profileName/, f.join('/'));
      assert.doesNotMatch(source, /['"]--test['"]/, `${f.join('/')} runs node --test around the gate`);
    }
  });

  it('negative control: the integration profile, run with no database configured, fails and names what is missing', { skip: existsSync(join(repo, '.test-build', 'tests', 'integration')) ? false : 'tests are not built' }, () => {
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (k.startsWith('SO_TEST_')) delete env[k];
    // Run as CI runs it, not as a test nested in this one: Node runs no files in a child that inherits the parent runner's context.
    delete env.NODE_TEST_CONTEXT;
    assert.ok(expandPattern('.test-build/tests/integration/**/*.test.js').length >= 20);
    const r = spawnSync(process.execPath, ['tests/support/db-coverage.mjs', 'integration', '.test-build/tests/integration/**/*.test.js'], { cwd: repo, env, encoding: 'utf8' });
    const out = `${r.stdout}\n${r.stderr}`;
    assert.equal(r.status, 1, out.slice(-2000));
    assert.match(out, /missing database configuration: SO_TEST_DB_HOST is not set/);
    assert.match(out, /missing database configuration: SO_TEST_PG_HOST is not set/);
    assert.match(out, /fail-closed-live\.test\.js: suite "fail closed: live PostgreSQL through @sqlorbit\/pg" was skipped/);
    // Its few offline tests still run; the live ones do not, so it falls below its minimum.
    assert.match(out, /redaction-differential\.test\.js: \d tests executed, at least 142 required/);
    // What Node alone says about such a run: it passes. That is the gap the gate closes.
    const plain = spawnSync(process.execPath, ['--test', '--test-reporter=spec', '.test-build/tests/integration/fail-closed-live.test.js', '.test-build/tests/integration/pg.test.js'], { cwd: repo, env, encoding: 'utf8' });
    assert.equal(plain.status, 0, plain.stdout.slice(-1500));
    assert.match(plain.stdout, /ℹ fail 0/);
    assert.match(plain.stdout, /﹣ @sqlorbit\/pg against PostgreSQL/);
  });
});
