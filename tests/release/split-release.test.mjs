/**
 * Split release (scripts/release/snapshot.mjs and release.mjs `preflight --private` and its split mode): positive and
 * negative controls for the release binding, its signature, the public snapshot, the package hashes and the
 * hosted-rebuild comparison. The T-numbers are the adversarial cases of the Step 256 prototype verifier.
 *
 * Everything runs against disposable Git repositories in the system temporary directory, with SSH keys generated for
 * the test and Git isolated from the user's configuration. Nothing is published to a real registry: only the hosted
 * publish-job layout tests contact one, a loopback mock registry in test mode (SQLORBIT_RELEASE_TEST=1). The
 * private preflight cannot pass here, because it needs EBSA-001's signed approval: its passing report is a labelled
 * test fixture (PASSING_REPORT).
 *
 * This file is published and runs in the public snapshot, which does not contain the private-only full EBSA-001 check
 * (Step 283, O-4). Its fixture (split-release-fixture.mjs) therefore puts a labelled stand-in that refuses at that path
 * of the fixture's private repository, and no test here executes the full check. The three tests that do, including the
 * real command failing on the private repository, are in split-release.private.test.mjs (Step 284), unchanged.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { APPROVAL_PATH, AUTHORIZATION_FUNCTION, GATES, integrityOf, sha256Of } from '../../scripts/release/lib.mjs';
import {
  BINDING_PATH, BINDING_SCHEMA, LIMITATIONS, MANDATORY_SCANNERS, PENDING_CHECKS, PRIVACY_REPORT_SCHEMA, PRIVATE_CHECKS, PUBLICATION_CHECKS, SIGNATURE_PATH,
  SPLIT_AMENDMENT_ID, bindingCandidate, createBinding, exportSnapshot, gitTreeId, privacyEvidenceProblems, readPackOutput, selectSnapshot, serialize, signBinding,
  sameDirectory, snapshotDirectoryProblems, splitPublicationProblems,
} from '../../scripts/release/snapshot.mjs';
import { runPrivacyGate } from '../../scripts/release/privacy.mjs';
import { DESTINATION_PATH } from '../../scripts/release/public-repository.mjs';
import { fakeScanners, isolatedNpmEnv, startMockRegistry } from './helpers.mjs';
import {
  repoRoot, VERSION, work, gitEnv, git, commitAll, write, json, fresh, RELEASE_SCRIPTS, byteOrder, sorted, EBSA_EXCLUDE, A2_PATH, A2_SHA256,
  POLICY_FIXTURE, BASE_ALLOWLIST, allowlistOf, ALLOWLIST, FIXTURE_DESTINATION, sources, tarballName, tarballOf, packDir, keygen, owner, other, signers,
  priv, R, packed, reportFile, bindingFile, snap, S, rebuilt, PASSING_REPORT, PASSING_AUTHORIZATION, privacyFile, PASSING_PRIVACY, plainSnapshot,
  PRIVACY_REFERENCES, privacyFor, signerLine, cli, rebuild, clone, bound, resigned, verify, failed, detail, rejected, FULL_CHECK_STAND_IN,
  useSplitReleaseFixture, APPROVAL_FIXTURE,
} from './split-release-fixture.mjs';

useSplitReleaseFixture({ fullCheck: 'stand-in' });

describe('positive controls', () => {
  it('T00: a genuine release verifies: signature, snapshot, source packages, package hashes and the bit-for-bit rebuild', () => {
    const r = verify(clone(), { rebuilt, expectCommit: S });
    assert.equal(r.result, 'VERIFIED', JSON.stringify(r.checks, null, 1));
    assert.deepEqual(r.checks.filter((c) => c.state !== 'PASS').map((c) => `${c.id} ${c.state}`), ['B10 NOT RUN', 'B12 NOT RUN', 'B14 NOT RUN']);
    assert.deepEqual(r.pending.map((p) => [p.id, p.status]), PENDING_CHECKS.map((c) => [c.id, 'pending']));
    assert.deepEqual(r.limitations, [...LIMITATIONS]);
    assert.match(r.limitations[0], /does not show that the private source was reviewed, secure or trustworthy/);
  });

  it('T00b: without a rebuild the result does not claim reproducibility, and the command fails unless a partial result is allowed', () => {
    const r = verify(clone(), { tarballs: undefined });
    assert.equal(r.result, 'VERIFIED-PARTIAL (not run: B8, B9)');
    assert.equal(r.complete, false);
    const dir = clone();
    const env = { ...process.env, SQLORBIT_EBSA_OWNER_SIGNERS: signers };
    const strict = cli(['verify', '--snapshot', dir, '--expect-version', VERSION], env);
    assert.equal(strict.status, 1);
    assert.match(strict.out, /NOT RUN B9 .*reproducibility UNVERIFIED/);
    assert.match(strict.out, /RESULT: VERIFIED-PARTIAL/);
    const partial = cli(['verify', '--snapshot', dir, '--expect-version', VERSION, '--allow-partial'], env);
    assert.equal(partial.status, 0, partial.out);
    for (const p of PENDING_CHECKS) assert.ok(partial.out.includes(`PENDING ${p.id}: `), p.id);
    assert.ok(partial.out.includes(`LIMITATION ${LIMITATIONS[0]}`));
  });

  it('the bound snapshot tree is the tree Git writes for the exported files, and the export changes no byte', () => {
    const dir = fresh('export');
    const { files, blobs } = selectSnapshot({ repo: priv, commit: R, allowlist: ALLOWLIST });
    exportSnapshot({ files, blobs, out: dir });
    execFileSync('git', ['init', '-q', dir], { env: gitEnv() });
    git(dir, 'add', '-A');
    assert.equal(git(dir, 'write-tree'), bound().snapshot.tree);
    assert.equal(gitTreeId(files), bound().snapshot.tree);
    assert.deepEqual(files.map((f) => f.path), ['.github/workflows/ci.yml', 'README.md', 'packages/core/index.js', 'packages/core/package.json',
      'packages/http/index.js', 'packages/http/package.json', ...[...RELEASE_SCRIPTS.filter((f) => f !== 'ebsa.mjs').map((f) => `scripts/release/${f}`), DESTINATION_PATH].sort()]);
    assert.ok(!files.some((f) => f.path === 'scripts/release/ebsa.mjs'), 'the full check is never exported (Step 283, O-4)');
    for (const f of files) assert.equal(git(priv, 'rev-parse', `${R}:${f.path}`), f.blob, f.path);
  });

  it('the binding is deterministic, names every public check as pending, and is unsigned until signed', () => {
    const args = { repo: priv, commit: R, version: VERSION, tag: 'alpha', allowlist: ALLOWLIST, preflightReport: readFileSync(reportFile), privacyReport: readFileSync(privacyFile), tarballs: packed };
    const a = serialize(createBinding(args));
    assert.equal(serialize(createBinding(args)), a);
    assert.equal(readFileSync(bindingFile, 'utf8'), a, 'the command writes the same bytes as the library');
    const b = JSON.parse(a);
    assert.deepEqual(b.pending.map((p) => p.status), PENDING_CHECKS.map(() => 'pending'));
    assert.equal(b.private.releaseCommit, R);
    assert.equal(b.private.preflightReportSha256, sha256Of(readFileSync(reportFile)));
    assert.equal(b.privacy.reportSha256, sha256Of(readFileSync(privacyFile)));
    assert.equal(b.privacy.result, 'PASS');
    assert.deepEqual(b.privacy.scanners.map((s) => [s.name, s.status]), MANDATORY_SCANNERS.map((s) => [s, 'completed']));
    assert.equal(b.privacy.snapshotTree, b.snapshot.tree);
    assert.equal(b.privacy.releaseManifestSha256, b.build.releaseManifestSha256);
    assert.deepEqual(b.packages.map((p) => p.name), ['@sqlorbit/core', '@sqlorbit/http']);
    const out = cli(['binding', '--repo', priv, '--commit', R, '--version', VERSION, '--tag', 'alpha', '--allowlist', join(work, 'allowlist.json'), '--preflight-report', reportFile, '--privacy-report', privacyFile, '--tarballs', packed, '--out', fresh('b.json')]);
    assert.match(out.out, /UNSIGNED\. It authorizes nothing until the owner signs it/);
  });

  it('with access to the private repository, the private half verifies too (B10)', () => {
    const r = verify(clone(), { rebuilt, privateRepo: priv, allowlist: ALLOWLIST });
    assert.equal(r.result, 'VERIFIED');
    assert.equal(r.checks.find((c) => c.id === 'B10').state, 'PASS');
  });
});

describe('signatures (B1): content is used only after its signature verifies', () => {
  it('T08: signed by a key that is not an allowed signer', () => {
    const r = verify(resigned(() => {}, { key: other }));
    rejected(r, 'B1', 'B2');
    assert.match(detail(r, 'B2'), /not evaluated/);
  });

  it('T09: the verifier pins the wrong key', () => rejected(verify(clone(), { signers: signerLine(other) }), 'B1'));

  it('T10: an allowed-signers entry for commit signatures only (namespace "git") does not admit a binding', () => {
    rejected(verify(clone(), { signers: signerLine(owner, 'git') }), 'B1');
  });

  it('T10: a signature by the right key in another namespace (a Git commit signature) is refused', () => {
    const dir = clone((d) => {
      const file = join(d, ...BINDING_PATH.split('/'));
      unlinkSync(`${file}.sig`);
      execFileSync(keygen, ['-q', '-Y', 'sign', '-f', owner, '-n', 'git', file], { stdio: 'ignore' });
      commitAll(d, 'git-namespace signature');
    });
    rejected(verify(dir, { signers: `${signerLine(owner)}\n${signerLine(owner, 'git')}` }), 'B1');
  });

  it('T12: corrupted signature bytes', () => {
    rejected(verify(clone((d) => {
      const file = join(d, ...SIGNATURE_PATH.split('/'));
      writeFileSync(file, readFileSync(file, 'utf8').replace(/(\n[A-Za-z0-9+/]{10})[A-Za-z0-9+/]/, '$1A').replace(/(\n[A-Za-z0-9+/]{20})[A-Za-z0-9+/]/, '$1B'));
      commitAll(d, 'corrupt');
    })), 'B1');
  });

  it('T07: the binding changed after signing, old signature kept', () => {
    rejected(verify(clone((d) => {
      const file = join(d, ...BINDING_PATH.split('/'));
      writeFileSync(file, readFileSync(file, 'utf8').replace(bound().packages[0].sha256, '0'.repeat(64)));
      commitAll(d, 'edit');
    })), 'B1');
  });

  it('no signature, no binding, or no allowed signers configured', () => {
    rejected(verify(clone((d) => { unlinkSync(join(d, ...SIGNATURE_PATH.split('/'))); commitAll(d, 'unsigned'); })), 'B1');
    rejected(verify(clone((d) => { rmSync(join(d, 'release-binding'), { recursive: true }); commitAll(d, 'no binding'); })), 'B1');
    for (const s of [undefined, '', '# only a comment\n']) rejected(verify(clone(), { signers: s }), 'B1');
  });

  it('sign refuses a malformed binding and never replaces an existing signature', () => {
    const bad = fresh('bad.json');
    writeFileSync(bad, json({ schema: 'something else' }));
    assert.throws(() => signBinding({ binding: bad, key: owner }), /not a valid binding, not signed/);
    const copy = fresh('copy.json');
    writeFileSync(copy, readFileSync(bindingFile));
    writeFileSync(`${copy}.sig`, 'x');
    assert.throws(() => signBinding({ binding: copy, key: owner }), /already exists/);
  });
});

describe('snapshot integrity (R0, B4 to B7)', () => {
  it('T01: one byte changed in the checkout, not committed', () => {
    rejected(verify(clone((d) => write(d, 'packages/core/index.js', 'module.exports = "@sqlorbit/core";;\n'))), 'B6');
  });

  it('T02: a change committed on top of the snapshot', () => {
    const dir = clone((d) => { write(d, 'packages/core/index.js', 'module.exports = 2;\n'); commitAll(d, 'tamper'); });
    rejected(verify(dir), 'B5');
    rejected(verify(dir, { expectCommit: S }), 'R0');
  });

  it('T03: an extra file, untracked or committed', () => {
    rejected(verify(clone((d) => write(d, 'packages/core/extra.js', 'x\n'))), 'B6');
    rejected(verify(clone((d) => { write(d, 'packages/core/extra.js', 'x\n'); commitAll(d, 'extra'); })), 'B5');
  });

  it('T04: a file deleted, in the working tree or committed', () => {
    rejected(verify(clone((d) => unlinkSync(join(d, 'README.md')))), 'B6');
    rejected(verify(clone((d) => { unlinkSync(join(d, 'README.md')); commitAll(d, 'delete'); })), 'B5');
  });

  it('a file mode changed and committed', () => {
    rejected(verify(clone((d) => { git(d, 'update-index', '--chmod=+x', 'README.md'); git(d, 'commit', '-q', '-m', 'mode'); })), 'B5');
  });

  it('an extra file inside release-binding/', () => {
    rejected(verify(clone((d) => { write(d, 'release-binding/notes.txt', 'x\n'); commitAll(d, 'notes'); })), 'B5');
  });

  it('T27: a plain directory, not a Git checkout, cannot be bound to a commit', () => {
    const dir = fresh('plain');
    cpSync(snap, dir, { recursive: true, filter: (src) => !src.split(/[\\/]/).includes('.git') });
    rejected(verify(dir), 'R0');
    // The same plain copy inside another Git checkout: Git must not answer for the enclosing repository.
    const host = clone();
    const nested = join(host, 'plain');
    cpSync(dir, nested, { recursive: true });
    const r = verify(nested);
    rejected(r, 'R0');
    assert.match(detail(r, 'R0'), /not a checkout of its own|not a Git checkout/);
  });

  it('T18: a validly signed binding of a different snapshot (one file less)', () => {
    rejected(verify(resigned((b) => {
      b.snapshot.files = b.snapshot.files.filter((f) => f.path !== 'README.md');
      b.snapshot.tree = gitTreeId(b.snapshot.files);
    })), 'B5');
  });

  it('a signed binding whose tree does not match its own file list', () => {
    rejected(verify(resigned((b) => { b.snapshot.tree = 'b'.repeat(40); })), 'B4');
  });

  it("a snapshot whose package manifests are not the bound packages (one package removed, re-signed)", () => {
    rejected(verify(resigned((b) => { b.packages = b.packages.filter((p) => p.name !== '@sqlorbit/http'); })), 'B7');
  });
});

describe('package hashes (B8) and the hosted rebuild (B9)', () => {
  const substituted = (dir) => {
    const d = fresh(dir);
    cpSync(packed, d, { recursive: true });
    writeFileSync(join(d, tarballName('@sqlorbit/core')), tarballOf(sources['@sqlorbit/core'], { extra: '// changed\n' }));
    return d;
  };

  it('T05: a substituted tarball, binding untouched', () => {
    const r = verify(clone(), { tarballs: substituted('tarballs') });
    rejected(r, 'B8');
    assert.match(detail(r, 'B8'), /sqlorbit-core-0\.1\.0-alpha\.1\.tgz does not match the bound sha256 and integrity/);
  });

  it('T24: an extra, unbound tarball; and a missing one', () => {
    const extra = fresh('extra');
    cpSync(packed, extra, { recursive: true });
    writeFileSync(join(extra, 'sqlorbit-evil-0.1.0-alpha.1.tgz'), tarballOf({ name: '@sqlorbit/evil', version: VERSION }));
    rejected(verify(clone(), { tarballs: extra }), 'B8');
    const missing = fresh('missing');
    cpSync(packed, missing, { recursive: true });
    unlinkSync(join(missing, tarballName('@sqlorbit/http')));
    rejected(verify(clone(), { tarballs: missing }), 'B8');
  });

  it('a rebuild that differs in content is rejected and says which file differs', () => {
    const r = verify(clone(), { rebuilt: rebuild(S, { bytesOf: (m) => tarballOf(m, { extra: m.name === '@sqlorbit/core' ? '// changed\n' : '' }) }) });
    rejected(r, 'B9');
    assert.match(detail(r, 'B9'), /sqlorbit-core-0\.1\.0-alpha\.1\.tgz: content differs in package\/index\.js/);
  });

  it('T25: a rebuild with the same files but other archive bytes is not bit-for-bit reproducible', () => {
    const r = verify(clone(), { rebuilt: rebuild(S, { bytesOf: (m) => tarballOf(m, { level: 1 }) }) });
    rejected(r, 'B9');
    assert.match(detail(r, 'B9'), /same files, but the archive bytes differ/);
  });

  it('a rebuild packed from another commit, or missing a package', () => {
    rejected(verify(clone(), { rebuilt: rebuild(R) }), 'B9');
    rejected(verify(clone(), { rebuilt: rebuild(S, { manifests: [sources['@sqlorbit/core']] }) }), 'B9');
  });

  it('T06: substituted tarballs with the binding digests updated, but the old signature kept', () => {
    const bytes = tarballOf(sources['@sqlorbit/core'], { extra: '// changed\n' });
    rejected(verify(clone((d) => {
      const file = join(d, ...BINDING_PATH.split('/'));
      const b = JSON.parse(readFileSync(file, 'utf8'));
      b.packages[0].sha256 = sha256Of(bytes);
      b.packages[0].integrity = integrityOf(bytes);
      writeFileSync(file, serialize(b));
      commitAll(d, 'digests');
    }), { tarballs: substituted('t06') }), 'B1');
  });

  it('T15 and T17: re-signed digests of a tarball with another version, or an inexact internal pin', () => {
    for (const manifest of [{ ...sources['@sqlorbit/core'], version: '0.1.0-alpha.2' }, { ...sources['@sqlorbit/http'], dependencies: { '@sqlorbit/core': '^0.1.0-alpha.1' } }]) {
      const bytes = tarballOf(manifest);
      const file = tarballName(manifest.name);
      const dir = fresh('t15');
      cpSync(packed, dir, { recursive: true });
      writeFileSync(join(dir, file), bytes);
      const r = verify(resigned((b) => {
        const k = b.packages.find((p) => p.file === file);
        k.sha256 = sha256Of(bytes);
        k.integrity = integrityOf(bytes);
      }), { tarballs: dir });
      rejected(r, 'B8');
      assert.match(detail(r, 'B8'), /is at 0\.1\.0-alpha\.2|depends on @sqlorbit\/core@\^0\.1\.0-alpha\.1/);
    }
  });
});

describe('binding structure (B2, B3): re-signed by the key holder, still refused', () => {
  const cases = [
    ['T22: a path-traversal file name', (b) => { b.snapshot.files[0].path = '../outside'; }],
    ['T23: a duplicated path', (b) => { b.snapshot.files.splice(1, 0, { ...b.snapshot.files[1] }); }],
    ['unsorted paths', (b) => { b.snapshot.files.reverse(); }],
    ['a file inside release-binding/', (b) => { b.snapshot.files.push({ ...b.snapshot.files.at(-1), path: 'release-binding/x' }); }],
    ['a pending check recorded as passed', (b) => { b.pending[2].status = 'pass'; }],
    ['a pending check dropped', (b) => { b.pending.pop(); }],
    ['an unknown schema, or the schema before the privacy evidence', (b) => { b.schema = 'sqlorbit-release-binding/1'; }],
    ['no privacy evidence (a binding of schema 1)', (b) => { delete b.privacy; }],
    ['malformed privacy evidence', (b) => { b.privacy.reportSha256 = 'x'; }],
    ['privacy scanners without a status', (b) => { delete b.privacy.scanners[1].status; }],
    ['an extra field', (b) => { b.approved = true; }],
    ['changed limitations', (b) => { b.limitations = ['This release is independently audited.']; }],
    ['a version outside the alpha line', (b) => { b.version = '0.1.0'; }],
    ['the dist-tag latest', (b) => { b.tag = 'latest'; }],
    ['a malformed integrity value', (b) => { b.packages[0].integrity = 'sha1-abc'; }],
  ];
  for (const [title, edit] of cases) it(title, () => rejected(verify(resigned(edit)), 'B2'));

  it('the same content in another JSON layout (not canonical)', () => {
    rejected(verify(resigned(() => {}, { text: (b) => JSON.stringify(b) })), 'B2');
  });

  it('T16: the expected version differs from the bound one (rollback or wrong release)', () => {
    rejected(verify(clone(), { expectVersion: '0.1.0-alpha.2' }), 'B3');
  });
});

describe('what a signature cannot show (documented limitations)', () => {
  it('T26: a key holder who falsifies the private release commit passes public verification; only the private check (B10) finds it', () => {
    const dir = resigned((b) => { b.private.releaseCommit = 'c'.repeat(40); });
    const own = rebuild(git(dir, 'rev-parse', 'HEAD'));
    const r = verify(dir, { rebuilt: own });
    assert.equal(r.result, 'VERIFIED', 'a consistent statement by the key holder cannot be refuted without the private repository');
    assert.match(r.limitations[1], /signer's statement/);
    rejected(verify(dir, { rebuilt: own, privateRepo: priv, allowlist: ALLOWLIST }), 'B10');
    // The rebuild must come from the commit under verification: one packed from another commit is refused.
    rejected(verify(dir, { rebuilt }), 'B9');
  });

  it('the private check also refuses another allowlist and a changed policy digest', () => {
    rejected(verify(clone(), { privateRepo: priv, allowlist: Buffer.from(json({ exact: ['README.md'], prefixes: [], excludeRegex: [] })) }), 'B10');
    rejected(verify(resigned((b) => { b.private.policySha256 = '1'.repeat(64); }), { privateRepo: priv, allowlist: ALLOWLIST }), 'B10');
    rejected(verify(clone(), { privateRepo: priv }), 'B10');
  });
});

describe('binding creation (private side): missing or failed evidence and unsupported states are refused', () => {
  const base = () => ({ repo: priv, commit: R, version: VERSION, tag: 'alpha', allowlist: ALLOWLIST, preflightReport: Buffer.from(serialize(PASSING_REPORT)), privacyReport: PASSING_PRIVACY, tarballs: packed });
  const report = (change) => {
    const r = structuredClone(PASSING_REPORT);
    change(r);
    return Buffer.from(serialize(r));
  };
  const refused = (args, pattern) => assert.throws(() => createBinding({ ...base(), ...args }), pattern);

  /** A clone of the private fixture with `files` (path -> content, or null to delete) committed on top. */
  const variant = (files) => {
    const dir = fresh('variant');
    execFileSync('git', ['clone', '-q', priv, dir], { env: gitEnv() });
    for (const [path, content] of Object.entries(files)) {
      if (content === null) rmSync(join(dir, ...path.split('/')));
      else write(dir, path, content);
    }
    return { repo: dir, commit: commitAll(dir, 'variant') };
  };

  it('a public destination that is a CANDIDATE, a placeholder or not what the manifests name, and a file marked NOT READY (D-2, D-9)', () => {
    const candidate = variant({ [DESTINATION_PATH]: json({ ...FIXTURE_DESTINATION, status: 'CANDIDATE', verifiedOn: null }) });
    refused(candidate, /is a CANDIDATE: the owner has not verified that it exists and is public/);
    refused(variant({ [DESTINATION_PATH]: json({ ...FIXTURE_DESTINATION, url: 'https://github.com/fixture-owner/pending-repo' }) }), /url is a placeholder, not a destination/);
    refused(variant({ [DESTINATION_PATH]: json({ ...FIXTURE_DESTINATION, status: 'VERIFIED', verifiedOn: null }) }), /a VERIFIED destination needs verifiedOn/);
    refused(variant({ [DESTINATION_PATH]: '{"schema": ' }), /public-repository\.json is not valid JSON/);
    refused(variant({ [DESTINATION_PATH]: null }), /scripts\/release\/public-repository\.json is in allowlist\.files but not in the commit/);
    refused(variant({ 'packages/core/package.json': json({ ...sources['@sqlorbit/core'], homepage: 'https://github.com/fixture-owner/elsewhere#readme' }) }), /packages\/core\/package\.json: homepage is not the destination's/);
    refused(variant({ 'README.md': '# fixture\n\n**Status: NOT READY.** Not yet.\n' }), /README\.md is marked NOT READY: it may not be released/);
    // The verified fixture destination itself is accepted (the positive controls build their binding with it).
    assert.equal(createBinding(base()).schema, BINDING_SCHEMA);
    assert.equal(BINDING_SCHEMA, 'sqlorbit-release-binding/3');
  });

  it('a private preflight that failed, has problems, or is for another commit, tree, version or schema', () => {
    refused({ preflightReport: report((r) => { r.ok = false; r.problems = ['EBSA-001: no approval manifest']; }) }, /the private preflight did not pass/);
    refused({ preflightReport: report((r) => { r.problems = ['x']; }) }, /did not pass/);
    refused({ preflightReport: report((r) => { r.commit = 'd'.repeat(40); }) }, /report is for d{40}/);
    refused({ preflightReport: report((r) => { r.tree = 'e'.repeat(40); }) }, /names tree e{40}/);
    refused({ preflightReport: report((r) => { r.version = '0.1.0-alpha.9'; }) }, /is for 0\.1\.0-alpha\.9/);
    refused({ preflightReport: report((r) => { r.schema = 'other'; }) }, /is not sqlorbit-private-preflight\/2/);
    refused({ preflightReport: Buffer.from('not json') }, /not valid JSON/);
  });

  it('the command refuses without a report, and refuses a report written by a failed preflight', () => {
    const args = ['binding', '--repo', priv, '--commit', R, '--version', VERSION, '--tag', 'alpha', '--allowlist', join(work, 'allowlist.json'), '--privacy-report', privacyFile, '--tarballs', packed];
    const missing = cli([...args, '--out', fresh('x.json')]);
    assert.equal(missing.status, 1);
    assert.match(missing.out, /missing --preflight-report/);
    const failedReport = fresh('failed.json');
    writeFileSync(failedReport, report((r) => { r.ok = false; r.problems = ['blocked']; }));
    const out = fresh('y.json');
    const r = cli([...args, '--preflight-report', failedReport, '--out', out]);
    assert.equal(r.status, 1);
    assert.match(r.out, /no binding is made for a commit that failed it/);
    assert.equal(existsSync(out), false);
  });

  it('tarballs packed from another commit, without a toolchain record, not matching their manifest, or not the snapshot packages', () => {
    refused({ tarballs: packDir(fresh('p'), 'f'.repeat(40)) }, /packed from f{40}, not/);
    refused({ tarballs: packDir(fresh('p'), R, { toolchain: null }) }, /records no toolchain/);
    refused({ tarballs: packDir(fresh('p'), R, { manifests: [sources['@sqlorbit/core']] }) }, /are not exactly the snapshot's packages/);
    const tampered = packDir(fresh('p'), R);
    writeFileSync(join(tampered, tarballName('@sqlorbit/core')), tarballOf(sources['@sqlorbit/core'], { extra: '//\n' }));
    refused({ tarballs: tampered }, /does not match release-manifest\.json/);
    refused({ tarballs: fresh('empty') }, /no release-manifest\.json/);
  });

  it('unsupported release states: not the alpha line, another dist-tag, private or unpinned packages', () => {
    refused({ version: '0.1.0', preflightReport: report((r) => { r.version = '0.1.0'; }) }, /not X\.Y\.Z-alpha\.N/);
    refused({ tag: 'latest', preflightReport: report((r) => { r.tag = 'latest'; }) }, /dist-tag latest is not "alpha"/);
    refused({ tarballs: packDir(fresh('p'), R, { manifests: [{ ...sources['@sqlorbit/core'], private: true }, sources['@sqlorbit/http']] }) }, /@sqlorbit\/core is marked private/);
    refused({ tarballs: packDir(fresh('p'), R, { manifests: [sources['@sqlorbit/core'], { ...sources['@sqlorbit/http'], dependencies: { '@sqlorbit/core': '*' } }] }) }, /depends on @sqlorbit\/core@\*/);
  });

  it('a commit that is not there, or that carries a release binding', () => {
    refused({ commit: '9'.repeat(40) }, /is not a commit/);
    const withBinding = fresh('with-binding');
    execFileSync('git', ['clone', '-q', priv, withBinding], { env: gitEnv() });
    write(withBinding, 'release-binding/binding.json', '{}\n');
    const c = commitAll(withBinding, 'binding in the private commit');
    refused({ repo: withBinding, commit: c }, /must not carry a release binding/);
  });
});

