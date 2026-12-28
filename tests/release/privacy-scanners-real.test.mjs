/**
 * The privacy gate's real scanners: the pinned Gitleaks and TruffleHog images, started by the real gate
 * (scannerRuntime('docker')) on synthetic snapshots built at run time. privacy-gate.test.mjs judges stand-ins in each
 * scanner's format; this file shows that the pinned images run, complete and find a planted synthetic secret, and that
 * nothing short of that counts.
 *
 * SQLORBIT_PRIVACY_SCANNERS decides what happens when the real scanners cannot run here:
 *   required        Docker and both images with their pinned IDs (SCANNER_PINS) must be present, or this file FAILS;
 *   optional/unset  each real-scanner control is reported as SKIPPED, one by one, never as passed;
 *   anything else   this file FAILS: a misspelt mode must not turn into "optional".
 * ci.yml runs `npm test` with "required" after pinning the images by digest (tests/ci/privacy-scanner-enforcement.test.mjs).
 *
 * Every planted value is random, built at run time and asserted absent from the gate report; none is a real credential.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ALLOWLIST_SCHEMA, MANDATORY_SCANNERS, exportSnapshot, selectSnapshot, serialize } from '../../scripts/release/snapshot.mjs';
import {
  EXIT_CODES, REFERENCES_SCHEMA, SCANNER_PINS, pinnedImageProblem, realScannerProblems, runPrivacyGate, scannerRuntime,
} from '../../scripts/release/privacy.mjs';
import { fakeScanners } from './helpers.mjs';

const SELF = fileURLToPath(import.meta.url);
const MODES = ['required', 'optional'];
const MODE = process.env.SQLORBIT_PRIVACY_SCANNERS ?? 'optional';
if (!MODES.includes(MODE)) throw new Error(`SQLORBIT_PRIVACY_SCANNERS must be one of ${MODES.join(', ')} (or unset), not ${JSON.stringify(MODE)}`);

/** Why the real scanners cannot run here, or null: the runtime's own check (Docker, image present, pinned ID). */
function unavailable() {
  const runtime = scannerRuntime('docker');
  const problems = ['gitleaks', 'trufflehog'].map((name) => {
    const missing = runtime[name].missing();
    return missing ? `${name}: ${missing}` : null;
  }).filter(Boolean);
  return problems.length ? problems.join('; ') : null;
}

const work = mkdtempSync(join(tmpdir(), 'sqlorbit-real-scanners-'));
after(() => rmSync(work, { recursive: true, force: true }));
const emptyConfig = join(work, 'gitconfig');
writeFileSync(emptyConfig, '');
const gitEnv = () => ({
  ...process.env, GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  GIT_AUTHOR_DATE: '2026-11-20T10:00:00+00:00', GIT_COMMITTER_DATE: '2026-11-20T10:00:00+00:00',
});
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
let n = 0;
const fresh = (name) => join(work, `${name}-${++n}`);
const alnum = (len) => {
  let s = '';
  while (s.length < len) s += randomBytes(len).toString('base64').replace(/[^A-Za-z0-9]/g, '');
  return s.slice(0, len);
};
const REFERENCES = Buffer.from(json({ schema: REFERENCES_SCHEMA, status: 'test fixture', credentialDigests: [], internalNames: [], markers: [], repositories: [] }));
const LOCAL = { host: 'fixture-host-name', account: 'fixtureaccount' };

/** A one-commit repository with `files`, its allowlist (README.md and everything under packages/) and its export. */
function fixture(files) {
  const repo = fresh('repo');
  execFileSync('git', ['init', '-q', '-b', 'main', repo], { env: gitEnv() });
  for (const [p, c] of Object.entries(files)) {
    const f = join(repo, ...p.split('/'));
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, c);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'fixture');
  const commit = git(repo, 'rev-parse', 'HEAD');
  const paths = Object.keys(files).sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
  const allowlist = Buffer.from(json({
    schema: ALLOWLIST_SCHEMA, status: 'test fixture', exact: ['README.md'], prefixes: ['packages/'], excludeRegex: [], neverPublished: [],
    required: ['README.md'], packages: ['packages/core/package.json'], substitutes: [], files: paths,
  }));
  const snapshot = fresh('snapshot');
  const { files: selected, blobs } = selectSnapshot({ repo, commit, allowlist });
  exportSnapshot({ files: selected, blobs, out: snapshot });
  return { repo, commit, allowlist, snapshot };
}
const BASE = {
  'README.md': '# Fixture\n',
  'packages/core/package.json': json({ name: '@sqlorbit/core', version: '0.1.0-alpha.1', license: 'MIT', main: 'index.js' }),
  'packages/core/index.js': 'module.exports = 1;\n',
};
const gate = (s, scanners = 'docker') => runPrivacyGate({ repo: s.repo, commit: s.commit, snapshot: s.snapshot, allowlist: s.allowlist, references: REFERENCES, scanners, local: LOCAL });
const statuses = (r) => r.report.scanners.map((x) => `${x.name}:${x.status}`);
const ALL_COMPLETED = MANDATORY_SCANNERS.map((x) => `${x}:completed`);
const WRONG = `sha256:${'0'.repeat(64)}`;

