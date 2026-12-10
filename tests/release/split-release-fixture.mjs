/**
 * The split-release test fixture (Step 284), shared by tests/release/split-release.test.mjs (public) and
 * tests/release/split-release.private.test.mjs (private repository only). It was the first part of split-release.test.mjs;
 * apart from the hooks being registered by useSplitReleaseFixture, it is unchanged except for one file of the fixture's
 * private repository:
 *
 *   scripts/release/ebsa.mjs, the path of the private-only full EBSA-001 check, which the public snapshot does not
 *   contain. The private suite copies the real check there from its checkout and fails without it. The public suite puts
 *   FULL_CHECK_STAND_IN there: a labelled TEST FIXTURE that throws when imported, so anything that loads it refuses. It
 *   exists only so that the allowlist's exclusion of that path is exercised; no public test passes because of it.
 *
 * Everything runs against disposable Git repositories in the system temporary directory, with SSH keys generated for
 * the test and Git isolated from the user's configuration. Nothing is published and no registry is contacted.
 */
import { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPROVAL_PATH, AUTHORIZATION_FUNCTION, GATES, describe as describePackages, integrityOf, publishOrder, sha256Of } from '../../scripts/release/lib.mjs';
import {
  ALLOWLIST_SCHEMA, BINDING_PATH, LIMITATIONS, NAMESPACE, PENDING_CHECKS, PREFLIGHT_SCHEMA, SIGNATURE_PATH, SPLIT_AMENDMENT_ID,
  exportSnapshot, gitTreeId, selectSnapshot, serialize, sshKeygen, verifyRelease,
} from '../../scripts/release/snapshot.mjs';
import { EXCEPTIONS_SCHEMA, REFERENCES_SCHEMA, runPrivacyGate } from '../../scripts/release/privacy.mjs';
import { DESTINATION_PATH, DESTINATION_SCHEMA, expectedMetadata } from '../../scripts/release/public-repository.mjs';
import { fakeScanners, makeTarball } from './helpers.mjs';

export const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const VERSION = '0.1.0-alpha.1';
export const work = mkdtempSync(join(tmpdir(), 'sqlorbit-split-'));