describe('privacy evidence: no binding without a passing privacy gate, and no verification of a binding without one (B11, B12)', () => {
  const base = () => ({ repo: priv, commit: R, version: VERSION, tag: 'alpha', allowlist: ALLOWLIST, preflightReport: Buffer.from(serialize(PASSING_REPORT)), privacyReport: PASSING_PRIVACY, tarballs: packed });
  const refused = (args, pattern) => assert.throws(() => createBinding({ ...base(), ...args }), pattern);
  const edited = (change) => {
    const r = JSON.parse(PASSING_PRIVACY.toString('utf8'));
    change(r);
    return Buffer.from(serialize(r));
  };

  it('a privacy gate that has not run, or ran on something else, makes no binding', () => {
    refused({ privacyReport: undefined }, /no privacy report \(privacy\.mjs scan\): no binding is made for a snapshot whose privacy gate has not run/);
    refused({ privacyReport: Buffer.from('not json') }, /the privacy report is not valid JSON/);
    refused({ privacyReport: edited((r) => { r.schema = 'other'; }) }, /is not sqlorbit-privacy-report\/1/);
    refused({ privacyReport: Buffer.from(JSON.stringify(JSON.parse(PASSING_PRIVACY.toString()))) }, /not in the canonical form/);
    refused({ privacyReport: edited((r) => { r.releaseCommit = 'a'.repeat(40); }) }, /the privacy report is for a{40}/);
    refused({ privacyReport: edited((r) => { r.snapshot.tree = 'b'.repeat(40); }) }, /scanned the snapshot tree b{40}/);
    refused({ privacyReport: edited((r) => { r.allowlistSha256 = 'c'.repeat(64); }) }, /made with another allowlist/);
    refused({ privacyReport: edited((r) => { r.tarballs = null; }) }, /did not scan these tarballs/);
    refused({ privacyReport: edited((r) => { r.references = null; }) }, /names no private reference file/);
  });

  it('a gate that blocked, refused or did not complete makes no binding, from the gate itself and by its command', () => {
    // Real runs of the gate: without the fixture exceptions it blocks; with a missing scanner it is incomplete.
    const blocked = runPrivacyGate({ repo: priv, commit: R, snapshot: plainSnapshot, allowlist: ALLOWLIST, tarballs: packed, references: PRIVACY_REFERENCES, scanners: fakeScanners(), local: { host: '', account: '' } });
    assert.equal(blocked.report.result, 'BLOCKED');
    refused({ privacyReport: Buffer.from(serialize(blocked.report)) }, /the privacy gate did not pass \(result "BLOCKED"\).*open finding/);
    const incomplete = privacyFor({ scanners: fakeScanners({ gitleaks: { missing: 'gitleaks was not found' } }) });
    assert.equal(incomplete.report.result, 'INCOMPLETE');
    refused({ privacyReport: Buffer.from(serialize(incomplete.report)) }, /did not pass \(result "INCOMPLETE"\).*scanner gitleaks is missing, not completed: missing scanner evidence is never a pass/);
    const notRun = privacyFor({ scanners: 'none' });
    refused({ privacyReport: Buffer.from(serialize(notRun.report)) }, /scanner gitleaks is not-run.*scanner trufflehog is not-run/);
    const refusedRun = privacyFor({ snapshot: snap });
    assert.equal(refusedRun.report.result, 'REFUSED', 'a checkout with history is not a snapshot export');
    refused({ privacyReport: Buffer.from(serialize(refusedRun.report)) }, /did not pass \(result "REFUSED"\).*records problems/);
    // A report edited to say PASS still refuses: its scanners, findings and summary must agree.
    refused({ privacyReport: edited((r) => { r.scanners = r.scanners.filter((s) => s.name !== 'trufflehog'); }) }, /must list exactly the scanners gate, gitleaks, trufflehog/);
    refused({ privacyReport: edited((r) => { r.findings[0].exception = null; }) }, /1 open finding\(s\)/);
    refused({ privacyReport: edited((r) => { r.exceptions.stale = ['E-999']; }) }, /stale or malformed exceptions/);
    const out = fresh('b.json');
    const failedFile = fresh('privacy-blocked.json');
    writeFileSync(failedFile, serialize(blocked.report));
    const cmd = cli(['binding', '--repo', priv, '--commit', R, '--version', VERSION, '--tag', 'alpha', '--allowlist', join(work, 'allowlist.json'), '--preflight-report', reportFile, '--privacy-report', failedFile, '--tarballs', packed, '--out', out]);
    assert.equal(cmd.status, 1);
    assert.match(cmd.out, /the privacy gate did not pass/);
    assert.equal(existsSync(out), false);
    const missing = cli(['binding', '--repo', priv, '--commit', R, '--version', VERSION, '--tag', 'alpha', '--allowlist', join(work, 'allowlist.json'), '--preflight-report', reportFile, '--tarballs', packed, '--out', out]);
    assert.match(missing.out, /missing --privacy-report/);
  });

  it('the bound evidence must be a PASS of every mandatory scanner for exactly the bound snapshot and tarballs (B11)', () => {
    const cases = [
      [(b) => { b.privacy.result = 'BLOCKED'; }, /the bound privacy result is BLOCKED/],
      [(b) => { b.privacy.result = 'INCOMPLETE'; b.privacy.scanners[2].status = 'missing'; }, /trufflehog is missing: missing scanner evidence is not a pass/],
      [(b) => { b.privacy.scanners.pop(); }, /the bound scanners are gate, gitleaks, not gate, gitleaks, trufflehog/],
      [(b) => { b.privacy.findings.open = 2; }, /2 open finding/],
      [(b) => { b.privacy.exceptionsSha256 = null; }, /excepted without an exception file/],
      [(b) => { b.privacy.snapshotTree = 'd'.repeat(40); }, /scanned the snapshot tree d{40}, not the bound/],
      [(b) => { b.privacy.releaseManifestSha256 = 'e'.repeat(64); }, /scanned other tarballs than the bound ones/],
    ];
    for (const [edit, pattern] of cases) {
      const r = verify(resigned(edit));
      rejected(r, 'B11');
      assert.match(detail(r, 'B11'), pattern);
    }
    const ok = verify(clone());
    assert.equal(ok.checks.find((c) => c.id === 'B11').state, 'PASS');
    assert.match(detail(ok, 'B11'), /^PASS \(gate sqlorbit-public-privacy-gate\/1, gitleaks gitleaks-fixture, trufflehog trufflehog-fixture\)/);
  });

  it('with the private privacy report, B12 checks that it is the bound one and is evidence for this binding', () => {
    const r = verify(clone(), { rebuilt, privacyReport: PASSING_PRIVACY });
    assert.equal(r.result, 'VERIFIED');
    assert.equal(r.checks.find((c) => c.id === 'B12').state, 'PASS');
    rejected(verify(clone(), { privacyReport: edited((x) => { x.gate = 'other'; }) }), 'B12');
    const forged = edited((x) => { x.result = 'BLOCKED'; });
    const dir = resigned((b) => { b.privacy.reportSha256 = sha256Of(forged); });
    const f = verify(dir, { privacyReport: forged });
    rejected(f, 'B12');
    assert.match(detail(f, 'B12'), /the privacy gate did not pass/);
    assert.equal(JSON.parse(PASSING_PRIVACY.toString()).schema, PRIVACY_REPORT_SCHEMA);
  });
});