describe('privacy scanner identity (no Docker needed)', () => {
  it('a pinned image is accepted by its image ID or its registry digest, and by nothing else', () => {
    for (const [name, pin] of Object.entries(SCANNER_PINS)) {
      assert.equal(pinnedImageProblem(name, pin.imageId), null);
      assert.equal(pinnedImageProblem(name, pin.digest), null);
      for (const id of [null, '', WRONG, pin.image, pin.imageId.slice(0, 19), pin.imageId.toUpperCase()]) assert.ok(pinnedImageProblem(name, id), `${name}: ${id} must not pass`);
    }
    assert.ok(pinnedImageProblem('scanner-without-pin', SCANNER_PINS.gitleaks.imageId));
  });

  it('stand-in scanners never satisfy the real-scanner requirement, even when the gate passes with them', () => {
    const r = gate(fixture(BASE), fakeScanners());
    assert.equal(r.report.result, 'PASS');
    const problems = realScannerProblems(r.report);
    assert.ok(problems.some((p) => /gitleaks ran in the "fixture" runtime/.test(p)) && problems.some((p) => /trufflehog ran in the "fixture" runtime/.test(p)), problems.join('; '));
  });

  it('a local executable, an unpinned image, a partial target or a missing record is never real-scanner evidence', () => {
    const r = gate(fixture(BASE), fakeScanners());
    const edit = (f) => { const c = JSON.parse(JSON.stringify(r.report)); f(c); return realScannerProblems(c); };
    const docker = (s, name) => Object.assign(s, { runtime: 'docker', image: SCANNER_PINS[name].image, imageId: SCANNER_PINS[name].imageId });
    const real = (c) => { for (const s of c.scanners) if (s.name !== 'gate') docker(s, s.name); };
    assert.deepEqual(edit(real), [], 'the control: the same report with pinned docker identities is evidence');
    assert.match(edit((c) => { real(c); c.scanners[1].runtime = 'local'; }).join(), /gitleaks ran in the "local" runtime/);
    assert.match(edit((c) => { real(c); c.scanners[2].imageId = WRONG; }).join(), /trufflehog: .* not the pinned/);
    assert.match(edit((c) => { real(c); c.scanners[2].image = 'trufflesecurity/trufflehog:latest'; }).join(), /trufflehog ran trufflesecurity\/trufflehog:latest/);
    assert.match(edit((c) => { real(c); c.scanners[1].targets[0].bytesScanned = 0; }).join(), /gitleaks did not complete snapshot/);
    assert.match(edit((c) => { real(c); c.scanners[1].targets = []; }).join(), /gitleaks scanned no target/);
    assert.match(edit((c) => { real(c); c.scanners.pop(); }).join(), /must list exactly the scanners/);
    assert.match(edit((c) => { real(c); c.scanners[0].status = 'failed'; }).join(), /gate is failed/);
  });
});

const reason = unavailable();
const SKIP = reason && MODE === 'optional' ? `real privacy scanners not run (SQLORBIT_PRIVACY_SCANNERS=optional): ${reason}` : false;