// Git without the user's configuration (no autocrlf, signing or hooks), for this process and every child.
export const emptyConfig = join(work, 'gitconfig');
writeFileSync(emptyConfig, '');
Object.assign(process.env, { GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1' });
export const DATE = '2026-11-20T10:00:00+00:00';
export const gitEnv = () => ({
  ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid', GIT_COMMITTER_NAME: 'Fixture',
  GIT_COMMITTER_EMAIL: 'fixture@example.invalid', GIT_AUTHOR_DATE: DATE, GIT_COMMITTER_DATE: DATE,
});
export const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
export const commitAll = (dir, message = 'change') => {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '--allow-empty', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
};
export const write = (dir, path, content) => {
  const file = join(dir, ...path.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};
export const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
let n = 0;
export const fresh = (name) => join(work, `${name}-${++n}`);
export const RELEASE_SCRIPTS = ['release.mjs', 'lib.mjs', 'ebsa.mjs', 'snapshot.mjs', 'public-repository.mjs'];
export const SNAPSHOT_SCRIPT = join(repoRoot, 'scripts', 'release', 'snapshot.mjs');
export const RELEASE_SCRIPT = join(repoRoot, 'scripts', 'release', 'release.mjs');

export const byteOrder = (x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y));
export const sorted = (list) => [...list].sort(byteOrder);
/** The fixture's exclusion of the private-only full check (Step 283, O-4). */
export const EBSA_EXCLUDE = '^scripts/release/ebsa\\.mjs$';
/**
 * TEST FIXTURE: an adopted split-release amendment (no draft marker) and a policy text that names its path and SHA-256.
 * Neither is the real text; the real amendment is a draft and is never published.
 */
export const A2_PATH = 'EBSA-001_AMENDMENT_A2.md';
export const A2_FIXTURE = '# synthetic split-release amendment fixture, adopted, not the amendment\n';
export const A2_SHA256 = sha256Of(Buffer.from(A2_FIXTURE)); export const ADOPTION_DATE = '2026-11-28'; export const OWNER_NAME = 'Ada Fixture';
export const POLICY_FIXTURE = `# synthetic policy fixture, not the policy\n\nSplit release: ${A2_PATH} (SHA-256 ${A2_SHA256}), adopted on ${ADOPTION_DATE} by ${OWNER_NAME}. For that release, the binding is verified.\n`;
export let APPROVAL_FIXTURE = json({ schema: 'fixture', candidate: { commit: 'a'.repeat(40) } }); // completed by approveFixtureRelease()
/** The fixture's allowlist (schema 3): its rules, the never-published private files, and the exact file list it selects. */
export const BASE_ALLOWLIST = Object.freeze({
  schema: ALLOWLIST_SCHEMA,
  status: 'test fixture',
  exact: ['.github/workflows/ci.yml', 'README.md'],
  prefixes: ['packages/', 'scripts/'],
  // Step 283 (O-4, PROPOSED): as in the real allowlist, the full EBSA-001 check stays in the private repository only.
  excludeRegex: [EBSA_EXCLUDE],
  neverPublished: ['EBSA-001.md', 'EBSA-001_AMENDMENT_A2.md', 'RELEASE_CRITERIA.md', 'docs/', 'private/', 'scripts/release/ebsa.mjs'],
  required: ['README.md', 'scripts/release/lib.mjs'],
  packages: ['packages/core/package.json', 'packages/http/package.json'],
  files: [
    '.github/workflows/ci.yml', 'README.md', 'packages/core/index.js', 'packages/core/package.json', 'packages/http/index.js', 'packages/http/package.json',
    'scripts/release/lib.mjs', 'scripts/release/public-repository.json', 'scripts/release/public-repository.mjs',
    'scripts/release/release.mjs', 'scripts/release/snapshot.mjs',
  ],
  substitutes: [],
});
/** The fixture allowlist with some fields replaced (a field set to undefined is left out). */
export const allowlistOf = (over = {}) => Buffer.from(json({ ...BASE_ALLOWLIST, ...over }));
export const ALLOWLIST = allowlistOf();
/** TEST FIXTURE: a verified public destination (D-2) under a fixture owner; no such repository is claimed to exist. */
export const FIXTURE_DESTINATION = Object.freeze({
  schema: DESTINATION_SCHEMA, status: 'VERIFIED', url: 'https://github.com/fixture-owner/fixture-public', verifiedOn: '2026-11-20', note: 'TEST FIXTURE, not a real repository',
});
export const destinationOf = (over = {}) => ({ ...FIXTURE_DESTINATION, ...over, owner: 'fixture-owner', name: 'fixture-public', slug: 'fixture-owner/fixture-public' });
export const dirOf = (name) => `packages/${name.split('/')[1]}`;
export const withMetadata = (m) => ({ ...m, ...expectedMetadata(destinationOf(), `${dirOf(m.name)}/package.json`) });
export const sources = {
  '@sqlorbit/core': withMetadata({ name: '@sqlorbit/core', version: VERSION, license: 'MIT', main: 'index.js' }),
  '@sqlorbit/http': withMetadata({ name: '@sqlorbit/http', version: VERSION, license: 'MIT', main: 'index.js', dependencies: { '@sqlorbit/core': VERSION } }),
};
export const tarballName = (name, version = VERSION) => `sqlorbit-${name.split('/')[1]}-${version}.tgz`;
export const tarballOf = (manifest, { level = 9, extra = '' } = {}) => makeTarball({ 'package/package.json': json(manifest), 'package/index.js': `module.exports = ${JSON.stringify(manifest.name)};\n${extra}` }, { level });
export const TOOLCHAIN = { node: 'v24.22.2', npm: '11.19.1', platform: 'linux-x64' };

/** `release.mjs pack` output: tarballs plus release-manifest.json, in dependency order. */
export function packDir(dir, commit, { manifests = Object.values(sources), version = VERSION, toolchain = TOOLCHAIN, bytesOf = (m) => tarballOf(m) } = {}) {
  mkdirSync(dir, { recursive: true });
  const order = publishOrder(describePackages(manifests));
  const byName = new Map(manifests.map((m) => [m.name, m]));
  const packages = order.map((name) => {
    const bytes = bytesOf(byName.get(name));
    const file = tarballName(name, version);
    writeFileSync(join(dir, file), bytes);
    return { name, file, sha256: sha256Of(bytes), integrity: integrityOf(bytes) };
  });
  writeFileSync(join(dir, 'release-manifest.json'), JSON.stringify({ version, commit, ...(toolchain ? { toolchain } : {}), packages }, null, 2));
  return dir;
}

export let keygen;
export let owner;
export let other;
export let signers;
export let priv;
export let R;
export let packed;
export let reportFile;
export let bindingFile;
export let snap;
export let S;
export let rebuilt;
/** TEST FIXTURE standing in for a passing `release.mjs preflight --private` report, which needs EBSA-001's approval. */
export let PASSING_REPORT;
/** TEST FIXTURE: the authorization result such a report records (schema 2), for the fixture's policy, approval and A2. */
export const PASSING_AUTHORIZATION = () => ({
  function: AUTHORIZATION_FUNCTION, result: 'PASS', problems: 0, gates: [...GATES],
  policySha256: sha256Of(Buffer.from(POLICY_FIXTURE)), approvalManifestSha256: sha256Of(Buffer.from(APPROVAL_FIXTURE)),
  amendment: { id: SPLIT_AMENDMENT_ID, path: A2_PATH, sha256: A2_SHA256 },
});
/**
 * The privacy gate's report for R, made by the real gate with stand-in scanners (helpers.mjs) and a TEST FIXTURE
 * exception file that names each finding in the copied release scripts. Nothing here is a reviewed exception.
 */
export let privacyFile;
export let PASSING_PRIVACY;
export let plainSnapshot;
export const PRIVACY_REFERENCES = Buffer.from(json({ schema: REFERENCES_SCHEMA, status: 'test fixture', credentialDigests: [], internalNames: [], markers: [], repositories: [] }));
export const NO_LOCAL_NAMES = Object.freeze({ host: '', account: '' });
/** The privacy gate on R's export and the packed tarballs, with every finding of a first run excepted (test fixture). */
export function privacyFor({ snapshot = plainSnapshot, tarballs = packed, scanners = fakeScanners(), allowlist = ALLOWLIST, commit = R } = {}) {
  const run = (exceptions) => runPrivacyGate({ repo: priv, commit, snapshot, allowlist, tarballs, references: PRIVACY_REFERENCES, exceptions, signers: commitSigners, scanners, local: NO_LOCAL_NAMES });
  const first = run(null);
  if (!first.report.findings.length) return first;
  // TEST FIXTURE: every finding of the first run, excepted by the one file that the owner-signed approval manifest of
  // the fixture's R approves (fixtureExceptions, approveFixtureRelease). Its bytes follow from the findings alone, so it
  // is that file; under another commit, snapshot or allowlist the approval does not match and the gate refuses it.
  const exceptions = fixtureExceptions(first);
  return run(exceptions);
}

export const signerLine = (key, namespaces = NAMESPACE) => `owner@fixture namespaces="${namespaces}" ${readFileSync(`${key}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ')}`;


export function cli(args, env = process.env) {
  const r = spawnSync(process.execPath, [SNAPSHOT_SCRIPT, ...args], { encoding: 'utf8', env });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
}
/** The hosted rebuild: the same tarballs, packed from the published commit. */
export function rebuild(commit, options) {
  return packDir(fresh('rebuilt'), commit, options);
}
/** A clone of the release repository, optionally changed. */
export function clone(change = () => {}) {
  const dir = fresh('clone');
  execFileSync('git', ['clone', '-q', '--no-hardlinks', snap, dir], { env: gitEnv() });
  change(dir);
  return dir;
}
export const bound = () => JSON.parse(readFileSync(bindingFile, 'utf8'));
/** The key holder rewrites the binding, signs it again with `key` and commits it to a clone. */
export function resigned(edit, { key = owner, text = (b) => serialize(b), extra = () => {} } = {}) {
  return clone((dir) => {
    const b = bound();
    edit(b);
    const file = join(dir, ...BINDING_PATH.split('/'));
    writeFileSync(file, text(b));
    unlinkSync(join(dir, ...SIGNATURE_PATH.split('/')));
    execFileSync(keygen, ['-q', '-Y', 'sign', '-f', key, '-n', NAMESPACE, file], { stdio: 'ignore' });
    extra(dir);
    commitAll(dir, 'altered binding');
  });
}
export const verify = (snapshot, o = {}) => verifyRelease({ snapshot, signers, expectVersion: VERSION, tarballs: packed, rebuilt: undefined, ...o });
export const failed = (r) => r.checks.filter((c) => c.state === 'FAIL').map((c) => c.id);
export const detail = (r, id) => r.checks.find((c) => c.id === id)?.detail ?? '';
export const rejected = (r, ...ids) => {
  assert.equal(r.result, 'REJECTED', JSON.stringify(r.checks, null, 1));
  for (const id of ids) assert.ok(failed(r).includes(id), `${id} should fail; failed: ${failed(r).join(', ')}`);
};

/**
 * TEST FIXTURE, public suite only: what the fixture's private repository holds at scripts/release/ebsa.mjs. It is not
 * the full authorization check and imitates no result of it: importing it throws, so release.mjs reports the check as
 * not available and refuses (split-release.test.mjs shows this).
 */
export const FULL_CHECK_STAND_IN = [
  '// TEST FIXTURE: a stand-in at the path of the private-only full authorization check. It is not that check.',
  "throw new Error('TEST FIXTURE stand-in, not the full authorization check: nothing is authorized');",
  '',
].join('\n');

/** The bytes the fixture's private repository holds at scripts/release/ebsa.mjs: the real check, or the stand-in. */
function fullCheckSource(fullCheck) {
  if (fullCheck === 'stand-in') return FULL_CHECK_STAND_IN;
  if (fullCheck !== 'real') throw new Error(`fullCheck must be 'real' or 'stand-in', not ${JSON.stringify(fullCheck)}`);
  const file = join(repoRoot, 'scripts', 'release', 'ebsa.mjs');
  if (!existsSync(file)) throw new Error('these tests execute the full check scripts/release/ebsa.mjs: they run in the private repository only, and fail without it');
  return readFileSync(file);
}

/**
 * Registers the fixture's set-up and clean-up for the calling test file. `fullCheck` is 'real' (the private suite) or
 * 'stand-in' (the public suite); see the top of this file.
 */
export function useSplitReleaseFixture({ fullCheck }) {
  after(() => rmSync(work, { recursive: true, force: true }));
  before(() => {
    const fullCheckBytes = fullCheckSource(fullCheck);
    keygen = sshKeygen();
    owner = join(work, 'owner');
    other = join(work, 'other');
    for (const k of [owner, other]) execFileSync(keygen, ['-q', '-t', 'ed25519', '-N', '', '-C', 'fixture', '-f', k], { stdio: 'ignore' });
    signers = signerLine(owner);

    // The private repository: published files, private files, and a self-hosted workflow the allowlist leaves out.
    priv = join(work, 'private');
    execFileSync('git', ['init', '-q', priv], { env: gitEnv() });
    write(priv, 'README.md', '# fixture\n');
    write(priv, 'EBSA-001.md', POLICY_FIXTURE);
    write(priv, A2_PATH, A2_FIXTURE);
    write(priv, 'RELEASE_CRITERIA.md', '# synthetic criteria fixture\n');
    write(priv, 'package-lock.json', json({ name: 'fixture-root', lockfileVersion: 3, packages: {} }));
    write(priv, 'docs/security-verification/ebsa-001/approval.json', APPROVAL_FIXTURE);
    write(priv, 'private/notes.md', 'private development notes\n');
    write(priv, '.github/workflows/ci.yml', 'jobs:\n  test:\n    runs-on: ubuntu-24.04\n');
    write(priv, '.github/workflows/self-hosted-linux.yml', 'jobs:\n  test:\n    runs-on: [self-hosted, Linux]\n');
    for (const m of Object.values(sources)) {
      write(priv, `${dirOf(m.name)}/package.json`, json(m));
      write(priv, `${dirOf(m.name)}/index.js`, `module.exports = ${JSON.stringify(m.name)};\n`);
    }
    for (const f of RELEASE_SCRIPTS) write(priv, `scripts/release/${f}`, f === 'ebsa.mjs' ? fullCheckBytes : readFileSync(join(repoRoot, 'scripts', 'release', f)));
    write(priv, DESTINATION_PATH, json(FIXTURE_DESTINATION));
    R = commitAll(priv, 'release commit');
    R = approveFixtureRelease(R);

    packed = packDir(join(work, 'packed'), R);
    PASSING_REPORT = {
      schema: PREFLIGHT_SCHEMA, ok: true, commit: R, tree: git(priv, 'rev-parse', `${R}^{tree}`), version: VERSION, tag: 'alpha', problems: [],
      authorization: PASSING_AUTHORIZATION(),
      deferred: PENDING_CHECKS.map(({ id, check }) => ({ id, check, status: 'deferred' })), limitations: [...LIMITATIONS],
    };
    reportFile = join(work, 'preflight-report.json');
    writeFileSync(reportFile, serialize(PASSING_REPORT));
    writeFileSync(join(work, 'allowlist.json'), ALLOWLIST);

    // Private side, before the binding: export R and run the privacy gate on that export and the tarballs.
    plainSnapshot = join(work, 'plain-export');
    const sel = selectSnapshot({ repo: priv, commit: R, allowlist: ALLOWLIST });
    exportSnapshot({ files: sel.files, blobs: sel.blobs, out: plainSnapshot });
    const gated = privacyFor();
    assert.equal(gated.report.result, 'PASS', JSON.stringify({ problems: gated.report.problems, scanners: gated.report.scanners }, null, 1));
    PASSING_PRIVACY = Buffer.from(serialize(gated.report));
    privacyFile = join(work, 'privacy-report.json');
    writeFileSync(privacyFile, PASSING_PRIVACY);

    // Private side: binding, signature, export. Public side: a one-commit release repository, and its hosted rebuild.
    bindingFile = join(work, 'binding.json');
    const made = cli(['binding', '--repo', priv, '--commit', R, '--version', VERSION, '--tag', 'alpha', '--allowlist', join(work, 'allowlist.json'), '--preflight-report', reportFile, '--privacy-report', privacyFile, '--tarballs', packed, '--out', bindingFile]);
    assert.equal(made.status, 0, made.out);
    const signed = cli(['sign', '--binding', bindingFile, '--key', owner]);
    assert.equal(signed.status, 0, signed.out);
    snap = join(work, 'snapshot');
    const exported = cli(['export', '--repo', priv, '--commit', R, '--allowlist', join(work, 'allowlist.json'), '--out', snap, '--with-binding', bindingFile]);
    assert.equal(exported.status, 0, exported.out);
    execFileSync('git', ['init', '-q', snap], { env: gitEnv() });
    S = commitAll(snap, 'release 0.1.0-alpha.1');
    rebuilt = rebuild(S);
  });
}

/** TEST FIXTURE: the owner's allowed signers for Git commit signatures (namespace "git"), from the fixture's owner key. */
export let commitSigners;
/** TEST FIXTURE: an exception file that excepts every finding of `first`, marked APPROVED. Nothing in it was reviewed. */
export function fixtureExceptions(first) {
  const entries = first.report.findings.map((f, i) => ({
    id: `E-${String(i + 1).padStart(3, '0')}`, source: f.source, rule: f.rule, path: f.path, line: f.line, occurrence: f.occurrence,
    valueDigest: f.valueDigest, contextDigest: f.contextDigest, reason: 'test fixture: a name in the copied release scripts', reviewed: 'test fixture: approved with the fixture key only',
  }));
  return Buffer.from(json({ schema: EXCEPTIONS_SCHEMA, status: 'APPROVED', digestKeyId: first.report.references.digestKeyId, entries }));
}
/** TEST FIXTURE: commits everything in `dir`, signed with the SSH key `key` in Git's own signature format. */
export function signedCommitAll(dir, key, message = 'signed change') {
  git(dir, 'add', '-A');
  git(dir, '-c', 'gpg.format=ssh', '-c', `gpg.ssh.program=${keygen}`, '-c', `user.signingkey=${key}`, 'commit', '-q', '-S', '--allow-empty', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}
/** The dated decision record, beside the evidence root; built from APPROVAL_PATH, so no unpublished path is spelled here. */
export const DECISIONS_FIXTURE_PATH = posix.join(posix.dirname(posix.dirname(APPROVAL_PATH)), 'OWNER_DECISIONS.md');

/**
 * TEST FIXTURE, under explicitly modelled authorization assumptions only: the fixture's owner key stands for the
 * owner's key, and commitSigners for SQLORBIT_EBSA_OWNER_SIGNERS. On top of `base`, it writes the owner's approval
 * manifest, with the A2 adoption record and the approval of the exception file for R's snapshot, and the dated decision
 * record, and commits them signed with that key. It adopts nothing real and approves no real exception.
 */
function approveFixtureRelease(base) {
  commitSigners = signerLine(owner, 'git');
  const dir = join(work, 'approval-export');
  const sel = selectSnapshot({ repo: priv, commit: base, allowlist: ALLOWLIST });
  exportSnapshot({ files: sel.files, blobs: sel.blobs, out: dir });
  const tarballs = packDir(join(work, 'approval-packed'), base);
  const first = runPrivacyGate({ repo: priv, commit: base, snapshot: dir, allowlist: ALLOWLIST, tarballs, references: PRIVACY_REFERENCES, scanners: fakeScanners(), local: NO_LOCAL_NAMES });
  const exceptions = fixtureExceptions(first);
  // The candidate the fixture owner approved: `base`, an ancestor of the signed R, in the canonical form of the manifest.
  const candidate = base;
  APPROVAL_FIXTURE = json({
    schema: 'fixture',
    candidate: { commit: candidate },
    owner: {
      name: OWNER_NAME,
      candidateApproval: { commit: candidate, date: ADOPTION_DATE },
      splitReleaseAdoption: { amendment: SPLIT_AMENDMENT_ID, sha256: A2_SHA256, policySha256: sha256Of(Buffer.from(POLICY_FIXTURE)), release: { version: VERSION, tag: 'alpha' }, candidate, date: ADOPTION_DATE },
      privacyExceptions: { sha256: sha256Of(exceptions), snapshotTree: gitTreeId(sel.files), allowlistSha256: sha256Of(Buffer.from(ALLOWLIST)), date: ADOPTION_DATE },
    },
  });
  write(priv, APPROVAL_PATH, APPROVAL_FIXTURE);
  write(priv, DECISIONS_FIXTURE_PATH, `# synthetic decisions fixture\n\n${ADOPTION_DATE}, ${OWNER_NAME}: adopted ${A2_PATH}, SHA-256 ${A2_SHA256}.\n`);
  return signedCommitAll(priv, owner, 'owner approval (test fixture)');
}