describe('snapshot selection', () => {
  it('refuses a self-hosted workflow, a symbolic link, unknown allowlist keys and an empty selection', () => {
    // Schema 3 (the allowlist pins its file list): each case is the fixture allowlist with the fields shown replaced.
    const select = (over, repo = priv, commit = R) => selectSnapshot({ repo, commit, allowlist: allowlistOf(over) });
    const PACKAGES_ONLY = { exact: [], prefixes: ['packages/'], required: [] };
    // A workflow on a self-hosted runner under a name that does not say so: refused by its content.
    const nightly = fresh('nightly');
    execFileSync('git', ['clone', '-q', priv, nightly], { env: gitEnv() });
    write(nightly, '.github/workflows/nightly.yml', 'jobs:\n  test:\n    runs-on: [self-hosted, Linux]\n');
    const N = commitAll(nightly, 'a self-hosted workflow under another name');
    assert.throws(() => select({ exact: ['.github/workflows/nightly.yml', 'README.md'], files: sorted([...BASE_ALLOWLIST.files.filter((f) => f !== '.github/workflows/ci.yml'), '.github/workflows/nightly.yml']) }, nightly, N), /runs on a self-hosted runner; it must not be published/);
    assert.throws(() => select({ exact: [], prefixes: ['packages/'], excludeRegex: [], excludeRegexIfOwnerChoosesD15b: ['x'] }), /unrecognized allowlist key\(s\): excludeRegexIfOwnerChoosesD15b/);
    assert.throws(() => select({ exact: ['no-such-file'], prefixes: [], required: [], packages: [], files: [] }), /selects no file/);
    assert.throws(() => select({ exact: [], prefixes: [], excludeRegex: [] }), /selects nothing/);
    assert.deepEqual(select({ ...PACKAGES_ONLY, excludeRegex: ['^packages/[^/]+/index\\.js$'], files: ['packages/core/package.json', 'packages/http/package.json'] }).files.map((f) => f.path), ['packages/core/package.json', 'packages/http/package.json']);

    const withLink = fresh('link');
    execFileSync('git', ['clone', '-q', priv, withLink], { env: gitEnv() });
    const blob = execFileSync('git', ['-C', withLink, 'hash-object', '-w', '--stdin'], { input: 'README.md', encoding: 'utf8', env: gitEnv() }).trim();
    git(withLink, 'update-index', '--add', '--cacheinfo', `120000,${blob},packages/core/link`);
    git(withLink, 'commit', '-q', '-m', 'symlink');
    const linked = sorted([...BASE_ALLOWLIST.files.filter((f) => f.startsWith('packages/')), 'packages/core/link']);
    assert.throws(() => select({ ...PACKAGES_ONLY, excludeRegex: [], files: linked }, withLink, git(withLink, 'rev-parse', 'HEAD')), /packages\/core\/link is a blob with mode 120000/);
  });

  it('export refuses a directory that is not empty', () => {
    const dir = fresh('nonempty');
    write(dir, 'x', 'x');
    const { files, blobs } = selectSnapshot({ repo: priv, commit: R, allowlist: ALLOWLIST });
    assert.throws(() => exportSnapshot({ files, blobs, out: dir }), /exists and is not empty/);
  });

  it('reads pack output exactly: an unlisted tarball is refused', () => {
    const dir = packDir(fresh('p'), R);
    writeFileSync(join(dir, 'stray.tgz'), 'x');
    assert.throws(() => readPackOutput(dir), /stray\.tgz is not listed/);
  });
});