// Each control is skipped one by one, not as a suite, so that the run's summary counts every control that did not run.
describe('privacy gate: the real pinned scanners', () => {
  it(`are present with their pinned image IDs (mode ${MODE})`, { skip: SKIP }, () => {
    assert.equal(reason, null, `SQLORBIT_PRIVACY_SCANNERS=required, but the real scanners cannot run: ${reason}`);
  });

  it('positive control: a clean synthetic snapshot passes, with both pinned scanners completed and nothing found', { skip: SKIP }, () => {
    const r = gate(fixture(BASE));
    assert.deepEqual(statuses(r), ALL_COMPLETED, JSON.stringify(r.report.scanners.map((s) => s.detail)));
    assert.deepEqual(realScannerProblems(r.report), []);
    assert.equal(r.report.result, 'PASS', JSON.stringify(r.report.findings.map((f) => `${f.source}:${f.rule}`)));
    assert.equal(r.exitCode, EXIT_CODES.PASS);
  });

  it('planted-leak control: each pinned scanner finds a synthetic token, the snapshot is rejected, and the report holds no value', { skip: SKIP }, () => {
    const value = `ghp_${alnum(36)}`;
    const r = gate(fixture({ ...BASE, 'packages/core/src/conn.js': `export const token = '${value}';\n` }));
    assert.deepEqual(statuses(r), ALL_COMPLETED);
    assert.deepEqual(realScannerProblems(r.report), []);
    for (const source of ['gitleaks', 'trufflehog']) {
      assert.ok(r.report.findings.some((f) => f.source === source && f.path === 'snapshot/packages/core/src/conn.js' && !f.exception),
        `${source} found the planted token; findings: ${r.report.findings.map((f) => `${f.source}:${f.rule} ${f.path}`).join(', ')}`);
    }
    assert.equal(r.report.result, 'BLOCKED');
    assert.equal(r.exitCode, EXIT_CODES.BLOCKED);
    assert.ok(!serialize(r.report).includes(value), 'the report holds the planted value');
  });

  // Negative controls on the real runtime, judged by the real gate: none of them may pass or count as real evidence.
  const patched = (name, patch) => {
    const real = scannerRuntime('docker');
    return { ...real, [name]: { ...real[name], ...patch } };
  };
  const raw = (o) => ({ exitCode: null, signal: null, error: null, stdout: '', stderr: '', ...o });
  const cases = [
    ['a scanner image that is not present', () => patched('gitleaks', { missing: () => 'the image is not present locally' }), 'gitleaks', 'missing'],
    ['an image whose ID is not the pinned one (the real runtime with a different pin)', () => scannerRuntime('docker', { pins: { ...SCANNER_PINS, trufflehog: { ...SCANNER_PINS.trufflehog, imageId: WRONG, digest: WRONG } } }), 'trufflehog', 'missing'],
    ['a scanner that fails to start', () => patched('trufflehog', { run: () => raw({ exitCode: 125, stderr: 'docker: error response from daemon' }) }), 'trufflehog', 'failed'],
    ['a scanner killed by a signal', () => patched('gitleaks', { run: () => raw({ signal: 'SIGKILL' }) }), 'gitleaks', 'failed'],
    ['a scanner that times out', () => patched('trufflehog', { run: () => raw({ signal: 'SIGTERM', error: 'ETIMEDOUT' }) }), 'trufflehog', 'failed'],
    ['a scanner that exits 0 having scanned nothing', () => patched('trufflehog', { run: () => raw({ exitCode: 0 }) }), 'trufflehog', null],
    ['a skipped scanner', () => patched('gitleaks', { notRun: 'skipped' }), 'gitleaks', 'not-run'],
  ];
  for (const [title, runtime, name, status] of cases) {
    it(`negative control: ${title} makes the gate INCOMPLETE and is not real-scanner evidence`, { skip: SKIP }, () => {
      const r = gate(fixture(BASE), runtime());
      const s = r.report.scanners.find((x) => x.name === name);
      assert.notEqual(s.status, 'completed');
      if (status) assert.equal(s.status, status, s.detail);
      assert.equal(r.report.result, 'INCOMPLETE');
      assert.equal(r.exitCode, EXIT_CODES.INCOMPLETE);
      assert.ok(realScannerProblems(r.report).some((p) => p.startsWith(`${name} is `)));
    });
  }
});

// The enforcement itself, in child processes: "required" fails closed, a bad mode fails, "optional" skips visibly.
describe('SQLORBIT_PRIVACY_SCANNERS enforcement', { skip: process.env.SQLORBIT_REAL_SCANNERS_CHILD === '1' }, () => {
  const child = (env) => {
    const e = { ...process.env, SQLORBIT_REAL_SCANNERS_CHILD: '1', ...env };
    delete e.NODE_TEST_CONTEXT; // the child is a run of this file of its own, not a subtest of this one
    const r = spawnSync(process.execPath, ['--test-reporter=tap', SELF], { encoding: 'utf8', env: e, timeout: 300_000 });
    const count = (k) => Number(new RegExp(`^# ${k} (\\d+)$`, 'm').exec(r.stdout)?.[1] ?? NaN);
    return { status: r.status, out: `${r.stdout}${r.stderr}`, pass: count('pass'), fail: count('fail'), skipped: count('skipped') };
  };
  const nowhere = join(work, 'no-such-docker');

  it('required, Docker unavailable: the run fails', () => {
    const r = child({ SQLORBIT_PRIVACY_SCANNERS: 'required', SQLORBIT_DOCKER: nowhere });
    assert.notEqual(r.status, 0, r.out);
    assert.ok(r.fail >= 1, r.out);
    assert.match(r.out, /the real scanners cannot run: .*Docker is not available/);
  });

  for (const bad of ['requried', 'Required', 'true', '']) {
    it(`an invalid mode (${JSON.stringify(bad)}) fails instead of falling back to optional`, () => {
      const r = child({ SQLORBIT_PRIVACY_SCANNERS: bad, SQLORBIT_DOCKER: nowhere });
      assert.notEqual(r.status, 0, r.out);
      assert.match(r.out, /SQLORBIT_PRIVACY_SCANNERS must be one of required, optional/);
    });
  }

  it('optional, Docker unavailable: every real-scanner control is reported as skipped, none as passed', () => {
    const r = child({ SQLORBIT_PRIVACY_SCANNERS: 'optional', SQLORBIT_DOCKER: nowhere });
    assert.equal(r.status, 0, r.out);
    assert.equal(r.skipped, 10, r.out);
    assert.equal(r.pass, 3, r.out); // the three identity tests above, which need no Docker
    assert.match(r.out, /real privacy scanners not run/);
  });
});