describe('snapshot allowlist (schema 3): every unsafe, ambiguous or unexpected selection is refused', () => {
  const select = (over, repo = priv, commit = R) => selectSnapshot({ repo, commit, allowlist: allowlistOf(over) });
  /** A clone of the private fixture repository with `files` (path -> content, or null to delete) committed on top. */
  const changed = (files) => {
    const dir = fresh('changed');
    execFileSync('git', ['clone', '-q', priv, dir], { env: gitEnv() });
    for (const [path, content] of Object.entries(files)) {
      if (content === null) rmSync(join(dir, ...path.split('/')));
      else write(dir, path, content);
    }
    return { repo: dir, commit: commitAll(dir, 'changed') };
  };
  const pin = (...extra) => sorted([...BASE_ALLOWLIST.files, ...extra]);

  it('positive control: the fixture allowlist selects exactly its pinned files, and the export passes the directory check', () => {
    const { files, blobs } = select({});
    assert.deepEqual(files.map((f) => f.path), BASE_ALLOWLIST.files);
    const out = fresh('export');
    exportSnapshot({ files, blobs, out });
    assert.deepEqual(snapshotDirectoryProblems({ dir: out, files, allowlist: ALLOWLIST }), []);
    const r = cli(['check', '--repo', priv, '--commit', R, '--allowlist', join(work, 'allowlist.json'), '--snapshot', out]);
    assert.equal(r.status, 0, r.out);
    assert.match(r.out, /RESULT: 11 files, each equal to its blob/);
  });

  it('a selected self-hosted workflow: by name, through a prefix, pinned in files, or by its runner under another name', () => {
    assert.throws(() => select({ exact: ['.github/workflows/self-hosted-linux.yml', 'README.md'] }), /conflicting: \.github\/workflows\/self-hosted-linux\.yml is in allowlist\.exact, but it is a self-hosted workflow and is never published/);
    assert.throws(() => select({ exact: ['README.md'], prefixes: ['.github/workflows/', 'packages/', 'scripts/'] }), /\.github\/workflows\/self-hosted-linux\.yml is a self-hosted workflow: it is never published, and the allowlist must exclude it explicitly/);
    assert.throws(() => select({ files: pin('.github/workflows/self-hosted-linux.yml') }), /conflicting: \.github\/workflows\/self-hosted-linux\.yml is in allowlist\.files, but it is a self-hosted workflow/);
    // Excluded explicitly, the prefix is accepted, and the workflow is not in the selection.
    const ok = select({ exact: ['README.md'], prefixes: ['.github/workflows/', 'packages/', 'scripts/'], excludeRegex: ['^\\.github/workflows/self-hosted-[a-z0-9-]+\\.yml$', EBSA_EXCLUDE] });
    assert.ok(!ok.files.some((f) => f.path.includes('self-hosted')));
    const { repo, commit } = changed({ '.github/workflows/nightly.yml': 'jobs:\n  test:\n    runs-on: [self-hosted, Linux]\n' });
    assert.throws(() => select({ exact: ['README.md'], prefixes: ['.github/workflows/', 'packages/', 'scripts/'], excludeRegex: ['^\\.github/workflows/self-hosted-[a-z0-9-]+\\.yml$', EBSA_EXCLUDE], files: pin('.github/workflows/nightly.yml') }, repo, commit), /\.github\/workflows\/nightly\.yml runs on a self-hosted runner; it must not be published/);
  });

  it('a missing required source file, exact path or listed package', () => {
    assert.throws(() => select({ exact: ['.github/workflows/ci.yml', 'LICENSE', 'README.md'] }), /allowlist\.exact names LICENSE, which is not in the commit/);
    assert.throws(() => select({ required: ['README.md', 'scripts/release/lib.mjs', 'tsconfig.base.json'], files: pin('tsconfig.base.json') }), /required build file tsconfig\.base\.json is not in the commit/);
    const { repo, commit } = changed({ 'scripts/release/lib.mjs': null });
    assert.throws(() => select({}, repo, commit), /required build file scripts\/release\/lib\.mjs is not in the commit/);
    assert.throws(() => select({}, repo, commit), /scripts\/release\/lib\.mjs is in allowlist\.files but not in the commit/);
  });

  it('a private-only test file: through a prefix, by name, or pinned; never published even when the rules miss it', () => {
    const { repo, commit } = changed({ 'tests/release/real.private.test.mjs': '// reads a private text\n', 'tests/release/public.test.mjs': '// synthetic\n' });
    const withTests = { prefixes: ['packages/', 'scripts/', 'tests/'], files: pin('tests/release/public.test.mjs') };
    assert.throws(() => select(withTests, repo, commit), /tests\/release\/real\.private\.test\.mjs is a private-only file \(\*\.private\.\*\): it is never published, and the allowlist must exclude it explicitly/);
    assert.throws(() => select({ exact: ['.github/workflows/ci.yml', 'README.md', 'tests/release/real.private.test.mjs'] }, repo, commit), /conflicting: tests\/release\/real\.private\.test\.mjs is in allowlist\.exact, but it is a private-only file/);
    assert.throws(() => select({ ...withTests, files: pin('tests/release/public.test.mjs', 'tests/release/real.private.test.mjs') }, repo, commit), /is in allowlist\.files, but it is a private-only file/);
    const ok = select({ ...withTests, excludeRegex: [EBSA_EXCLUDE, '^tests/(?:[^/]+/)*[^/]+\\.private\\.[^/]+$'] }, repo, commit);
    assert.deepEqual(ok.files.map((f) => f.path), pin('tests/release/public.test.mjs'));
    // A never-published document: by name, inside a prefix, or under a never-published directory.
    assert.throws(() => select({ exact: ['.github/workflows/ci.yml', 'EBSA-001.md', 'README.md'] }), /conflicting: EBSA-001\.md is in allowlist\.exact and in allowlist\.neverPublished/);
    assert.throws(() => select({ prefixes: ['docs/security-verification/', 'packages/', 'scripts/'] }), /conflicting: the prefix docs\/security-verification\/ lies inside docs\/, which is never published/);
    const notes = changed({ 'scripts/internal-notes.md': 'private notes\n' });
    assert.throws(() => select({ neverPublished: sorted([...BASE_ALLOWLIST.neverPublished, 'scripts/internal-notes.md']), files: pin('scripts/internal-notes.md') }, notes.repo, notes.commit), /conflicting: scripts\/internal-notes\.md is in allowlist\.files and in allowlist\.neverPublished/);
    assert.throws(() => select({ neverPublished: sorted([...BASE_ALLOWLIST.neverPublished, 'scripts/internal-notes.md']) }, notes.repo, notes.commit), /scripts\/internal-notes\.md is selected, but allowlist\.neverPublished lists scripts\/internal-notes\.md/);
  });

  it('an unsafe relative path, in every list', () => {
    // A drive-letter path, built at run time: a synthetic case, so that no drive path stands in a published file.
    const driveLetter = ['C:', 'README.md'].join('/');
    const unsafe = ['../README.md', '/README.md', driveLetter, 'packages//core/index.js', './README.md', 'packages/./core', 'packages\\core\\index.js', 'docs/..', 'README.md\u0000'];
    for (const bad of unsafe) {
      for (const key of ['exact', 'required', 'files']) assert.throws(() => select({ [key]: [bad] }), /is not a safe relative path|control character/, `${key}: ${JSON.stringify(bad)}`);
      assert.throws(() => select({ prefixes: [`${bad}/`] }), /is not a safe relative path|control character/, `prefixes: ${JSON.stringify(bad)}`);
      assert.throws(() => select({ neverPublished: [bad] }), /is not a safe relative path|control character/, `neverPublished: ${JSON.stringify(bad)}`);
    }
    assert.throws(() => select({ exact: ['packages/*.json'] }), /contains a glob character; entries are literal paths/);
    assert.throws(() => select({ files: [' README.md'] }), /leading or trailing white space/);
    assert.throws(() => select({ prefixes: ['packages', 'scripts/'] }), /allowlist\.prefixes entry "packages" must end with "\/"/);
    assert.throws(() => select({ exact: ['README.md/'] }), /allowlist\.exact entry "README\.md\/" must not end with "\/"/);
    assert.throws(() => select({ packages: ['packages/core/index.js'] }), /packages\/core\/index\.js is not a packages\/<name>\/package\.json manifest/);
  });

  it('duplicate, unordered, ambiguous, conflicting or stale entries', () => {
    assert.throws(() => select({ exact: ['.github/workflows/ci.yml', 'README.md', 'README.md'] }), /allowlist\.exact lists "README\.md" more than once/);
    assert.throws(() => select({ files: pin('README.md') }), /allowlist\.files lists "README\.md" more than once/);
    assert.throws(() => select({ excludeRegex: ['^x$', '^x$'] }), /allowlist\.excludeRegex lists "\^x\$" more than once/);
    assert.throws(() => select({ exact: ['README.md', '.github/workflows/ci.yml'] }), /allowlist\.exact is not sorted by byte order/);
    assert.throws(() => select({ files: [...BASE_ALLOWLIST.files].reverse() }), /allowlist\.files is not sorted by byte order/);
    assert.throws(() => select({ files: pin('readme.md') }), /allowlist\.files has paths that differ only in case \(readme\.md\)/);
    assert.throws(() => select({ exact: ['.github/workflows/ci.yml', 'README.md', 'packages/core/index.js'] }), /ambiguous: packages\/core\/index\.js is selected both by allowlist\.exact and by the prefix packages\//);
    assert.throws(() => select({ prefixes: ['packages/', 'packages/core/', 'scripts/'] }), /ambiguous: the prefix packages\/core\/ lies inside the prefix packages\//);
    assert.throws(() => select({ excludeRegex: ['^README\\.md$'] }), /conflicting: README\.md is in allowlist\.exact and excluded by \^README\\\.md\$/);
    assert.throws(() => select({ excludeRegex: ['index\\.js$'] }), /pattern index\\\.js\$ must be anchored with \^ and \$/);
    assert.throws(() => select({ excludeRegex: ['^(unclosed$'] }), /allowlist\.excludeRegex has an invalid pattern/);
    assert.throws(() => select({ excludeRegex: ['^packages/none/.*$'] }), /allowlist\.excludeRegex \^packages\/none\/\.\*\$ excludes nothing: a stale or mistyped rule/);
    assert.throws(() => select({ prefixes: ['examples/', 'packages/', 'scripts/'] }), /allowlist\.prefixes examples\/ selects no file of the commit/);
    assert.throws(() => select({ required: ['README.md', 'scripts/release/lib.mjs', 'tsconfig.json'] }), /allowlist\.required entry tsconfig\.json is not in allowlist\.files/);
  });

  it('an unsupported or missing allowlist key, another schema, or the P2 proposal as written', () => {
    assert.throws(() => select({ privacyGate: { blocking: true } }), /unrecognized allowlist key\(s\): privacyGate/);
    assert.throws(() => select({ schema: 'sqlorbit-snapshot-allowlist/2' }), /allowlist\.schema must be "sqlorbit-snapshot-allowlist\/3"/);
    assert.throws(() => select({ substitutes: undefined }), /allowlist\.substitutes must be an array of \{ "path", "source" \} objects/);
    assert.throws(() => select({ schema: undefined }), /allowlist\.schema must be/);
    assert.throws(() => select({ files: undefined }), /allowlist\.files must be an array of non-empty strings/);
    assert.throws(() => select({ required: 'README.md' }), /allowlist\.required must be an array of non-empty strings/);
    assert.throws(() => select({ status: 1 }), /allowlist\.status must be a string/);
    const p2 = {
      status: 'PROPOSAL', name: 'P2', rule: 'x', exact: ['README.md'], prefixes: ['packages/'], excludeRegex: [],
      excludeRegexIfOwnerChoosesD15b: ['^\\.github/workflows/self-hosted-[a-z0-9-]+\\.yml$'], neverPublished: ['docs/'], privacyGate: { blocking: true },
    };
    assert.throws(() => selectSnapshot({ repo: priv, commit: R, allowlist: Buffer.from(json(p2)) }), /unrecognized allowlist key\(s\): excludeRegexIfOwnerChoosesD15b, privacyGate/);
    assert.throws(() => selectSnapshot({ repo: priv, commit: R, allowlist: Buffer.from('{"schema": ') }), /not valid JSON/);
    assert.throws(() => selectSnapshot({ repo: priv, commit: R, allowlist: Buffer.from('[]') }), /must be a JSON object/);
  });

  it('a substitute: the path is published with its public variant\'s blob, the private file and the variant under its own name never', () => {
    const sec = changed({ 'SECURITY.md': 'private: the operational channel of the fixture\n', 'SECURITY.public.md': '# public fixture\n' });
    const over = { exact: ['.github/workflows/ci.yml', 'README.md', 'SECURITY.md'], files: pin('SECURITY.md'), substitutes: [{ path: 'SECURITY.md', source: 'SECURITY.public.md' }] };
    const { files, blobs } = select(over, sec.repo, sec.commit);
    const published = files.find((x) => x.path === 'SECURITY.md');
    assert.equal(published.blob, git(sec.repo, 'rev-parse', `${sec.commit}:SECURITY.public.md`));
    assert.equal(blobs.get(published.blob).toString('utf8'), '# public fixture\n');
    assert.ok(!files.some((x) => x.path === 'SECURITY.public.md'));
    const out = fresh('substitute-export');
    exportSnapshot({ files, blobs, out });
    assert.equal(readFileSync(join(out, 'SECURITY.md'), 'utf8'), '# public fixture\n');
    assert.equal(existsSync(join(out, 'SECURITY.public.md')), false);
    assert.deepEqual(snapshotDirectoryProblems({ dir: out, files, allowlist: allowlistOf(over) }), []);
    // Without the substitute the same rules publish the private file: the substitution is stated, never implied.
    assert.equal(select({ ...over, substitutes: [] }, sec.repo, sec.commit).files.find((x) => x.path === 'SECURITY.md').blob, git(sec.repo, 'rev-parse', `${sec.commit}:SECURITY.md`));
    const sub = over.substitutes[0];
    assert.throws(() => select({ ...over, substitutes: [{ path: 'SECURITY.md', source: 'OTHER.md' }] }, sec.repo, sec.commit), /source for SECURITY\.md must be its public variant SECURITY\.public\.md/);
    assert.throws(() => select({ ...over, substitutes: [{ path: 'SECURITY.md' }] }, sec.repo, sec.commit), /must be an array of \{ "path", "source" \} objects/);
    assert.throws(() => select({ ...over, substitutes: [sub, sub] }, sec.repo, sec.commit), /allowlist\.substitutes names SECURITY\.md more than once/);
    assert.throws(() => select({ ...over, substitutes: [{ path: 'README.md', source: 'README.public.md' }] }, sec.repo, sec.commit), /the substitute README\.public\.md for README\.md is not in the commit/);
    assert.throws(() => select({ ...over, substitutes: [{ path: 'packages/core/index.js', source: 'packages/core/index.public.js' }] }, sec.repo, sec.commit), /path packages\/core\/index\.js must be in allowlist\.exact and allowlist\.files/);
    assert.throws(() => select({ ...over, exact: ['.github/workflows/ci.yml', 'README.md', 'SECURITY.md', 'SECURITY.public.md'], files: pin('SECURITY.md', 'SECURITY.public.md') }, sec.repo, sec.commit), /source SECURITY\.public\.md is itself selected: it would be published twice/);
    assert.throws(() => select({ ...over, substitutes: [{ path: 'SECURITY.md', source: '../SECURITY.public.md' }] }, sec.repo, sec.commit), /is not a safe relative path/);
  });

  it('an unexpected package manifest, or a listed one that is missing', () => {
    const { repo, commit } = changed({ 'packages/extra/package.json': json({ name: '@sqlorbit/extra', version: VERSION }) });
    assert.throws(() => select({ files: pin('packages/extra/package.json') }, repo, commit), /unexpected package manifest packages\/extra\/package\.json: it is not in allowlist\.packages/);
    assert.throws(() => select({}, repo, commit), /unexpected package manifest packages\/extra\/package\.json/);
    assert.throws(() => select({ packages: sorted([...BASE_ALLOWLIST.packages, 'packages/ghost/package.json']), files: pin('packages/ghost/package.json') }), /package manifest packages\/ghost\/package\.json is not in the commit/);
    assert.throws(() => select({ packages: ['packages/core/package.json'] }), /unexpected package manifest packages\/http\/package\.json/);
  });

  it('an unexpected file set: a new file the pin does not list, or a pinned file the rules do not select', () => {
    const { repo, commit } = changed({ 'packages/core/extra.js': '// new\n' });
    assert.throws(() => select({}, repo, commit), /unexpected file packages\/core\/extra\.js: selected by the rules but not in allowlist\.files/);
    assert.throws(() => select({ files: pin('packages/core/gone.js') }), /packages\/core\/gone\.js is in allowlist\.files but not in the commit/);
    assert.throws(() => select({ files: pin('private/notes.md') }), /conflicting: private\/notes\.md is in allowlist\.files and in allowlist\.neverPublished/);
    // --rules-only shows the new set for review and says it is not approved; without it the command fails.
    const file = fresh('allowlist.json');
    writeFileSync(file, ALLOWLIST);
    const plain = cli(['select', '--repo', repo, '--commit', commit, '--allowlist', file]);
    assert.equal(plain.status, 1);
    assert.match(plain.out, /unexpected file packages\/core\/extra\.js/);
    const review = cli(['select', '--repo', repo, '--commit', commit, '--allowlist', file, '--rules-only']);
    assert.equal(review.status, 0, review.out);
    assert.match(review.out, /^packages\/core\/extra\.js$/m);
    assert.match(review.out, /12 files of [0-9a-f]{40}, file list sha256 [0-9a-f]{64}, snapshot tree [0-9a-f]{40} \(rules only: allowlist\.files not compared; NOT an approved file set\)/);
  });

  it('a snapshot missing required build files: refused at selection, at export, and in an exported directory', () => {
    assert.throws(() => select({ excludeRegex: ['^scripts/release/lib\\.mjs$'] }), /required build file scripts\/release\/lib\.mjs is not selected/);
    assert.throws(() => select({ excludeRegex: ['^scripts/release/lib\\.mjs$'], files: BASE_ALLOWLIST.files.filter((f) => f !== 'scripts/release/lib.mjs') }), /allowlist\.required entry scripts\/release\/lib\.mjs is not in allowlist\.files/);
    const out = fresh('refused-export');
    const r = cli(['export', '--repo', priv, '--commit', R, '--allowlist', (() => { const f = fresh('a.json'); writeFileSync(f, allowlistOf({ required: [...BASE_ALLOWLIST.required, 'tsconfig.base.json'].sort(byteOrder), files: pin('tsconfig.base.json') })); return f; })(), '--out', out]);
    assert.equal(r.status, 1);
    assert.match(r.out, /required build file tsconfig\.base\.json is not in the commit/);
    assert.equal(existsSync(out), false, 'nothing is written');

    const { files, blobs } = select({});
    const exported = () => {
      const dir = fresh('exported');
      exportSnapshot({ files, blobs, out: dir });
      return dir;
    };
    const missing = exported();
    rmSync(join(missing, 'scripts', 'release', 'lib.mjs'));
    rmSync(join(missing, 'packages', 'http', 'package.json'));
    const p = snapshotDirectoryProblems({ dir: missing, files, allowlist: ALLOWLIST });
    for (const x of ['missing scripts/release/lib.mjs', 'required build file scripts/release/lib.mjs is missing', 'package manifest packages/http/package.json is missing']) assert.ok(p.includes(x), `${x}: ${p.join('; ')}`);
    const tampered = exported();
    write(tampered, 'README.md', '# changed\n');
    write(tampered, 'packages/extra/package.json', '{}\n');
    write(tampered, 'EBSA-001.md', 'a private document\n');
    const q = snapshotDirectoryProblems({ dir: tampered, files, allowlist: ALLOWLIST });
    for (const x of [/^README\.md differs from its blob/, /^unexpected file packages\/extra\/package\.json$/, /^unexpected package manifest packages\/extra\/package\.json$/, /^unexpected file EBSA-001\.md$/]) assert.ok(q.some((y) => x.test(y)), `${x}: ${q.join('; ')}`);
    const c = cli(['check', '--repo', priv, '--commit', R, '--allowlist', join(work, 'allowlist.json'), '--snapshot', tampered]);
    assert.equal(c.status, 1);
    assert.match(c.out, /RESULT: REJECTED/);
  });
});

describe('release.mjs: private preflight, public preflight and the publication refusal', () => {
  const plainEnv = (extra = {}) => {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^(npm_|NPM_|NODE_AUTH_TOKEN$|ACTIONS_|GITHUB_|SQLORBIT_)/i.test(k)) env[k] = v;
    return { ...env, ...extra };
  };
  const release = (script, args, env) => {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const confirm = (commit) => `publish @sqlorbit ${VERSION} from ${commit}`;
  const privateArgs = (commit, report) => ['preflight', '--private', '--report', report, '--version', VERSION, '--tag', 'alpha', '--commit', commit, '--confirm', confirm(commit)];

  it('the private preflight needs --report, a commit that exists, and a clean checkout of it', () => {
    const script = join(priv, 'scripts', 'release', 'release.mjs');
    assert.match(release(script, ['preflight', '--private', '--version', VERSION, '--tag', 'alpha', '--commit', R, '--confirm', confirm(R)], plainEnv()).out, /needs --report FILE/);
    const missing = release(script, privateArgs('9'.repeat(40), fresh('r.json')), plainEnv());
    assert.match(missing.out, /9{40} is not a commit in this repository/);
    const dirtyRepo = fresh('dirty');
    execFileSync('git', ['clone', '-q', priv, dirtyRepo], { env: gitEnv() });
    write(dirtyRepo, 'untracked.txt', 'x\n');
    const dirty = release(join(dirtyRepo, 'scripts', 'release', 'release.mjs'), privateArgs(R, fresh('r.json')), plainEnv());
    assert.equal(dirty.status, 1);
    assert.match(dirty.out, /the working tree is not clean \(1 changed or untracked path/);
  });

  it('the private preflight refuses a checkout that carries a release binding', () => {
    const r = release(join(snap, 'scripts', 'release', 'release.mjs'), privateArgs(S, fresh('r.json')), plainEnv());
    assert.equal(r.status, 1);
    assert.match(r.out, /preflight --private runs on the private release commit, which must not carry release-binding\/binding\.json/);
  });

  it('in the public release repository the preflight verifies the binding, without private history or EBSA-001 evidence', () => {
    const dir = clone();
    const script = join(dir, 'scripts', 'release', 'release.mjs');
    const args = ['preflight', '--version', VERSION, '--tag', 'alpha', '--commit', S, '--confirm', confirm(S)];
    const ok = release(script, args, plainEnv({ SQLORBIT_RELEASE_TEST: '1', SQLORBIT_EBSA_OWNER_SIGNERS: signers }));
    assert.equal(ok.status, 0, ok.out);
    assert.match(ok.out, /preflight: passed/);
    assert.match(ok.out, /release binding B1 PASS/);
    assert.doesNotMatch(ok.out, /EBSA-001: /);
    assert.doesNotMatch(ok.out, /attested by the owner, not verifiable by this tool/);
    assert.ok(ok.out.includes(`assurance limitation: ${LIMITATIONS.at(-1)}`), 'the authorization statement is reported as the signer\'s, not independent review');
    for (const p of PENDING_CHECKS) assert.match(ok.out, new RegExp(`pending, not verified by this preflight: ${p.id}: `), p.id);
    assert.ok(ok.out.includes(`assurance limitation: ${LIMITATIONS[0]}`));

    const unsigned = release(script, args, plainEnv({ SQLORBIT_RELEASE_TEST: '1' }));
    assert.equal(unsigned.status, 1);
    assert.match(unsigned.out, /blocked: release binding B1: .*no allowed signers configured/);
    write(dir, 'packages/core/index.js', 'tampered\n');
    const tampered = release(script, args, plainEnv({ SQLORBIT_RELEASE_TEST: '1', SQLORBIT_EBSA_OWNER_SIGNERS: signers }));
    assert.equal(tampered.status, 1);
    assert.match(tampered.out, /blocked: release binding B6: .*modified on disk packages\/core\/index\.js/);
  });

  it('the public preflight refuses a binding whose privacy evidence is missing, failed or incomplete', () => {
    for (const [edit, pattern] of [
      [(b) => { b.privacy.result = 'BLOCKED'; b.privacy.findings.open = 1; }, /blocked: release binding B11: .*the bound privacy result is BLOCKED.*1 open finding/],
      [(b) => { b.privacy.result = 'INCOMPLETE'; b.privacy.scanners[1].status = 'missing'; }, /blocked: release binding B11: .*gitleaks is missing: missing scanner evidence is not a pass/],
      [(b) => { delete b.privacy; }, /blocked: release binding B2: .*must have exactly the fields schema, version, tag, private, snapshot, packages, build, privacy, pending, limitations/],
    ]) {
      const dir = resigned(edit);
      const head = git(dir, 'rev-parse', 'HEAD');
      const args = ['preflight', '--version', VERSION, '--tag', 'alpha', '--commit', head, '--confirm', confirm(head)];
      const r = release(join(dir, 'scripts', 'release', 'release.mjs'), args, plainEnv({ SQLORBIT_RELEASE_TEST: '1', SQLORBIT_EBSA_OWNER_SIGNERS: signers }));
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, pattern);
      assert.match(r.out, /nothing may be published/);
    }
  });

  it('outside test mode the public preflight still requires a public repository and CI on the published commit', () => {
    const r = release(join(clone(), 'scripts', 'release', 'release.mjs'), ['preflight', '--version', VERSION, '--tag', 'alpha', '--commit', S, '--confirm', confirm(S)], plainEnv({ SQLORBIT_EBSA_OWNER_SIGNERS: signers }));
    assert.equal(r.status, 1);
    assert.match(r.out, /blocked: the repository is of unknown visibility: npm provenance \(G10\) needs a public repository/);
    assert.match(r.out, /blocked: CI status not checked \(--check-ci\) \(G13\)/);
    assert.match(r.out, /blocked: this repository \(unknown\) is not the public destination fixture-owner\/fixture-public/);
  });

  it('the public preflight refuses a CANDIDATE public destination (D-2)', () => {
    const dir = clone();
    write(dir, DESTINATION_PATH, json({ ...FIXTURE_DESTINATION, status: 'CANDIDATE', verifiedOn: null }));
    const r = release(join(dir, 'scripts', 'release', 'release.mjs'), ['preflight', '--version', VERSION, '--tag', 'alpha', '--commit', S, '--confirm', confirm(S)], plainEnv({ SQLORBIT_RELEASE_TEST: '1', SQLORBIT_EBSA_OWNER_SIGNERS: signers }));
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /blocked: the public destination in scripts\/release\/public-repository\.json is a CANDIDATE/);
  });

  it('publishing from a release binding is refused in every mode: while disabled before anything is read, once enabled unless the binding verifies', async () => {
    const script = join(clone(), 'scripts', 'release', 'release.mjs'), { SPLIT_PUBLICATION_ENABLED: on } = await import('../../scripts/release/release.mjs');
    for (const env of [plainEnv(), plainEnv({ SQLORBIT_RELEASE_TEST: '1', SQLORBIT_EBSA_OWNER_SIGNERS: signers })]) {
      const r = release(script, ['publish', '--manifest', join(work, 'no-such-manifest.json'), '--manifest-sha256', '0'.repeat(64), '--version', VERSION, '--tag', 'alpha', '--commit', S, '--execute', '--registry', 'http://127.0.0.1:9/'], env);
      assert.equal(r.status, 1);
      assert.match(r.out, on ? /not-authorized: publishing refused: / : /not-authorized: publishing from a release binding is not enabled: EBSA-001 section 7 requires the full authorization check/);
      assert.doesNotMatch(r.out, /no-such-manifest|ENOENT/);
    }
  });
});

// ---------------------------------------------------------------------------------------------------
// Step 283 (O-1 and O-4, PROPOSED, NOT ADOPTED): the private authorization result bound to the snapshot and the
// tarballs, and fail-closed verification of it. Every case below must be refused; nothing here enables publication.

describe('Step 283: the full check\'s result is bound by the signed binding, and nothing else makes a binding (private side)', () => {
  const base = () => ({ repo: priv, commit: R, version: VERSION, tag: 'alpha', allowlist: ALLOWLIST, preflightReport: Buffer.from(serialize(PASSING_REPORT)), privacyReport: PASSING_PRIVACY, tarballs: packed });
  const report = (change) => {
    const r = structuredClone(PASSING_REPORT);
    change(r);
    return Buffer.from(serialize(r));
  };
  const refused = (args, pattern) => assert.throws(() => createBinding({ ...base(), ...args }), pattern);
  const authz = (change) => ({ preflightReport: report((r) => change(r.authorization)) });

  it('positive control: the binding states PASS of the full check for exactly R, with the amendment\'s digest and no private path', () => {
    const b = createBinding(base());
    assert.deepEqual(b.private.authorization, { function: AUTHORIZATION_FUNCTION, result: 'PASS', gates: [...GATES], amendment: { id: SPLIT_AMENDMENT_ID, sha256: A2_SHA256 } });
    assert.equal(b.private.preflightReportSha256, sha256Of(Buffer.from(serialize(PASSING_REPORT))));
    assert.equal(b.private.policySha256, sha256Of(Buffer.from(POLICY_FIXTURE)));
    assert.equal(b.private.releaseCommit, R);
    assert.equal(b.packages.length, Object.keys(sources).length, 'every package of the snapshot, by digest');
    assert.ok(!serialize(b).includes(A2_PATH), 'the binding names the amendment by identifier and digest only');
  });

  it('no authorization result, an old report schema, or a result that is not PASS from the full check', () => {
    refused({ preflightReport: report((r) => { delete r.authorization; }) }, /records no authorization result: no binding is made without the full check/);
    refused({ preflightReport: report((r) => { r.authorization = null; }) }, /records no authorization result/);
    refused({ preflightReport: report((r) => { r.schema = 'sqlorbit-private-preflight/1'; }) }, /is not sqlorbit-private-preflight\/2/);
    refused(authz((a) => { a.result = 'FAIL'; a.problems = 3; }), /the full authorization check did not pass on the private release commit \(result "FAIL", 3 problem/);
    refused(authz((a) => { a.problems = 1; }), /the full authorization check did not pass/);
    refused(authz((a) => { a.result = 'PASSED'; }), /the full authorization check did not pass/);
    refused(authz((a) => { a.function = 'ebsaProblems'; }), /is not from releaseAuthorizationProblems\(\)/);
    refused(authz((a) => { a.extra = true; }), /must have exactly the fields function, result, problems, gates, policySha256, approvalManifestSha256, amendment/);
  });

  it('a result that does not name exactly E1 to E10, or was made with another policy text or approval manifest', () => {
    refused(authz((a) => { a.gates = GATES.filter((g) => g !== 'E7'); }), /must name exactly the gates E1, E2, E3, E4, E5, E6, E7, E8, E9, E10/);
    refused(authz((a) => { a.gates = [...GATES, 'E11']; }), /must name exactly the gates/);
    refused(authz((a) => { a.gates = [...GATES].reverse(); }), /must name exactly the gates/);
    refused(authz((a) => { a.policySha256 = '0'.repeat(64); }), /was not made with the policy text of this commit/);
    refused(authz((a) => { a.approvalManifestSha256 = '0'.repeat(64); }), /was not made with the approval manifest of this commit/);
  });

  it('the split-release amendment not adopted, another amendment, a changed text, or a policy that does not name it', () => {
    refused(authz((a) => { a.amendment = null; }), /does not record the split-release amendment A2 as adopted: no split release without it/);
    refused(authz((a) => { a.amendment.id = 'A1'; }), /does not record the split-release amendment A2 as adopted/);
    refused(authz((a) => { a.amendment.path = '../outside.md'; }), /does not record the split-release amendment A2 as adopted/);
    refused(authz((a) => { a.amendment.sha256 = 'f'.repeat(64); }), /the split-release amendment A2 recorded by the private preflight is not the text in this commit/);
    refused(authz((a) => { a.amendment.path = 'README.md'; }), /is not the text in this commit/);
    // A release commit whose policy text does not name the amendment's digest, with a report made for exactly it.
    const dir = fresh('policy-variant');
    execFileSync('git', ['clone', '-q', priv, dir], { env: gitEnv() });
    const policy = `# synthetic policy fixture, not the policy\n\nSplit release: ${A2_PATH}.\n`;
    write(dir, 'EBSA-001.md', policy);
    const c = commitAll(dir, 'policy no longer names the digest');
    const forC = report((r) => {
      r.commit = c;
      r.tree = git(dir, 'rev-parse', `${c}^{tree}`);
      r.authorization.policySha256 = sha256Of(Buffer.from(policy));
    });
    assert.throws(() => createBinding({ ...base(), repo: dir, commit: c, preflightReport: forC, tarballs: packDir(fresh('p'), c) }), /the policy text of this commit does not name the split-release amendment A2 and its SHA-256/);
  });

  it('rule 9: a private-repository finding makes no binding, even when an exception names it', () => {
    const r = JSON.parse(PASSING_PRIVACY.toString('utf8'));
    const commit = r.releaseCommit;
    const args = { commit, tree: r.snapshot.tree, allowlistSha256: r.allowlistSha256, releaseManifestSha256: r.tarballs.releaseManifestSha256 };
    assert.deepEqual(privacyEvidenceProblems(PASSING_PRIVACY, args).problems, [], 'positive control');
    r.findings.push({ source: 'gate', rule: 'private-repository', path: 'snapshot/README.md', line: 1, occurrence: 1, valueDigest: '0'.repeat(64), contextDigest: '0'.repeat(64), exception: 'E-999' });
    r.summary = { ...r.summary, findings: r.findings.length, excepted: r.summary.excepted + 1 };
    const { problems } = privacyEvidenceProblems(Buffer.from(serialize(r)), args);
    assert.ok(problems.some((p) => /1 private-repository finding\(s\): a split release publishes no private repository identifier, and no exception can allow one/.test(p)), problems.join('\n'));
  });
});

describe('Step 283: public verification of the authorization statement (B13), and the private report (B14)', () => {
  it('a re-signed binding that states anything other than PASS of the full check under A2 is refused (B13)', () => {
    rejected(verify(resigned((b) => { b.private.authorization.result = 'FAIL'; })), 'B13');
    rejected(verify(resigned((b) => { b.private.authorization.gates = GATES.filter((g) => g !== 'E9'); })), 'B13');
    rejected(verify(resigned((b) => { b.private.authorization.gates = []; })), 'B13');
    rejected(verify(resigned((b) => { b.private.authorization.function = 'somethingElse'; })), 'B13');
    rejected(verify(resigned((b) => { b.private.authorization.amendment.id = 'A1'; })), 'B13');
    const r = verify(resigned((b) => { b.private.authorization.result = 'FAIL'; }));
    assert.match(detail(r, 'B13'), /the bound authorization result is FAIL, not PASS/);
  });

  it('a binding without the statement, in the earlier schema, or with a malformed one fails its form (B2)', () => {
    rejected(verify(resigned((b) => { delete b.private.authorization; })), 'B2');
    rejected(verify(resigned((b) => { b.private.authorization = null; })), 'B2');
    rejected(verify(resigned((b) => { b.private.authorization.amendment.sha256 = 'zz'; })), 'B2');
    rejected(verify(resigned((b) => { delete b.private.authorization.amendment; })), 'B2');
    rejected(verify(resigned((b) => { b.schema = 'sqlorbit-release-binding/2'; })), 'B2');
  });

  it('the statement cannot be changed without the signature failing (B1)', () => {
    const dir = clone((d) => {
      const file = join(d, ...BINDING_PATH.split('/'));
      const b = JSON.parse(readFileSync(file, 'utf8'));
      b.private.authorization.result = 'PASS ';
      writeFileSync(file, serialize(b));
      commitAll(d, 'changed after signing');
    });
    rejected(verify(dir), 'B1');
  });

  it('with the bound private report, B14 passes; another report, or a report that did not pass, fails', () => {
    const ok = verify(clone(), { rebuilt, expectCommit: S, preflightReport: readFileSync(reportFile) });
    assert.equal(ok.checks.find((c) => c.id === 'B14').state, 'PASS', detail(ok, 'B14'));
    assert.equal(ok.result, 'VERIFIED');
    const other = Buffer.from(serialize({ ...PASSING_REPORT, problems: ['x'] }));
    const changed = verify(clone(), { preflightReport: other });
    assert.match(detail(changed, 'B14'), /is not the bound one \(sha256 differs\)/);
    rejected(changed, 'B14');
    // The key holder binds a failing report by its digest: B13 still reads PASS, the private check finds it.
    const failing = Buffer.from(serialize({ ...PASSING_REPORT, ok: false, problems: ['EBSA-001: E7 is NOT MET, not PASS'], authorization: { ...PASSING_AUTHORIZATION(), result: 'FAIL', problems: 1 } }));
    const lied = verify(resigned((b) => { b.private.preflightReportSha256 = sha256Of(failing); }), { preflightReport: failing });
    assert.equal(lied.checks.find((c) => c.id === 'B13').state, 'PASS', 'the public statement alone is the signer\'s');
    rejected(lied, 'B14');
    assert.match(detail(lied, 'B14'), /does not pass/);
  });
});

describe('Step 283: what the publish step of a split release would need (splitPublicationProblems); not enabled', () => {
  it('the publication checks are the public ones, each required to PASS; the private ones are not among them', () => {
    for (const id of ['R0', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B11', 'B13']) assert.ok(PUBLICATION_CHECKS.includes(id), id);
    for (const id of PRIVATE_CHECKS) assert.ok(!PUBLICATION_CHECKS.includes(id), id);
  });

  it('positive control: a genuine release with its tarballs and their hosted build has no publication problem', () => {
    assert.deepEqual(splitPublicationProblems(verify(clone(), { rebuilt, expectCommit: S })), []);
  });

  it('a check not run is never enough: no tarballs (B8) or no hosted build (B9)', () => {
    const noRebuild = splitPublicationProblems(verify(clone(), { expectCommit: S }));
    assert.ok(noRebuild.some((p) => /^release binding B9 is NOT RUN, not PASS/.test(p)), noRebuild.join('\n'));
    const noTarballs = splitPublicationProblems(verify(clone(), { tarballs: undefined, rebuilt, expectCommit: S }));
    assert.ok(noTarballs.some((p) => /^release binding B8 is NOT RUN, not PASS/.test(p)), noTarballs.join('\n'));
  });

  it('a failed statement, a failed private check, a missing check or no result at all is refused', () => {
    const lied = splitPublicationProblems(verify(resigned((b) => { b.private.authorization.result = 'FAIL'; }), { rebuilt }));
    assert.ok(lied.some((p) => /^release binding B13 is FAIL/.test(p)), lied.join('\n'));
    assert.ok(lied.includes('the release binding did not verify'));
    const priv10 = splitPublicationProblems(verify(clone(), { rebuilt, privateRepo: priv, allowlist: Buffer.from(json({ ...BASE_ALLOWLIST, files: BASE_ALLOWLIST.files.slice(1) })) }));
    assert.ok(priv10.some((p) => /^release binding B10 FAILED/.test(p)), priv10.join('\n'));
    const genuine = verify(clone(), { rebuilt, expectCommit: S });
    const missing = splitPublicationProblems({ ...genuine, checks: genuine.checks.filter((c) => c.id !== 'B11') });
    assert.deepEqual(missing, ['release binding B11 was not evaluated: publication needs it to pass']);
    assert.ok(splitPublicationProblems({ ...genuine, ok: false }).includes('the release binding did not verify'));
    assert.equal(splitPublicationProblems(null).length, PUBLICATION_CHECKS.length + 1);
    assert.equal(splitPublicationProblems({}).length, PUBLICATION_CHECKS.length + 1);
  });
});

describe('Step 283: release.mjs with the full check private-only (O-4)', () => {
  const plainEnv = (extra = {}) => {
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^(npm_|NPM_|NODE_AUTH_TOKEN$|ACTIONS_|GITHUB_|SQLORBIT_)/i.test(k)) env[k] = v;
    return { ...env, ...extra };
  };
  const release = (script, args, env) => {
    const r = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env });
    return { status: r.status, out: `${r.stdout}${r.stderr}` };
  };
  const confirm = (commit) => `publish @sqlorbit ${VERSION} from ${commit}`;

  it('the public side never imports the full check statically, and the snapshot does not contain it', () => {
    const src = (f) => readFileSync(join(repoRoot, 'scripts', 'release', f), 'utf8');
    assert.doesNotMatch(src('release.mjs'), /from '\.\/ebsa\.mjs'/);
    assert.match(src('release.mjs'), /await import\('\.\/ebsa\.mjs'\)/);
    assert.doesNotMatch(src('snapshot.mjs'), /ebsa\.mjs'/);
    assert.equal(existsSync(join(snap, 'scripts', 'release', 'ebsa.mjs')), false);
    assert.equal(existsSync(join(priv, 'scripts', 'release', 'ebsa.mjs')), true);
  });

  it('where the full check is missing, the single-repository preflight and publish step refuse; nothing passes by default', () => {
    // A public checkout without a binding: the single-repository path, which needs the full check.
    const dir = clone((d) => {
      rmSync(join(d, 'release-binding'), { recursive: true, force: true });
      commitAll(d, 'no binding');
    });
    const head = git(dir, 'rev-parse', 'HEAD');
    const script = join(dir, 'scripts', 'release', 'release.mjs');
    const pre = release(script, ['preflight', '--version', VERSION, '--tag', 'alpha', '--commit', head, '--confirm', confirm(head)], plainEnv({ SQLORBIT_RELEASE_TEST: '1', SQLORBIT_EBSA_OWNER_SIGNERS: signers }));
    assert.equal(pre.status, 1, pre.out);
    assert.match(pre.out, /blocked: EBSA-001: the full authorization check is not available in this checkout \(ERR_MODULE_NOT_FOUND\); nothing can be authorized here/);
    assert.match(pre.out, /nothing may be published/);
    const pub = release(script, ['publish', '--manifest', join(work, 'no-such-manifest.json'), '--manifest-sha256', '0'.repeat(64), '--version', VERSION, '--tag', 'alpha', '--commit', head, '--execute'], plainEnv({ SQLORBIT_EBSA_OWNER_SIGNERS: signers }));
    assert.equal(pub.status, 1);
    assert.match(pub.out, /not-authorized: publishing refused: .*EBSA-001: the full authorization check is not available in this checkout/);
    // A private-side preflight there cannot record any authorization result.
    const file = fresh('no-ebsa-report.json');
    const priv2 = release(script, ['preflight', '--private', '--report', file, '--version', VERSION, '--tag', 'alpha', '--commit', head, '--confirm', confirm(head)], plainEnv());
    assert.equal(priv2.status, 1);
    const rep = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(rep.ok, false);
    assert.equal(rep.authorization, null);
  });

  it('in the public suite the fixture\'s stand-in for the full check authorizes nothing: the private preflight refuses and records no result', () => {
    assert.equal(readFileSync(join(priv, 'scripts', 'release', 'ebsa.mjs'), 'utf8'), FULL_CHECK_STAND_IN);
    const file = fresh('stand-in-report.json');
    const r = release(join(priv, 'scripts', 'release', 'release.mjs'), ['preflight', '--private', '--report', file, '--version', VERSION, '--tag', 'alpha', '--commit', R, '--confirm', confirm(R)], plainEnv());
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /blocked: EBSA-001: the full authorization check is not available in this checkout \(TEST FIXTURE stand-in, not the full authorization check: nothing is authorized\); nothing can be authorized here/);
    const rep = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(rep.ok, false);
    assert.equal(rep.authorization, null);
    assert.throws(() => createBinding({ repo: priv, commit: R, version: VERSION, tag: 'alpha', allowlist: ALLOWLIST, preflightReport: readFileSync(file), privacyReport: PASSING_PRIVACY, tarballs: packed }), /the private preflight did not pass/);
  });

  it('G13 as written: the private preflight refuses when the CI status of the private release commit was not checked', () => {
    const file = fresh('no-ci-report.json');
    const r = release(join(priv, 'scripts', 'release', 'release.mjs'), ['preflight', '--private', '--report', file, '--version', VERSION, '--tag', 'alpha', '--commit', R, '--confirm', confirm(R)], plainEnv());
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /blocked: CI status of the private release commit not checked \(--check-ci\) \(G13\)/);
    const rep = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(rep.ok, false);
    assert.ok(rep.problems.includes('CI status of the private release commit not checked (--check-ci) (G13)'), rep.problems.join('\n'));
  });
});

describe('the binding binds excepted findings only under the exception file the owner approved', () => {
  it('a privacy report that applied an exception file the approval manifest does not approve makes no binding', () => {
    const r = JSON.parse(PASSING_PRIVACY.toString('utf8'));
    assert.ok(r.exceptions && r.summary.excepted > 0, 'the fixture report excepts findings, under its approved file');
    const make = (privacyReport) => createBinding({ repo: priv, commit: R, version: VERSION, tag: 'alpha', allowlist: ALLOWLIST, preflightReport: readFileSync(reportFile), privacyReport, tarballs: packed });
    assert.equal(make(PASSING_PRIVACY).private.releaseCommit, R, 'control: the approved file binds');
    const other = Buffer.from(serialize({ ...r, exceptions: { ...r.exceptions, sha256: '0'.repeat(64) } }));
    assert.throws(() => make(other), /the privacy report applied an exception file that .* does not approve for this snapshot and allowlist/);
  });
});

describe('binding creation reads the approved candidate in its canonical form only, approval.candidate = { "commit": SHA }', () => {
  const base = () => ({ repo: priv, commit: R, version: VERSION, tag: 'alpha', allowlist: ALLOWLIST, preflightReport: Buffer.from(serialize(PASSING_REPORT)), privacyReport: PASSING_PRIVACY, tarballs: packed });
  /** The candidate the fixture owner approved: the commit the owner-signed R is made on (TEST FIXTURE). */
  const C = () => git(priv, 'rev-parse', `${R}~1`);
  const manifest = (change) => {
    const a = JSON.parse(APPROVAL_FIXTURE);
    change(a);
    return Buffer.from(json(a));
  };
  const read = (approval, at = {}) => bindingCandidate({ repo: priv, commit: R, approval: Buffer.from(approval), ...at });
  const refusedRead = (approval, pattern, at) => {
    const r = read(approval, at);
    assert.equal(r.candidate, null, `${approval}`);
    assert.equal(r.problems.length, 1, r.problems.join('\n'));
    assert.match(r.problems[0], pattern);
  };
  /** Every problem createBinding refuses with, or [] when it makes a binding. */
  const problemsOf = (args) => {
    try {
      createBinding({ ...base(), ...args });
      return [];
    } catch (e) {
      return e.message.split('; ');
    }
  };
  /** A clone of the private fixture whose approval manifest is `bytes`, committed on top, with a report for exactly it. */
  const withManifest = (bytes) => {
    const dir = fresh('candidate-variant');
    execFileSync('git', ['clone', '-q', priv, dir], { env: gitEnv() });
    write(dir, APPROVAL_PATH, bytes.toString('utf8'));
    const commit = commitAll(dir, 'approval manifest variant');
    const r = structuredClone(PASSING_REPORT);
    r.commit = commit;
    r.tree = git(dir, 'rev-parse', `${commit}^{tree}`);
    r.authorization.approvalManifestSha256 = sha256Of(bytes);
    return { repo: dir, commit, preflightReport: Buffer.from(serialize(r)), tarballs: packDir(fresh('candidate-packed'), commit) };
  };
  const CANDIDATE_PROBLEM = /approval\.candidate|names no candidate commit/;

  it('1. positive control: the canonical object is read, recorded in the binding, and raises no candidate problem in a variant commit', () => {
    assert.deepEqual(JSON.parse(APPROVAL_FIXTURE).candidate, { commit: C() });
    assert.deepEqual(read(APPROVAL_FIXTURE), { candidate: C(), problems: [] });
    assert.equal(createBinding(base()).private.candidate, C());
    const v = withManifest(Buffer.from(APPROVAL_FIXTURE));
    const p = problemsOf(v);
    assert.ok(!p.some((m) => CANDIDATE_PROBLEM.test(m)), p.join('\n'));
  });

  it('2. a plain string, the form binding creation used to read, is refused, by the reader and by createBinding', () => {
    const plain = manifest((a) => { a.candidate = C(); });
    refusedRead(plain, /names no candidate commit: approval\.candidate must be exactly \{ "commit": "<40-character SHA>" \}/);
    const p = problemsOf(withManifest(plain));
    assert.ok(p.some((m) => /names no candidate commit: approval\.candidate must be exactly/.test(m)), p.join('\n'));
  });

  it('3. a missing candidate, null, a manifest that is not a JSON object, or not JSON at all', () => {
    refusedRead(manifest((a) => { delete a.candidate; }), /names no candidate commit/);
    refusedRead(manifest((a) => { a.candidate = null; }), /names no candidate commit/);
    for (const bytes of ['"x"\n', '[]\n', 'null\n', '42\n']) refusedRead(bytes, /names no candidate commit/);
    refusedRead('{ not json', /is not valid JSON/);
    const p = problemsOf(withManifest(manifest((a) => { delete a.candidate; })));
    assert.ok(p.some((m) => /names no candidate commit/.test(m)), p.join('\n'));
  });

  it('4. an object without exactly the field commit: empty, another name, an extra field, or an array', () => {
    refusedRead(manifest((a) => { a.candidate = {}; }), /must be exactly \{ "commit"/);
    refusedRead(manifest((a) => { a.candidate = { sha: C() }; }), /must be exactly \{ "commit"/);
    refusedRead(manifest((a) => { a.candidate = { commit: C(), date: '2026-11-28' }; }), /must be exactly \{ "commit"/);
    refusedRead(manifest((a) => { a.candidate = [C()]; }), /must be exactly \{ "commit"/);
    refusedRead(manifest((a) => { a.candidate = { candidate: { commit: C() } }; }), /must be exactly \{ "commit"/);
  });

  it('5. a malformed commit SHA: uppercase, short, long, not hex, empty, or not a string', () => {
    for (const bad of [C().toUpperCase(), C().slice(0, 39), `${C()}0`, C().slice(0, 7), 'g'.repeat(40), '', ` ${C()}`, 42, null, true, { commit: C() }]) {
      refusedRead(manifest((a) => { a.candidate = { commit: bad }; a.owner.candidateApproval.commit = bad; }), /approval\.candidate\.commit must be a full 40-character lowercase SHA/);
    }
  });

  it('6. a candidate that is not the approved ancestor of this release commit: R itself, unknown, off its history, or later', () => {
    refusedRead(manifest((a) => { a.candidate.commit = R; a.owner.candidateApproval.commit = R; }), /is the release commit itself/);
    refusedRead(manifest((a) => { a.candidate.commit = '0'.repeat(40); a.owner.candidateApproval.commit = '0'.repeat(40); }), /is not a commit in this repository/);
    // A commit of the same repository on another line of history, and one made after R.
    const dir = fresh('candidate-side');
    execFileSync('git', ['clone', '-q', priv, dir], { env: gitEnv() });
    git(dir, 'checkout', '-q', '-b', 'side', C());
    write(dir, 'side.txt', 'another line of history\n');
    const side = commitAll(dir, 'side commit');
    git(dir, 'checkout', '-q', '-B', 'later', R);
    write(dir, 'later.txt', 'after the release commit\n');
    const later = commitAll(dir, 'later commit');
    for (const other of [side, later]) {
      refusedRead(manifest((a) => { a.candidate.commit = other; a.owner.candidateApproval.commit = other; }), /is not an ancestor of the release commit/, { repo: dir });
    }
    // The same manifest read for another release commit: the candidate itself, or a commit outside its history.
    refusedRead(APPROVAL_FIXTURE, /is the release commit itself/, { commit: C() });
    git(dir, 'checkout', '-q', '--orphan', 'lone');
    const lone = commitAll(dir, 'a commit with no history');
    refusedRead(APPROVAL_FIXTURE, /is not an ancestor of the release commit/, { repo: dir, commit: lone });
  });

  it('7. an approved, canonical candidate still makes no binding without a passing private preflight and full check', () => {
    assert.equal(read(APPROVAL_FIXTURE).candidate, C());
    const report = (change) => {
      const r = structuredClone(PASSING_REPORT);
      change(r);
      return Buffer.from(serialize(r));
    };
    for (const [change, pattern] of [
      [(r) => { delete r.authorization; }, /records no authorization result: no binding is made without the full check/],
      [(r) => { r.authorization.result = 'FAIL'; r.authorization.problems = 1; }, /the full authorization check did not pass on the private release commit/],
      [(r) => { r.ok = false; r.problems = ['EBSA-001: synthetic failure']; }, /the private preflight did not pass/],
      [(r) => { r.authorization.amendment = null; }, /does not record the split-release amendment A2 as adopted/],
    ]) {
      const p = problemsOf({ preflightReport: report(change) });
      assert.ok(p.some((m) => pattern.test(m)), `${pattern}\n${p.join('\n')}`);
      assert.ok(!p.some((m) => CANDIDATE_PROBLEM.test(m)), 'the refusal is not about the candidate');
    }
    assert.ok(problemsOf({ preflightReport: Buffer.from('{ not json') }).includes('the private preflight report is not valid JSON'));
  });

  it('8. an approved, canonical candidate still makes no binding without passing privacy evidence', () => {
    const r = JSON.parse(PASSING_PRIVACY.toString('utf8'));
    for (const [privacyReport, pattern] of [
      [null, /no privacy report \(privacy\.mjs scan\)/],
      [Buffer.from(serialize({ ...r, result: 'BLOCKED' })), /the privacy gate did not pass \(result "BLOCKED"\)/],
      [Buffer.from(serialize({ ...r, result: 'INCOMPLETE' })), /the privacy gate did not pass \(result "INCOMPLETE"\)/],
      [Buffer.from(serialize({ ...r, scanners: r.scanners.map((s, i) => (i ? s : { ...s, status: 'not-run' })) })), /is not-run, not completed: missing scanner evidence is never a pass/],
    ]) {
      const p = problemsOf({ privacyReport });
      assert.ok(p.some((m) => pattern.test(m)), `${pattern}\n${p.join('\n')}`);
      assert.ok(!p.some((m) => CANDIDATE_PROBLEM.test(m)), 'the refusal is not about the candidate');
    }
  });

  it('9. incomplete owner approval: no candidate approval, another approved commit, or no owner record at all', () => {
    for (const change of [
      (a) => { delete a.owner.candidateApproval; },
      (a) => { a.owner.candidateApproval = { date: '2026-11-28' }; },
      (a) => { a.owner.candidateApproval.commit = 'b'.repeat(40); },
      (a) => { delete a.owner; },
    ]) {
      const bytes = manifest(change);
      refusedRead(bytes, /is not the candidate the owner approved \(approval\.owner\.candidateApproval\.commit\)/);
      const p = problemsOf(withManifest(bytes));
      assert.ok(p.some((m) => /is not the candidate the owner approved/.test(m)), p.join('\n'));
    }
  });

  it('10. the successful fixture binding stays inside its test boundary: a labelled fixture manifest, and only the labelled passing report binds', () => {
    const a = JSON.parse(APPROVAL_FIXTURE);
    assert.equal(a.schema, 'fixture', 'the fixture manifest is not an EBSA-001 approval (sqlorbit-ebsa-approval/1)');
    assert.equal(a.owner.name, 'Ada Fixture');
    // The real private preflight of the fixture's R runs the labelled stand-in, refuses, and its report binds nothing.
    assert.equal(readFileSync(join(priv, 'scripts', 'release', 'ebsa.mjs'), 'utf8'), FULL_CHECK_STAND_IN);
    const file = fresh('candidate-stand-in-report.json');
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^(npm_|NPM_|NODE_AUTH_TOKEN$|ACTIONS_|GITHUB_|SQLORBIT_)/i.test(k)) env[k] = v;
    const out = spawnSync(process.execPath, [join(priv, 'scripts', 'release', 'release.mjs'), 'preflight', '--private', '--report', file, '--version', VERSION, '--tag', 'alpha', '--commit', R, '--confirm', `publish @sqlorbit ${VERSION} from ${R}`], { encoding: 'utf8', env });
    assert.equal(out.status, 1, `${out.stdout}${out.stderr}`);
    const p = problemsOf({ preflightReport: readFileSync(file) });
    assert.ok(p.some((m) => /the private preflight did not pass/.test(m)), p.join('\n'));
    assert.ok(p.some((m) => /records no authorization result/.test(m)), p.join('\n'));
    // Only the labelled TEST FIXTURE report binds, and only for the fixture's R.
    assert.equal(createBinding(base()).private.releaseCommit, R);
  });
});

describe('R0: the snapshot directory is compared by its identity on disk (sameDirectory)', () => {
  /** A copy of the release snapshot without its .git directory: not a checkout of its own. */
  const plainCopy = (dir) => {
    cpSync(snap, dir, { recursive: true, filter: (src) => !src.split(/[\\/]/).includes('.git') });
    assert.equal(existsSync(join(dir, '.git')), false, 'the copy has no .git of its own');
  };
  /** The 8.3 short form of a Windows path as cmd.exe reports it, or null where the volume generates no short names. */
  const shortForm = (path) => {
    const out = execFileSync('cmd.exe', ['/d', '/c', `for %I in ("${path}") do @echo %~sI`], { encoding: 'utf8', windowsVerbatimArguments: true }).trim();
    return out && out.toLowerCase() !== path.toLowerCase() ? out : null;
  };
  const r0 = (r) => r.checks.find((c) => c.id === 'R0');

  it('one directory in different spellings is the same; a nested, a sibling or a missing directory is not', () => {
    const a = fresh('identity-a');
    const nested = join(a, 'nested');
    const sibling = fresh('identity-b');
    mkdirSync(nested, { recursive: true });
    mkdirSync(sibling, { recursive: true });
    assert.equal(sameDirectory(a, a), true);
    assert.equal(sameDirectory(a, `${a}${sep}`), true);
    assert.equal(sameDirectory(a, `${nested}${sep}..`), true);
    assert.equal(sameDirectory(a.split(sep).join('/'), a), true, 'the forward-slash form Git reports');
    if (process.platform === 'win32') assert.equal(sameDirectory(a.toUpperCase(), a), true, 'Windows: letter case');
    assert.equal(sameDirectory(a, nested), false);
    assert.equal(sameDirectory(nested, a), false);
    assert.equal(sameDirectory(a, sibling), false);
    assert.throws(() => sameDirectory(a, join(a, 'missing')), /ENOENT/);
  });

  it('Windows: the 8.3 short and the long path of one directory are the same; of a nested or a sibling directory they are not', (t) => {
    if (process.platform !== 'win32') return t.skip('Windows only: 8.3 short names');
    const made = (dir) => {
      mkdirSync(dir, { recursive: true });
      return realpathSync.native(dir);
    };
    const long = made(fresh('identity-long-directory-name'));
    const nested = made(join(long, 'nested-long-directory-name'));
    const sibling = made(fresh('identity-long-directory-name'));
    const short = shortForm(long);
    if (!short) return t.skip('NOT RUN: this volume generates no 8.3 short names');
    assert.match(short, /~/, 'a real short name');
    assert.equal(sameDirectory(short, long), true);
    assert.equal(sameDirectory(long, short), true);
    assert.equal(sameDirectory(shortForm(nested), long), false);
    assert.equal(sameDirectory(short, nested), false);
    assert.equal(sameDirectory(short, shortForm(sibling)), false);
  });

  it('Windows: a clone addressed by its 8.3 short path passes R0; a plain copy inside it, addressed the same way, is refused', (t) => {
    if (process.platform !== 'win32') return t.skip('Windows only: 8.3 short names');
    const dir = clone();
    const short = shortForm(realpathSync.native(dir));
    if (!short) return t.skip('NOT RUN: this volume generates no 8.3 short names');
    const r = verify(short, { rebuilt, expectCommit: S });
    assert.equal(r0(r).state, 'PASS', r0(r).detail);
    assert.equal(r.result, 'VERIFIED', JSON.stringify(r.checks, null, 1));
    const nested = join(dir, 'plain-copy-directory');
    plainCopy(nested);
    const n = verify(shortForm(realpathSync.native(nested)));
    rejected(n, 'R0');
    assert.match(detail(n, 'R0'), /not a checkout of its own|not a Git checkout/);
  });

  it('POSIX: a clone reached through a symbolic link passes R0; a link to a plain copy inside a clone is refused', (t) => {
    if (process.platform === 'win32') return t.skip('POSIX only: symbolic links need no privilege there');
    const dir = clone();
    const link = fresh('link');
    symlinkSync(dir, link, 'dir');
    const r = verify(link, { rebuilt, expectCommit: S });
    assert.equal(r0(r).state, 'PASS', r0(r).detail);
    const nested = join(dir, 'plain-copy-directory');
    plainCopy(nested);
    const nestedLink = fresh('link');
    symlinkSync(nested, nestedLink, 'dir');
    const n = verify(nestedLink);
    rejected(n, 'R0');
    assert.match(detail(n, 'R0'), /not a checkout of its own|not a Git checkout/);
  });
});

// ---------------------------------------------------------------------------------------------------
// Regressions from the hosted release runs, in their exact filesystem layout: the checkout of the approved commit as
// the working directory, the build job's artifact (the tarballs and release-manifest.json) where
// actions/download-artifact puts it, and each job's command line from release.yml.
// - Run 48876445241, publish job 150306834512: the artifact was downloaded into the checkout. The public snapshot's
//   .gitignore ignores *.tgz but not release-manifest.json, so B6 found one untracked file and the publish step refused,
//   after B8 and B9 had passed.
// - D-1, run 48846061664: the verify job passed --rebuilt without --tarballs, so B8 was NOT RUN and the job failed
//   although B9 passed.
describe('release.yml jobs in the hosted layout: publish --execute (B6) and the verify job (D-1)', () => {
  const TOKEN = 'fixture-token-hosted-layout';
  // The checkout of the approved commit. The public snapshot's .gitignore ignores *.tgz; .git/info/exclude gives the
  // fixture the same rule without changing its committed, bound tree.
  const checkout = () => clone((d) => writeFileSync(join(d, '.git', 'info', 'exclude'), '*.tgz\n'));
  // actions/download-artifact of `release-tarballs` to `artifactDir`; returns the digest the build job reports.
  const download = (artifactDir) => {
    cpSync(rebuilt, artifactDir, { recursive: true });
    return sha256Of(readFileSync(join(artifactDir, 'release-manifest.json')));
  };
  // The job's environment without the runner's GitHub and SQLOrbit variables, in test mode (loopback registry only).
  const jobEnv = (base) => {
    const env = {};
    for (const [k, v] of Object.entries(base)) if (!/^(GITHUB_|ACTIONS_|SQLORBIT_)/i.test(k)) env[k] = v;
    return { ...env, SQLORBIT_RELEASE_TEST: '1', SQLORBIT_EBSA_OWNER_SIGNERS: signers };
  };
  const status = (dir) => git(dir, 'status', '--porcelain', '--untracked-files=all');
  // The registry as npm staging left it (EBSA-001 AM-9): each package exists, with only the placeholder 0.0.0-stage as
  // latest. Each request records the checkout's working tree as it is when the request arrives.
  const stagedRegistry = async (dir) => {
    const mock = await startMockRegistry({ token: TOKEN });
    for (const m of Object.values(sources)) mock.seed(m.name, '0.0.0-stage', tarballOf({ ...m, version: '0.0.0-stage' }), { latest: '0.0.0-stage' });
    const seen = [];
    const push = mock.requests.push.bind(mock.requests);
    Object.defineProperty(mock.requests, 'push', { value: (...rs) => { for (const r of rs) seen.push({ method: r.method, name: r.name, tree: status(dir) }); return push(...rs); } });
    return { mock, seen };
  };
  // The publish step's command line, run from the checkout with the npm CLI. Asynchronous, so that the mock registry in
  // this process can answer.
  const publishStep = (dir, manifestArg, manifestSha256, mock) =>
    new Promise((done) => {
      const args = [join(dir, 'scripts', 'release', 'release.mjs'), 'publish', '--manifest', manifestArg, '--manifest-sha256', manifestSha256,
        '--version', VERSION, '--tag', 'alpha', '--commit', S, '--execute', '--report', 'release-report.json', '--registry', mock.base];
      const child = spawn(process.execPath, args, { cwd: dir, env: jobEnv(isolatedNpmEnv(fresh('npm'), mock, TOKEN)), stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      child.stdout.on('data', (d) => (out += d));
      child.stderr.on('data', (d) => (out += d));
      child.on('close', (code) => done({ status: code, out }));
    });

  it('publish, artifact inside the checkout (run 48876445241): refused by B6 on exactly the untracked manifest, after B8 and B9 pass, before any registry request', async () => {
    const dir = checkout();
    const digest = download(join(dir, 'release-tarballs'));
    const { mock } = await stagedRegistry(dir);
    try {
      const r = await publishStep(dir, 'release-tarballs/release-manifest.json', digest, mock);
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /not-authorized: publishing refused: release binding B6: files on disk = committed snapshot \(no modified, missing or untracked file\): working tree: \?\? release-tarballs\/release-manifest\.json/);
      assert.doesNotMatch(r.out, /\?\? release-tarballs\/[^\s;]+\.tgz/, 'the tarballs are ignored, as on the hosted runner');
      assert.match(r.out, /release binding B8 PASS/);
      assert.match(r.out, /release binding B9 PASS: .*bit for bit/);
      assert.equal(mock.requests.length, 0, 'no registry request');
      for (const m of Object.values(sources)) assert.equal(mock.has(m.name, VERSION), false, m.name);
      assert.equal(status(dir), '?? release-tarballs/release-manifest.json');
    } finally {
      await mock.close();
    }
  });

  it('publish, artifact under the runner temp folder (release.yml as fixed): every publication check passes before the first registry request, the checkout stays clean while the registry is used, and the release completes', async () => {
    const dir = checkout();
    const artifact = join(fresh('runner-temp'), 'release-tarballs');
    const digest = download(artifact);
    const { mock, seen } = await stagedRegistry(dir);
    try {
      const r = await publishStep(dir, join(artifact, 'release-manifest.json'), digest, mock);
      assert.equal(r.status, 0, r.out);
      assert.doesNotMatch(r.out, /publishing refused|release binding \w+ FAIL/, r.out);
      const lines = r.out.split(/\r?\n/);
      const firstPackage = lines.findIndex((l) => /^@sqlorbit\/[a-z-]+: /.test(l));
      assert.ok(firstPackage > 0, r.out);
      for (const id of PUBLICATION_CHECKS) {
        const at = lines.findIndex((l) => l.startsWith(`release binding ${id} PASS`));
        assert.ok(at >= 0 && at < firstPackage, `${id} PASS before the first registry operation`);
      }
      assert.match(r.out, /^release: 2 published; complete$/m);
      assert.deepEqual(mock.requests.filter((q) => q.method === 'PUT').map((q) => q.name), ['@sqlorbit/core', '@sqlorbit/http']);
      for (const m of Object.values(sources)) assert.deepEqual(mock.tags(m.name), { latest: '0.0.0-stage', alpha: VERSION }, m.name);
      assert.ok(seen.some((q) => q.method === 'PUT'));
      for (const q of seen) assert.equal(q.tree, '', `working tree at ${q.method} ${q.name}`);
      // Only the step's report is new, written after publication for the next step to upload.
      assert.equal(status(dir), '?? release-report.json');
      assert.equal(JSON.parse(readFileSync(join(dir, 'release-report.json'), 'utf8')).complete, true);
    } finally {
      await mock.close();
    }
  });

  it('the verify job on the downloaded artifact: with --tarballs (release.yml as fixed) RESULT: VERIFIED; without it (D-1) B8 is NOT RUN and the job fails', () => {
    const dir = checkout();
    const artifact = join(fresh('runner-temp'), 'release-tarballs');
    download(artifact);
    const verifyJob = (flags) => {
      const r = spawnSync(process.execPath, [join(dir, 'scripts', 'release', 'snapshot.mjs'), 'verify', '--snapshot', '.', ...flags, '--rebuilt', artifact,
        '--expect-version', VERSION, '--expect-tag', 'alpha', '--expect-commit', S], { cwd: dir, encoding: 'utf8', env: jobEnv(process.env) });
      return { status: r.status, out: `${r.stdout}${r.stderr}` };
    };
    const fixed = verifyJob(['--tarballs', artifact]);
    assert.equal(fixed.status, 0, fixed.out);
    assert.match(fixed.out, /^RESULT: VERIFIED$/m);
    for (const id of PUBLICATION_CHECKS) assert.match(fixed.out, new RegExp(`^PASS +${id} +\\[`, 'm'), id);
    assert.doesNotMatch(fixed.out, /^FAIL /m);
    const old = verifyJob([]);
    assert.equal(old.status, 1, old.out);
    assert.match(old.out, /^NOT RUN B8 /m);
    assert.match(old.out, /^PASS +B9 +\[/m);
    assert.match(old.out, /^RESULT: VERIFIED-PARTIAL \(not run: B8\)$/m);
    assert.equal(status(dir), '');
  });
});
