/**
 * The privacy gate of the public snapshot (scripts/release/privacy.mjs): positive and negative controls on synthetic
 * snapshots. Every case runs against a disposable Git repository in the system temporary directory, with Git isolated
 * from the user's configuration. The secret scanners are stand-ins that return raw output in each scanner's own
 * format (helpers.mjs), judged by the real gate; the pinned scanner images themselves, a planted synthetic leak
 * included, are exercised by privacy-scanners-real.test.mjs, not here. Every value the gate must find is built at run time, so this file adds no finding of
 * its own when the gate scans the real snapshot, and no assertion message prints a value.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPROVAL_PATH, integrityOf, sha256Of } from '../../scripts/release/lib.mjs';
import { ALLOWLIST_SCHEMA, MANDATORY_SCANNERS, PRIVACY_REPORT_SCHEMA, exportSnapshot, selectSnapshot, serialize, sshKeygen } from '../../scripts/release/snapshot.mjs';
import {
  EXCEPTIONS_SCHEMA, EXIT_CODES, PRIVACY_LIMITATIONS, REFERENCES_SCHEMA, UNEXCEPTABLE_RULES, judgeGitleaks, judgeTrufflehog, parseReferences, repositoryOf,
  runPrivacyGate, scanEntries, textRules, trufflehogVolume,
} from '../../scripts/release/privacy.mjs';
import { fakeScanners, gitleaksRaw, makeTarball, trufflehogRaw } from './helpers.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const PRIVACY_SCRIPT = join(repoRoot, 'scripts', 'release', 'privacy.mjs');
const VERSION = '0.1.0-alpha.1';
const work = mkdtempSync(join(tmpdir(), 'sqlorbit-gate-test-'));
after(() => rmSync(work, { recursive: true, force: true }));
const emptyConfig = join(work, 'gitconfig');
writeFileSync(emptyConfig, '');
Object.assign(process.env, { GIT_CONFIG_GLOBAL: emptyConfig, GIT_CONFIG_NOSYSTEM: '1' });

// Reference values of the fixture's private repository, built at run time.
const AUTHOR = ['casey.fixture', 'mailbox-provider.net'].join('@');
const PRIVATE_REPO = ['fixture-owner', 'fixture-private'].join('/');
const BRANCH = ['feature', 'hidden-fixture-branch'].join('/');
const token = (n) => randomBytes(n * 2).toString('base64').replace(/[^A-Za-z0-9]/g, '').slice(0, n);
const CREDENTIAL = token(32);
const MARKER = ['FIXTURE', 'PRIVATE', 'MARKER'].join('-');
const LOCAL = { host: 'fixture-host-name', account: 'fixtureaccount' };
const json = (v) => `${JSON.stringify(v, null, 2)}\n`;
const REFERENCES = Buffer.from(json({
  schema: REFERENCES_SCHEMA,
  status: 'test fixture',
  credentialDigests: [{ id: 'FX1', sha256: sha256Of(Buffer.from(CREDENTIAL)), length: CREDENTIAL.length }],
  internalNames: ['FixtureWorkspace-[A-Za-z]+'],
  markers: [{ rule: 'fixture-marker', category: 'private-process', pattern: MARKER, flags: '' }],
  repositories: [],
}));

const DATE = '2026-11-20T10:00:00+00:00';
const gitEnv = () => ({
  ...process.env, GIT_AUTHOR_NAME: 'Casey Fixture', GIT_AUTHOR_EMAIL: AUTHOR, GIT_COMMITTER_NAME: 'Casey Fixture', GIT_COMMITTER_EMAIL: AUTHOR, GIT_AUTHOR_DATE: DATE, GIT_COMMITTER_DATE: DATE,
});
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const write = (dir, path, content) => {
  const file = join(dir, ...path.split('/'));
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
};
let n = 0;
const fresh = (name) => join(work, `${name}-${++n}`);
const byteOrder = (x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y));

const BASE_FILES = {
  'README.md': '# Fixture\n\nSee [the core package](packages/core/index.js).\n',
  '.github/workflows/ci.yml': 'jobs:\n  test:\n    runs-on: ubuntu-24.04\n',
  'packages/core/package.json': json({ name: '@sqlorbit/core', version: VERSION, license: 'MIT', main: 'index.js' }),
  'packages/core/index.js': 'module.exports = 1;\n',
  'packages/core/src/main.js': 'export const main = () => 1;\n',
  'packages/core/test/main.test.js': "const host = 'db.example.invalid';\nconst c = 1;\nconst d = 2;\n",
  'PRIVATE_NOTES.md': 'private notes\n',
  'internal/plan.md': 'internal plan\n',
};
const RULES = {
  exact: ['.github/workflows/ci.yml', 'README.md'], prefixes: ['packages/'], excludeRegex: [], neverPublished: ['PRIVATE_NOTES.md', 'internal/'],
  required: ['README.md'], packages: ['packages/core/package.json'], substitutes: [],
};

// The private repository: an author with a personal address, a remote on GitHub and a private branch.
const base = fresh('private');
execFileSync('git', ['init', '-q', '-b', 'main', base], { env: gitEnv() });
for (const [p, c] of Object.entries(BASE_FILES)) write(base, p, c);
git(base, 'add', '-A');
git(base, 'commit', '-q', '-m', 'base');
git(base, 'branch', BRANCH);

/** A clone with `change` committed ({ path: content | null }), its pinned allowlist, and an export of its snapshot. */
function scenario(change = {}, { rules = {}, exportIt = true } = {}) {
  const repo = fresh('repo');
  execFileSync('git', ['clone', '-q', '--no-hardlinks', base, repo], { env: gitEnv() });
  git(repo, 'remote', 'set-url', 'origin', `https://github.com/${PRIVATE_REPO}.git`);
  for (const [p, c] of Object.entries(change)) {
    if (c === null) rmSync(join(repo, ...p.split('/')));
    else write(repo, p, c);
  }
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '--allow-empty', '-m', 'case');
  const commit = git(repo, 'rev-parse', 'HEAD');
  const r = { ...RULES, ...rules };
  const paths = git(repo, 'ls-tree', '-r', '--name-only', commit).split('\n').filter(Boolean);
  const files = paths.filter((p) => (r.exact.includes(p) || r.prefixes.some((x) => p.startsWith(x))) && !r.excludeRegex.some((x) => new RegExp(x).test(p))).sort(byteOrder);
  const allowlist = Buffer.from(json({ schema: ALLOWLIST_SCHEMA, status: 'test fixture', ...r, files }));
  const snapshot = fresh('snapshot');
  if (exportIt) {
    const { files: selected, blobs } = selectSnapshot({ repo, commit, allowlist });
    exportSnapshot({ files: selected, blobs, out: snapshot });
  }
  return { repo, commit, allowlist, snapshot };
}

/** `release.mjs pack` output for the scenario's one package, with extra files in the tarball. */
function packOf(s, extra = {}, { commit = s.commit } = {}) {
  const dir = fresh('pack');
  mkdirSync(dir);
  const manifest = { name: '@sqlorbit/core', version: VERSION, license: 'MIT', main: 'index.js' };
  const bytes = makeTarball({ 'package/package.json': json(manifest), 'package/index.js': 'module.exports = 1;\n', ...extra });
  const file = `sqlorbit-core-${VERSION}.tgz`;
  writeFileSync(join(dir, file), bytes);
  writeFileSync(join(dir, 'release-manifest.json'), JSON.stringify({ version: VERSION, commit, toolchain: { node: 'v24', npm: '11', platform: 'linux-x64' }, packages: [{ name: manifest.name, file, sha256: sha256Of(bytes), integrity: integrityOf(bytes) }] }, null, 2));
  return dir;
}

const gate = (s, o = {}) => runPrivacyGate({ repo: s.repo, commit: s.commit, snapshot: s.snapshot, allowlist: s.allowlist, references: REFERENCES, signers: SIGNERS, scanners: fakeScanners(), local: LOCAL, ...o });
const openOf = (r) => r.report.findings.filter((f) => !f.exception).map((f) => `${f.source}:${f.rule} ${f.path}:${f.line}`);
const hasOpen = (r, source, rule, path) => assert.ok(r.report.findings.some((f) => !f.exception && f.source === source && f.rule === rule && (!path || f.path === path)), `expected an open ${source}:${rule}${path ? ` in ${path}` : ''}; open: ${openOf(r).join(', ')}`);
/** Neither the value nor its plain SHA-256 is in the report. Messages never print the value. */
const noLeak = (r, ...values) => {
  const text = serialize(r.report);
  for (const v of values) {
    assert.ok(!text.toLowerCase().includes(v.toLowerCase()), 'the report holds a detected value');
    assert.ok(!text.includes(sha256Of(Buffer.from(v))), 'the report holds the plain SHA-256 of a detected value');
  }
};
const exceptionsFor = (r, findings, over = {}) => Buffer.from(json({
  schema: EXCEPTIONS_SCHEMA, status: 'APPROVED', digestKeyId: r.report.references.digestKeyId,
  entries: findings.map((f, i) => ({
    id: `E-${String(i + 1).padStart(3, '0')}`, source: f.source, rule: f.rule, path: f.path, line: f.line, occurrence: f.occurrence,
    valueDigest: f.valueDigest, contextDigest: f.contextDigest, reason: 'synthetic fixture value, for the test', reviewed: 'test fixture: approved with the test key only', ...over,
  })),
}));

/**
 * TEST FIXTURE, under explicitly modelled authorization assumptions only: OWNER_KEY stands for the owner's key and
 * SIGNERS for SQLORBIT_EBSA_OWNER_SIGNERS. Nothing here is a real owner approval.
 */
const keygen = sshKeygen();
const OWNER_KEY = join(work, 'owner-key');
const OTHER_KEY = join(work, 'other-key');
for (const k of [OWNER_KEY, OTHER_KEY]) execFileSync(keygen, ['-q', '-t', 'ed25519', '-N', '', '-C', 'fixture', '-f', k], { stdio: 'ignore' });
const signerLineOf = (key) => `owner@fixture namespaces="git" ${readFileSync(`${key}.pub`, 'utf8').trim().split(' ').slice(0, 2).join(' ')}`;
const SIGNERS = signerLineOf(OWNER_KEY);
const OWNER_NAME = 'Ada Fixture';
/** Commits the scenario's working tree, signed with `key` (or unsigned with null), and returns the scenario at that commit. */
const commitAs = (s, key, message) => {
  git(s.repo, 'add', '-A');
  if (key) git(s.repo, '-c', 'gpg.format=ssh', '-c', `gpg.ssh.program=${keygen}`, '-c', `user.signingkey=${key}`, 'commit', '-q', '-S', '--allow-empty', '-m', message);
  else git(s.repo, 'commit', '-q', '--allow-empty', '-m', message);
  return { ...s, commit: git(s.repo, 'rev-parse', 'HEAD') };
};
/**
 * The owner's approval of the exception file `ex` for scenario `s`: the approval manifest with
 * approval.owner.privacyExceptions (its SHA-256, the snapshot tree, the allowlist and the date), in a commit signed with
 * `key`. `edit` changes the record first, for the negative cases.
 */
const approve = (s, ex, { key = OWNER_KEY, edit = () => {}, tree = gate(s).report.snapshot.tree } = {}) => {
  const a = { owner: { name: OWNER_NAME, privacyExceptions: { sha256: sha256Of(Buffer.from(ex)), snapshotTree: tree, allowlistSha256: sha256Of(Buffer.from(s.allowlist)), date: '2026-11-28' } } };
  edit(a);
  write(s.repo, APPROVAL_PATH, json(a));
  return commitAs(s, key, 'owner approval (test fixture)');
};

const clean = scenario();

describe('a clean synthetic snapshot', () => {
  it('passes: inventory, rules and both scanners complete, nothing found', () => {
    const r = gate(clean, { tarballs: packOf(clean) });
    assert.equal(r.report.result, 'PASS', JSON.stringify({ problems: r.report.problems, open: openOf(r), scanners: r.report.scanners }, null, 1));
    assert.equal(r.exitCode, 0);
    assert.equal(r.report.schema, PRIVACY_REPORT_SCHEMA);
    assert.deepEqual(r.report.scanners.map((s) => [s.name, s.status]), MANDATORY_SCANNERS.map((s) => [s, 'completed']));
    assert.deepEqual(r.report.scanners.slice(1).map((s) => s.targets.map((t) => t.target)), [['snapshot', 'tarballs'], ['snapshot', 'tarballs']]);
    assert.equal(r.report.releaseCommit, clean.commit);
    assert.equal(r.report.tarballs.packages, 1);
    assert.equal(r.report.summary.findings, 0);
    assert.deepEqual(r.report.limitations, [...PRIVACY_LIMITATIONS]);
    assert.match(r.report.limitations[0], /does not show that there are no secrets/);
  });

  it('the export and the report are deterministic: the same inputs give the same bytes', () => {
    const again = fresh('snapshot');
    const { files, blobs } = selectSnapshot({ repo: clean.repo, commit: clean.commit, allowlist: clean.allowlist });
    exportSnapshot({ files, blobs, out: again });
    for (const f of files) assert.deepEqual(readFileSync(join(again, ...f.path.split('/'))), readFileSync(join(clean.snapshot, ...f.path.split('/'))), f.path);
    const pack = packOf(clean);
    const a = serialize(gate(clean, { tarballs: pack }).report);
    assert.equal(serialize(gate({ ...clean, snapshot: again }, { tarballs: pack }).report), a);
    assert.doesNotMatch(a, /20\d\d-\d\d-\d\dT|"(?:time|date|duration)"/i, 'no time in the report');
  });

  it('the command writes the report, refuses to overwrite one, and exits 0 only on PASS', () => {
    const refs = fresh('refs.json');
    writeFileSync(refs, REFERENCES);
    const allow = fresh('allow.json');
    writeFileSync(allow, clean.allowlist);
    const out = fresh('report.json');
    const args = ['scan', '--repo', clean.repo, '--commit', clean.commit, '--snapshot', clean.snapshot, '--allowlist', allow, '--references', refs, '--report', out];
    const r = spawnSync(process.execPath, [PRIVACY_SCRIPT, ...args, '--scanners', 'none'], { encoding: 'utf8' });
    assert.equal(r.status, EXIT_CODES.INCOMPLETE, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /scanner gitleaks not-run/);
    assert.match(r.stdout, /PRIVACY GATE: INCOMPLETE/);
    assert.equal(JSON.parse(readFileSync(out, 'utf8')).result, 'INCOMPLETE');
    const again = spawnSync(process.execPath, [PRIVACY_SCRIPT, ...args, '--scanners', 'none'], { encoding: 'utf8' });
    assert.equal(again.status, 2);
    assert.match(again.stderr, /already exists/);
    const usage = spawnSync(process.execPath, [PRIVACY_SCRIPT, 'scan', '--snapshot', clean.snapshot], { encoding: 'utf8' });
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /missing --commit, --allowlist, --report/);
  });
});

describe('sensitive information is found, and the report does not repeat it', () => {
  it('the historical author address of the private repository, in any case', () => {
    const s = scenario({ 'README.md': `# Fixture\n\nContact: ${AUTHOR.toUpperCase()}\n` });
    const r = gate(s);
    assert.equal(r.report.result, 'BLOCKED');
    assert.equal(r.exitCode, 1);
    hasOpen(r, 'gate', 'historical-address', 'snapshot/README.md');
    assert.equal(r.report.findings.find((f) => f.rule === 'historical-address').class, 'block');
    noLeak(r, AUTHOR);
  });

  it('another personal address, but not a reserved or no-reply one', () => {
    const other = ['someone', 'mail-provider.io'].join('@');
    const s = scenario({ 'packages/core/src/main.js': `// ${other}\n// a@b.example.invalid x@example.com 1+fixture@users.noreply.github.com\n` });
    const r = gate(s);
    assert.deepEqual(openOf(r), ['gate:email snapshot/packages/core/src/main.js:1']);
    noLeak(r, other);
  });

  it('the private repository URL, other repositories of its owner, private branches, commits and CI runs (owner decisions)', () => {
    const s = scenario({
      'packages/core/package.json': json({ name: '@sqlorbit/core', version: VERSION, license: 'MIT', main: 'index.js', repository: { type: 'git', url: `git+https://github.com/${PRIVATE_REPO}.git` } }),
      'README.md': `# Fixture\n\nSee https://github.com/${PRIVATE_REPO.split('/')[0]}/another-repo and ${BRANCH}.\n`,
      'packages/core/src/main.js': `// ${git(base, 'rev-parse', 'HEAD').slice(0, 10)} and ${'CI '}#38\n// a public pin: ${'1234567'.repeat(5)}12345\n`,
    });
    const r = gate(s);
    assert.equal(r.report.result, 'BLOCKED');
    hasOpen(r, 'gate', 'private-repository', 'snapshot/packages/core/package.json');
    hasOpen(r, 'gate', 'other-owner-repository', 'snapshot/README.md');
    hasOpen(r, 'gate', 'private-branch', 'snapshot/README.md');
    hasOpen(r, 'gate', 'private-commit', 'snapshot/packages/core/src/main.js');
    hasOpen(r, 'gate', 'ci-run-number', 'snapshot/packages/core/src/main.js');
    assert.equal(r.report.findings.filter((f) => f.rule === 'private-commit').length, 1, 'an identifier that is not in the private history is not a finding');
    for (const f of r.report.findings.filter((x) => ['private-repository', 'private-branch', 'private-commit'].includes(x.rule))) assert.equal(f.class, 'owner-decision');
    noLeak(r, PRIVATE_REPO, BRANCH);
  });

  it('the public destination (D-2): each reference is a finding while it is a CANDIDATE, none once VERIFIED, refused if private or malformed', () => {
    const owner = PRIVATE_REPO.split('/')[0];
    const url = `https://github.com/${owner}/fixture-public`;
    const destination = (over = {}) => json({ schema: 'sqlorbit-public-repository/1', status: 'CANDIDATE', url, verifiedOn: null, note: 'test fixture', ...over });
    const rules = { exact: ['.github/workflows/ci.yml', 'README.md', 'scripts/release/public-repository.json'] };
    const readme = `# Fixture\n\nSource: ${url}, issues ${url}/issues; also ${url.replace('fixture-public', 'another-repo')}\n`;
    const candidate = gate(scenario({ 'README.md': readme, 'scripts/release/public-repository.json': destination() }, { rules }));
    assert.equal(candidate.report.result, 'BLOCKED');
    const rulesAt = (r, path) => r.report.findings.filter((x) => x.path === path).map((x) => x.rule).sort();
    assert.deepEqual(rulesAt(candidate, 'snapshot/README.md'), ['other-owner-repository', 'unverified-destination', 'unverified-destination']);
    assert.deepEqual(rulesAt(candidate, 'snapshot/scripts/release/public-repository.json'), ['unverified-destination']);
    for (const x of candidate.report.findings.filter((y) => y.rule === 'unverified-destination')) assert.deepEqual([x.category, x.class], ['public-destination', 'owner-decision']);
    // VERIFIED: the destination is the public repository; another repository of the owner is still a finding.
    const verified = gate(scenario({ 'README.md': readme, 'scripts/release/public-repository.json': destination({ status: 'VERIFIED', verifiedOn: '2026-11-20' }) }, { rules }));
    assert.deepEqual(openOf(verified), ['gate:other-owner-repository snapshot/README.md:3']);
    // Without the destination file, every other repository of the owner is a finding, as before.
    assert.deepEqual(rulesAt(gate(scenario({ 'README.md': readme })), 'snapshot/README.md'), ['other-owner-repository', 'other-owner-repository', 'other-owner-repository']);
    // The private repository as the destination, or a malformed file: the run is refused.
    const priv = gate(scenario({ 'scripts/release/public-repository.json': destination({ url: `https://github.com/${PRIVATE_REPO}` }) }, { rules }));
    assert.equal(priv.report.result, 'REFUSED');
    assert.match(priv.report.problems.join('\n'), /names the private development repository as the public destination/);
    const bad = gate(scenario({ 'scripts/release/public-repository.json': destination({ url: `${url}.git` }) }, { rules }));
    assert.equal(bad.report.result, 'REFUSED');
    assert.match(bad.report.problems.join('\n'), /^destination: .*url must/m);
    // Only the owner's verification ends an unverified-destination finding: an exception cannot.
    assert.ok(UNEXCEPTABLE_RULES.includes('unverified-destination'));
    noLeak(candidate, PRIVATE_REPO);
  });

  it('credential-like values: token formats, a private key, a known private credential, and scanner findings', () => {
    const gh = `gh${'p_'}${token(36)}`;
    const key = `-----BEGIN ${'RSA PRIVATE'} KEY-----`;
    const s = scenario({
      'packages/core/src/config.js': `const t = "${gh}";\nconst k = \`${key}\`;\nconst c = '${CREDENTIAL}';\n`,
    });
    const scanners = fakeScanners({
      gitleaks: (t) => gitleaksRaw(t.files, t.label === 'snapshot' ? { findings: [{ RuleID: 'github-pat', File: '/scan/packages/core/src/config.js', StartLine: 1, Secret: gh }] } : {}),
      trufflehog: (t) => trufflehogRaw(t.files, t.label === 'snapshot' ? { findings: [{ DetectorName: 'Github', file: 'packages/core/src/config.js', line: 1, Raw: gh }] } : {}),
    });
    const r = gate(s, { scanners });
    const at = 'snapshot/packages/core/src/config.js';
    hasOpen(r, 'gate', 'token-format', at);
    hasOpen(r, 'gate', 'private-key', at);
    hasOpen(r, 'gate', 'credential-reference/FX1', at);
    hasOpen(r, 'gitleaks', 'github-pat', at);
    hasOpen(r, 'trufflehog', 'Github', at);
    // The same value from three sources: three findings, each naming the others; nothing hidden.
    const same = r.report.findings.filter((f) => f.line === 1 && f.path === at);
    assert.deepEqual(same.map((f) => [f.source, f.corroboratedBy]), [['gate', ['gitleaks', 'trufflehog']], ['gitleaks', ['gate', 'trufflehog']], ['trufflehog', ['gate', 'gitleaks']]]);
    assert.equal(r.report.summary.openLocations, 3);
    noLeak(r, gh, CREDENTIAL);
  });

  it('a scanner finding reported at line 1 is moved to the line that holds its value', () => {
    const value = `xoxb-${token(24)}`;
    const s = scenario({ 'packages/core/src/conn.js': `// one\n// two\nconst v = '${value}';\n` });
    const r = gate(s, { scanners: fakeScanners({ trufflehog: (t) => trufflehogRaw(t.files, t.label === 'snapshot' ? { findings: [{ DetectorName: 'Slack', file: 'packages/core/src/conn.js', line: 1, Raw: value }] } : {}) }) });
    const f = r.report.findings.find((x) => x.source === 'trufflehog');
    assert.equal(f.line, 3);
    assert.equal(f.reportedLine, 1);
    noLeak(r, value);
  });

  it('local environment, internal names and private process markers', () => {
    const drive = ['D:', 'fixture', 'path'].join('\\');
    const s = scenario({
      'packages/core/src/env.js': `// ${drive}\n// ${'/ho'}me/fixture/x\n// built on ${LOCAL.host} by ${LOCAL.account}\n// FixtureWorkspace-Alpha\n// ${MARKER}\n`,
    });
    const r = gate(s);
    for (const rule of ['drive-path', 'home-path', 'host-name', 'os-account', 'internal-workspace', 'fixture-marker']) hasOpen(r, 'gate', rule, 'snapshot/packages/core/src/env.js');
    noLeak(r, LOCAL.host, LOCAL.account);
  });

  it('unpublished documents: a reference in a shipped file blocks; elsewhere it needs the owner; a broken relative link blocks', () => {
    const s = scenario({
      'packages/core/src/main.js': '// see PRIVATE_NOTES.md\n',
      'packages/core/test/main.test.js': '// see internal/plan.md\n',
      'README.md': '# Fixture\n\n[gone](internal/plan.md) [here](packages/core/index.js) [web](https://example.com/x)\n',
    });
    const r = gate(s);
    hasOpen(r, 'gate', 'unpublished-document-in-shipped-file', 'snapshot/packages/core/src/main.js');
    hasOpen(r, 'gate', 'unpublished-document', 'snapshot/packages/core/test/main.test.js');
    hasOpen(r, 'gate', 'broken-relative-link', 'snapshot/README.md');
    assert.equal(r.report.findings.filter((f) => f.rule === 'broken-relative-link').length, 1);
  });

  it('under a never-published directory, a route or a ".." that names no entry is not a document; real references still are', () => {
    // internal/ is never published. internal/plan.md and internal/.hidden exist in the commit; internal/__route does not.
    const lines = [
      "@Get('internal/__route')", "const unsafe = ['internal/..'];", // not documents: no such entry in the commit
      '// see internal/plan.md', '// see internal/.hidden', '// see internal/removed-record.md', '// see internal/__route/x.md if it existed',
    ];
    const s = scenario({ 'internal/.hidden': 'x\n', 'packages/core/test/main.test.js': `${lines.join('\n')}\n` });
    const r = gate(s);
    const at = r.report.findings.filter((f) => f.rule === 'unpublished-document' && f.path === 'snapshot/packages/core/test/main.test.js').map((f) => f.line);
    // Lines 3 to 5: an existing record, an existing hidden entry, and a record that is not in the commit (a letter first).
    assert.deepEqual(at, [3, 4, 5]);
    // Without the commit's tree the rule counts every match, as before.
    const ref = { authors: [], repositories: [], branches: [], commits: new Map(), worktrees: [], host: null, account: null, parsed: { internalNames: [], markers: [] } };
    const rule = textRules(ref, { neverPublished: ['internal/'] }).find((x) => x.rule === 'unpublished-document');
    assert.deepEqual(lines.map((l) => [...l.matchAll(rule.re)].filter((m) => rule.pred(m[0])).length), [1, 1, 1, 1, 1, 1]);
  });

  it('the files of every tarball are scanned too', () => {
    const r = gate(clean, { tarballs: packOf(clean, { 'package/lib/extra.js': `// ${AUTHOR}\n`, 'package/lib/extra.js.map': '{}\n', 'package/internal/notes.md': 'x\n' }) });
    const tgz = `tarballs/sqlorbit-core-${VERSION}.tgz/package`;
    hasOpen(r, 'gate', 'historical-address', `${tgz}/lib/extra.js`);
    hasOpen(r, 'gate', 'source-map-file', `${tgz}/lib/extra.js.map`);
    hasOpen(r, 'gate', 'never-published-file', `${tgz}/internal/notes.md`);
    noLeak(r, AUTHOR);
  });

  it('scanner bypasses: in-line suppression markers and scanner configuration files', () => {
    const s = scenario({ 'packages/core/src/a.js': `const x = 1; // ${['gitleaks', 'allow'].join(':')}\n`, 'packages/core/.gitleaksignore': 'x\n' });
    const r = gate(s);
    hasOpen(r, 'gate', 'scanner-suppression', 'snapshot/packages/core/src/a.js');
    hasOpen(r, 'gate', 'scanner-config-file', 'snapshot/packages/core/.gitleaksignore');
  });
});

describe('the inventory comes first: a snapshot that is not exactly the allowlisted export is refused, unscanned', () => {
  const refusedWith = (r, pattern) => {
    assert.equal(r.report.result, 'REFUSED', JSON.stringify(r.report.problems));
    assert.equal(r.exitCode, EXIT_CODES.REFUSED);
    assert.ok(r.report.problems.some((p) => pattern.test(p)), `${pattern}: ${r.report.problems.join('; ')}`);
    assert.deepEqual(r.report.findings, []);
    assert.deepEqual(r.report.scanners.map((x) => x.status), MANDATORY_SCANNERS.map(() => 'not-run'));
  };

  it('a missing, modified or unexpected file', () => {
    const s = scenario();
    rmSync(join(s.snapshot, 'packages', 'core', 'index.js'));
    write(s.snapshot, 'README.md', '# changed\n');
    write(s.snapshot, 'packages/core/secret.env', 'TOKEN=x\n');
    const r = gate(s);
    refusedWith(r, /^missing packages\/core\/index\.js$/);
    refusedWith(r, /^README\.md differs from its blob/);
    refusedWith(r, /^unexpected file packages\/core\/secret\.env$/);
  });

  it('a private-only file that someone copied into the export, or a never-published one', () => {
    const s = scenario();
    write(s.snapshot, 'packages/core/notes.private.md', 'x\n');
    write(s.snapshot, 'PRIVATE_NOTES.md', 'x\n');
    const r = gate(s);
    refusedWith(r, /unexpected file packages\/core\/notes\.private\.md/);
    refusedWith(r, /unexpected file PRIVATE_NOTES\.md/);
  });

  it('a private-only file or a self-hosted workflow in the release commit: the selection itself is refused', () => {
    for (const change of [{ 'packages/core/notes.private.md': 'x\n' }, { '.github/workflows/ci.yml': 'jobs:\n  test:\n    runs-on: [self-hosted, Linux]\n' }]) {
      const s = scenario(change, { exportIt: false });
      const r = gate({ ...s, snapshot: clean.snapshot });
      refusedWith(r, /^(?:allowlist|selection): .*(?:private-only file|self-hosted runner)/);
    }
  });

  it('Git metadata or history anywhere in the snapshot', () => {
    const s = scenario();
    execFileSync('git', ['init', '-q', s.snapshot], { env: gitEnv() });
    refusedWith(gate(s), /^Git metadata: \.git;/);
    const t = scenario();
    write(t.snapshot, 'packages/core/.git', 'gitdir: ../../elsewhere\n');
    refusedWith(gate(t), /^Git metadata: packages\/core\/\.git;/);
    const u = scenario();
    write(u.snapshot, 'release-binding/binding.json', '{}\n');
    refusedWith(gate(u), /release-binding\/ is present/);
  });

  it('a Git bundle, pack or index committed as a file is found by its content', () => {
    const s = scenario({ 'packages/core/fixtures/history.bundle': '# v2 git bundle\nabc refs/heads/main\n\nPACK' });
    hasOpen(gate(s), 'gate', 'git-metadata', 'snapshot/packages/core/fixtures/history.bundle');
  });

  it('a private configuration file selected by the allowlist is a finding; a template is not', () => {
    const s = scenario({ 'packages/core/.env': 'A=1\n', 'packages/core/.env.example': 'A=\n', 'packages/core/certs/server.pem': 'x\n' });
    const r = gate(s);
    hasOpen(r, 'gate', 'private-config-file', 'snapshot/packages/core/.env');
    hasOpen(r, 'gate', 'private-config-file', 'snapshot/packages/core/certs/server.pem');
    assert.ok(!r.report.findings.some((f) => f.path.endsWith('.env.example')));
  });

  it('a self-hosted workflow is found by the rules as well (defence in depth)', () => {
    const entries = [{ path: 'snapshot/.github/workflows/nightly.yml', bytes: Buffer.from('jobs:\n  t:\n    runs-on: [self-hosted]\n') }];
    const ref = { authors: [], repositories: [], branches: [], commits: new Map(), worktrees: [], host: null, account: null, credentials: new Map(), parsed: parseReferences(REFERENCES) };
    const allowlist = { neverPublished: [], never: () => null };
    const found = scanEntries({ entries, ref, allowlist, digest: (v) => sha256Of(Buffer.from(v)) });
    assert.deepEqual(found.map((f) => f.rule), ['self-hosted-workflow']);
  });

  it('tarballs that were not packed from the release commit, or do not match their manifest', () => {
    refusedWith(gate(clean, { tarballs: packOf(clean, {}, { commit: 'f'.repeat(40) }) }), /^the tarballs were packed from f{40}/);
    const pack = packOf(clean);
    writeFileSync(join(pack, `sqlorbit-core-${VERSION}.tgz`), makeTarball({ 'package/package.json': '{"name":"@sqlorbit/core"}' }));
    refusedWith(gate(clean, { tarballs: pack }), /^tarballs: .*does not match release-manifest\.json/);
  });

  it('no private reference file, or a malformed one', () => {
    refusedWith(gate(clean, { references: null }), /no private reference file/);
    refusedWith(gate(clean, { references: Buffer.from('{}') }), /^references: .*schema must be/);
    const bad = JSON.parse(REFERENCES.toString());
    bad.markers.push({ rule: 'email', category: 'x-y', pattern: 'x', flags: '' });
    refusedWith(gate(clean, { references: Buffer.from(json(bad)) }), /reuses a built-in rule name/);
    const empty = JSON.parse(REFERENCES.toString());
    empty.internalNames = ['(?:)'];
    refusedWith(gate(clean, { references: Buffer.from(json(empty)) }), /matches the empty string/);
  });
});

describe('scanners: an unavailable, failed or partial scanner is never a pass', () => {
  it('a missing scanner makes the result INCOMPLETE (exit 2), even with nothing found', () => {
    const r = gate(clean, { scanners: fakeScanners({ trufflehog: { missing: 'trufflehog was not found' } }) });
    assert.equal(r.report.result, 'INCOMPLETE');
    assert.equal(r.exitCode, 2);
    assert.deepEqual(r.report.scanners.map((s) => s.status), ['completed', 'completed', 'missing']);
    const none = gate(clean, { scanners: 'none' });
    assert.equal(none.report.result, 'INCOMPLETE');
    assert.deepEqual(none.report.scanners.map((s) => s.status), ['completed', 'not-run', 'not-run']);
  });

  it('the command: no Docker, or no local executables', () => {
    const refs = fresh('refs.json');
    writeFileSync(refs, REFERENCES);
    const allow = fresh('allow.json');
    writeFileSync(allow, clean.allowlist);
    const run = (mode, env) => {
      const out = fresh('report.json');
      const r = spawnSync(process.execPath, [PRIVACY_SCRIPT, 'scan', '--repo', clean.repo, '--commit', clean.commit, '--snapshot', clean.snapshot, '--allowlist', allow, '--references', refs, '--report', out, '--scanners', mode], { encoding: 'utf8', env: { ...process.env, ...env } });
      return { status: r.status, out: r.stdout, report: JSON.parse(readFileSync(out, 'utf8')) };
    };
    const nowhere = join(work, 'no-such-program');
    const docker = run('docker', { SQLORBIT_DOCKER: nowhere });
    assert.equal(docker.status, 2);
    assert.deepEqual(docker.report.scanners.map((s) => s.status), ['completed', 'missing', 'missing']);
    assert.match(docker.out, /scanner gitleaks missing .*Docker is not available/);
    const local = run('local', { SQLORBIT_GITLEAKS: nowhere, SQLORBIT_TRUFFLEHOG: nowhere });
    assert.equal(local.status, 2);
    assert.deepEqual(local.report.scanners.map((s) => s.status), ['completed', 'missing', 'missing']);
    assert.equal(local.report.result, 'INCOMPLETE');
  });

  it('a scanner that fails or crashes in a real run makes it INCOMPLETE', () => {
    for (const gitleaks of [(t) => ({ ...gitleaksRaw(t.files), exitCode: 2 }), (t) => ({ ...gitleaksRaw(t.files), exitCode: null, signal: 'SIGKILL' })]) {
      const r = gate(clean, { scanners: fakeScanners({ gitleaks }) });
      assert.equal(r.report.result, 'INCOMPLETE');
      assert.equal(r.report.scanners[1].status, 'failed');
    }
  });

  const files = new Map([['a.txt', Buffer.from('hello\n')], ['big.js', Buffer.alloc(30000, 120)], ['logo.svg', Buffer.from('<svg/>')]]);
  const target = { files, prefix: '/scan/' };
  const status = (v) => `${v.status}: ${v.detail}`;

  it('Gitleaks: exit code, report and summary must agree, and every byte must be scanned or skipped by name', () => {
    assert.match(status(judgeGitleaks(gitleaksRaw(files), target)), /^completed/);
    const skipped = judgeGitleaks(gitleaksRaw(files, { skipped: ['logo.svg'] }), target);
    assert.equal(skipped.status, 'completed');
    assert.deepEqual(skipped.skipped, [{ path: 'logo.svg', reason: 'global allowlist path (default configuration)' }]);
    const cases = [
      [{ ...gitleaksRaw(files), error: 'ENOENT' }, /^missing/],
      [{ ...gitleaksRaw(files), error: 'EACCES' }, /^failed: did not start/],
      [{ ...gitleaksRaw(files), exitCode: 126 }, /^failed: exit 126/],
      [{ ...gitleaksRaw(files), exitCode: null, signal: 'SIGTERM' }, /^failed: killed/],
      [{ ...gitleaksRaw(files), report: null }, /^failed: .*without a readable JSON report/],
      [{ ...gitleaksRaw(files), report: '{"a":1}' }, /^failed: .*not a list/],
      [{ ...gitleaksRaw(files), stderr: 'INF starting\n' }, /^incomplete: no "scanned ~N bytes" summary/],
      [gitleaksRaw(files, { scannedBytes: 0 }), /^incomplete: scanned 0 bytes and skipped 0 of \d+/],
      [gitleaksRaw(files, { scannedBytes: 6 }), /^incomplete: scanned 6 bytes/],
      [gitleaksRaw(files, { findings: [{ RuleID: 'x', File: '/scan/a.txt', StartLine: 1, Secret: 'hello' }], exitCode: 0 }), /^incomplete: exit 0, but/],
      [{ ...gitleaksRaw(files, { findings: [{ RuleID: 'x', File: '/scan/a.txt', StartLine: 1, Secret: 'hello' }] }), stderr: 'INF scanned ~30012 bytes\nWRN leaks found: 2\n' }, /^incomplete: exit 1, but the summary \(2\) and the report \(1\) disagree/],
      [gitleaksRaw(files, { findings: [{ RuleID: 'x', File: '/scan/a.txt', Secret: 'hello', StartLine: 'one' }] }), /^incomplete: a report entry lacks/],
      [{ ...gitleaksRaw(files), stderr: `DBG file: global allowlist path=/elsewhere/x\n${gitleaksRaw(files).stderr}` }, /^incomplete: it skipped a path outside the target/],
    ];
    for (const [raw, pattern] of cases) assert.match(status(judgeGitleaks(raw, target)), pattern);
  });

  it('TruffleHog: every file named as scanned or skipped, results counted, bytes and chunks as its chunking gives', () => {
    assert.deepEqual(trufflehogVolume([269]), { bytes: 269, chunks: 1 });
    assert.deepEqual(trufflehogVolume([30000, 0]), { bytes: 13312 + 13312 + 9520, chunks: 3 });
    assert.match(status(judgeTrufflehog(trufflehogRaw(files), target)), /^completed/);
    const skipped = judgeTrufflehog(trufflehogRaw(files, { skipped: ['logo.svg'] }), target);
    assert.equal(skipped.status, 'completed');
    assert.deepEqual(skipped.skipped, [{ path: 'logo.svg', reason: 'extension is ignored' }]);
    const hit = { DetectorName: 'Github', file: 'a.txt', Raw: 'hello' };
    const cases = [
      [{ ...trufflehogRaw(files), error: 'ENOENT' }, /^missing/],
      [{ ...trufflehogRaw(files), exitCode: 1 }, /^failed: exit 1/],
      [{ ...trufflehogRaw(files), exitCode: null, signal: 'SIGKILL' }, /^failed: killed/],
      [{ ...trufflehogRaw(files), stderr: '' }, /^incomplete: no "finished scanning" summary/],
      [trufflehogRaw(files, { unnamed: ['big.js'] }), /^incomplete: 1 file\(s\) of the target were neither scanned nor skipped/],
      [trufflehogRaw(files, { volume: { bytes: 0, chunks: 0 } }), /^incomplete: scanned 0 bytes in 0 chunks/],
      [trufflehogRaw(files, { volume: { chunks: 99 } }), /^incomplete: .*in 99 chunks/],
      [{ ...trufflehogRaw(files), stdout: 'not json\n' }, /^incomplete: an output line is not JSON/],
      [trufflehogRaw(files, { findings: [hit], exitCode: 0 }), /^incomplete: exit 0 disagrees with 1 result/],
      [trufflehogRaw(files, { findings: [hit], volume: { unverified_secrets: 3 } }), /^incomplete: the summary counts 3 result\(s\), the output has 1/],
      [{ ...trufflehogRaw(files), stderr: `${JSON.stringify({ msg: 'scanning file', path: '/elsewhere/a' })}\n${trufflehogRaw(files).stderr}` }, /^incomplete: it named a file outside the target/],
    ];
    for (const [raw, pattern] of cases) assert.match(status(judgeTrufflehog(raw, target)), pattern);
  });
});

describe('finding exceptions: exact, reviewed entries only; none is approved here', () => {
  const drive = ['C:', 'fixture', 'example'].join('\\');
  const s = scenario({ 'packages/core/test/main.test.js': `const host = 'db.example.invalid';\nconst p = '${drive}';\nconst d = 2;\n` });
  const first = gate(s);
  const target = first.report.findings.filter((f) => f.rule === 'drive-path');

  it('an entry for each finding, exactly, lets the gate pass; the report names the exception file', () => {
    assert.equal(target.length, 1);
    assert.equal(first.report.result, 'BLOCKED');
    const ex = exceptionsFor(first, target);
    const r = gate(approve(s, ex), { exceptions: ex });
    assert.equal(r.report.result, 'PASS', JSON.stringify(openOf(r)));
    assert.equal(r.report.findings[0].exception, 'E-001');
    assert.deepEqual(r.report.exceptions, { sha256: sha256Of(ex), entries: 1, applied: 1, stale: [] });
  });

  it('an entry cannot suppress another finding: the same value elsewhere, a changed value, a moved line, another rule', () => {
    const ex = exceptionsFor(first, target);
    const elsewhere = scenario({ 'packages/core/test/main.test.js': `const host = 'db.example.invalid';\nconst p = '${drive}';\nconst d = 2;\n`, 'packages/core/test/other.test.js': `const p = '${drive}';\n` });
    hasOpen(gate(approve(elsewhere, ex), { exceptions: ex }), 'gate', 'drive-path', 'snapshot/packages/core/test/other.test.js');
    const changed = scenario({ 'packages/core/test/main.test.js': `const host = 'db.example.invalid';\nconst p = '${drive}2';\nconst d = 2;\n` });
    const c = gate(approve(changed, ex), { exceptions: ex });
    hasOpen(c, 'gate', 'drive-path');
    assert.deepEqual(c.report.exceptions.stale, ['E-001']);
    const moved = scenario({ 'packages/core/test/main.test.js': `// one inserted line\nconst host = 'db.example.invalid';\nconst p = '${drive}';\nconst d = 2;\n` });
    const m = gate(approve(moved, ex), { exceptions: ex });
    hasOpen(m, 'gate', 'drive-path');
    assert.deepEqual(m.report.exceptions.stale, ['E-001']);
    const context = scenario({ 'packages/core/test/main.test.js': `const host = 'db.example.invalid';\nconst p = '${drive}'; // edited\nconst d = 2;\n` });
    assert.deepEqual(gate(approve(context, ex), { exceptions: ex }).report.exceptions.stale, ['E-001'], 'a changed line is another context');
    const another = scenario({ 'packages/core/test/main.test.js': `const host = 'db.example.invalid';\nconst p = '${drive}'; const q = '${'/ho'}me/x';\nconst d = 2;\n` });
    const exAnother = exceptionsFor(gate(another), gate(another).report.findings.filter((f) => f.rule === 'drive-path'));
    const a = gate(approve(another, exAnother), { exceptions: exAnother });
    assert.deepEqual(openOf(a), ['gate:home-path snapshot/packages/core/test/main.test.js:2']);
  });

  it('a stale entry blocks, even when every finding is excepted', () => {
    const extra = { ...target[0], line: 3 };
    const exStale = exceptionsFor(first, [target[0], extra]);
    const r = gate(approve(s, exStale), { exceptions: exStale });
    assert.equal(r.report.result, 'BLOCKED');
    assert.equal(r.report.summary.open, 0);
    assert.deepEqual(r.report.exceptions.stale, ['E-002']);
  });

  it('malformed, duplicated, broad, unexceptable or foreign entries refuse the whole file', () => {
    const one = JSON.parse(exceptionsFor(first, target).toString());
    const variant = (edit) => {
      const x = structuredClone(one);
      edit(x);
      return Buffer.from(json(x));
    };
    const cases = [
      [Buffer.from('not json'), /not valid JSON/],
      [variant((x) => { x.schema = 'other'; }), /schema must be/],
      [variant((x) => { x.approvedBy = 'me'; }), /unrecognized key\(s\) approvedBy/],
      [variant((x) => { x.digestKeyId = '0'.repeat(16); }), /not this run's digest key/],
      [variant((x) => { delete x.entries[0].contextDigest; }), /must have exactly the fields/],
      [variant((x) => { x.entries[0].path = 'snapshot/packages/core/test/*.js'; }), /one exact file path/],
      [variant((x) => { x.entries[0].path = 'snapshot/packages/'; }), /one exact file path/],
      [variant((x) => { x.entries[0].path = 'packages/core/test/main.test.js'; }), /under snapshot\/ or tarballs\//],
      [variant((x) => { x.entries[0].rule = 'drive-*'; }), /one exact rule name/],
      [variant((x) => { x.entries[0].line = 0; }), /line must be 1 or more/],
      [variant((x) => { x.entries[0].occurrence = 0; }), /occurrence must be 1 or more/],
      [variant((x) => { x.entries[0].valueDigest = 'abc'; }), /valueDigest must be 64 hex digits/],
      [variant((x) => { x.entries[0].reason = ''; }), /reason must say why/],
      [variant((x) => { x.entries[0].source = 'other-scanner'; }), /source must be one of/],
      [variant((x) => { x.entries.push({ ...x.entries[0] }); }), /duplicate id\(s\) E-001.*two entries name the same finding/],
      [variant((x) => { x.entries.push({ ...x.entries[0], id: 'E-002' }); }), /two entries name the same finding/],
      ...UNEXCEPTABLE_RULES.map((rule) => [variant((x) => { x.entries[0].rule = rule; }), new RegExp(`${rule} findings cannot be excepted`)]),
      [variant((x) => { x.entries[0].rule = 'credential-reference/FX1'; }), /cannot be excepted/],
    ];
    for (const [bytes, pattern] of cases) {
      const r = gate(s, { exceptions: bytes });
      assert.equal(r.report.result, 'REFUSED', String(pattern));
      assert.ok(r.report.problems.some((p) => p.startsWith('exceptions: ') && pattern.test(p)), `${pattern}: ${r.report.problems.join('; ')}`);
    }
  });
});

describe('exception authorization: only an approved file, named by the owner-signed approval manifest of this commit', () => {
  const drive = ['C:', 'fixture', 'auth'].join('\\');
  const s = scenario({ 'packages/core/test/main.test.js': `const host = 'db.example.invalid';\nconst p = '${drive}';\nconst d = 2;\n` });
  const first = gate(s);
  const target = first.report.findings.filter((f) => f.rule === 'drive-path');
  const ex = exceptionsFor(first, target);
  const refusedWith = (r, pattern) => {
    assert.equal(r.report.result, 'REFUSED', JSON.stringify(r.report.problems));
    assert.equal(r.exitCode, EXIT_CODES.REFUSED);
    assert.equal(r.report.summary.excepted, 0, 'nothing is excepted by a refused file');
    assert.ok(r.report.problems.some((p) => p.startsWith('exceptions: not authorized: ') && pattern.test(p)), `${pattern}: ${r.report.problems.join('; ')}`);
  };
  const variant = (edit) => {
    const x = JSON.parse(ex.toString());
    edit(x);
    return Buffer.from(json(x));
  };

  it('positive control, under the modelled assumptions only: the approved file, approved for this commit, passes', () => {
    assert.equal(target.length, 1);
    const r = gate(approve(s, ex), { exceptions: ex });
    assert.equal(r.report.result, 'PASS', JSON.stringify({ problems: r.report.problems, open: openOf(r) }));
    assert.equal(r.report.summary.excepted, 1);
  });

  it('an unapproved proposal refuses, even when a signed manifest names it: NOT APPROVED, NOT ACTIVE, unreviewed entries', () => {
    const proposal = variant((x) => { x.status = 'PROPOSAL, NOT APPROVED, NOT ACTIVE. No release may use this file.'; });
    refusedWith(gate(approve(s, proposal), { exceptions: proposal }), /status is "PROPOSAL, NOT APPROVED, NOT ACTIVE\. No release may use this file\.", not "APPROVED"/);
    for (const status of ['NOT APPROVED', 'approved', 'APPROVED ', 'test fixture, not reviewed', '']) {
      const b = variant((x) => { x.status = status; });
      refusedWith(gate(approve(s, b), { exceptions: b }), /not "APPROVED": a proposal or an unapproved file is never applied/);
    }
    for (const edit of [
      (x) => { x.entries[0].reviewed = 'NOT REVIEWED: awaiting the owner (D-6)'; },
      (x) => { x.entries[0].reason = 'PROPOSED, NOT APPROVED. A synthetic fixture value.'; },
      (x) => { x.entries[0].reviewed = 'Approved by <name> on <date>'; },
      (x) => { x.entries[0].reviewed = 'Approved by ______ on ______'; },
    ]) {
      const b = variant(edit);
      refusedWith(gate(approve(s, b), { exceptions: b }), /entries E-001 are marked unapproved, or their review record is a placeholder/);
    }
  });

  it('a caller cannot activate a file by passing it: no manifest, no record, an invalid manifest', () => {
    const bare = scenario({ 'packages/core/test/main.test.js': `const host = 'db.example.invalid';\nconst p = '${drive}';\nconst d = 2;\n` });
    refusedWith(gate(bare, { exceptions: exceptionsFor(gate(bare), gate(bare).report.findings.filter((f) => f.rule === 'drive-path')) }), /has no owner approval manifest/);
    refusedWith(gate(approve(s, ex, { edit: (a) => { delete a.owner.privacyExceptions; } }), { exceptions: ex }), /approves no exception file \(approval\.owner\.privacyExceptions is missing\)/);
    write(s.repo, APPROVAL_PATH, '{ not json');
    refusedWith(gate(commitAs(s, OWNER_KEY, 'broken manifest'), { exceptions: ex }), /the owner approval manifest is not valid JSON/);
  });

  it('an incomplete or placeholder approval record refuses: owner, date, fields', () => {
    for (const name of [undefined, '', '<name>', '______________________', 'Owner Name', 'TBD']) {
      refusedWith(gate(approve(s, ex, { edit: (a) => { a.owner.name = name; } }), { exceptions: ex }), /names no owner \(approval\.owner\.name is missing, blank or a placeholder\)/);
    }
    for (const date of ['', '<date>', '2026-02-30', '2026-13-01', '28.11.2026']) {
      refusedWith(gate(approve(s, ex, { edit: (a) => { a.owner.privacyExceptions.date = date; } }), { exceptions: ex }), /privacyExceptions\.date must be a calendar date/);
    }
    refusedWith(gate(approve(s, ex, { edit: (a) => { a.owner.privacyExceptions.entries = 1; } }), { exceptions: ex }), /must have exactly the fields sha256, snapshotTree, allowlistSha256, date/);
    refusedWith(gate(approve(s, ex, { edit: (a) => { delete a.owner.privacyExceptions.allowlistSha256; } }), { exceptions: ex }), /must have exactly the fields/);
  });

  it('a forged approval refuses: an unsigned commit, another key, no signers, a manifest changed in another commit', () => {
    refusedWith(gate(approve(s, ex, { key: null }), { exceptions: ex }), /not signed by a key of the owner's allowed signers/);
    refusedWith(gate(approve(s, ex, { key: OTHER_KEY }), { exceptions: ex }), /not signed by a key of the owner's allowed signers/);
    const approved = approve(s, ex);
    for (const signers of [null, '', '  ']) refusedWith(gate(approved, { exceptions: ex, signers }), /cannot be authenticated: no owner allowed signers \(SQLORBIT_EBSA_OWNER_SIGNERS\)/);
    refusedWith(gate(approved, { exceptions: ex, signers: signerLineOf(OTHER_KEY) }), /not signed by a key of the owner's allowed signers/);
    refusedWith(gate(commitAs(approved, OWNER_KEY, 'later, signed, without the manifest'), { exceptions: ex }), /last changed in another commit than the signed release commit/);
  });

  it('a modified file or an extra entry is another file: the owner approved neither', () => {
    const approved = approve(s, ex);
    const modified = variant((x) => { x.entries[0].reason = 'synthetic fixture value, reworded after approval'; });
    refusedWith(gate(approved, { exceptions: modified }), /the owner approved another exception file: its SHA-256 differs/);
    const extra = variant((x) => { x.entries.push({ ...x.entries[0], id: 'E-002', line: 3 }); });
    refusedWith(gate(approved, { exceptions: extra }), /the owner approved another exception file/);
    const fewer = variant((x) => { x.entries = []; });
    refusedWith(gate(approved, { exceptions: fewer }), /the owner approved another exception file/);
  });

  it('an approval for another release identity refuses: another snapshot tree, another allowlist, another repository', () => {
    const other = scenario({ 'packages/core/test/main.test.js': `const host = 'db.example.invalid';\nconst p = '${drive}';\nconst d = 3;\n` });
    refusedWith(gate(approve(s, ex, { tree: gate(other).report.snapshot.tree }), { exceptions: ex }), /approved the exceptions for snapshot tree "[0-9a-f]{40}", not this one/);
    refusedWith(gate(approve(s, ex, { edit: (a) => { a.owner.privacyExceptions.allowlistSha256 = '0'.repeat(64); } }), { exceptions: ex }), /approved the exceptions for another allowlist/);
    // The digest key is the private repository's root commit: a file made for another repository is refused as before.
    const foreign = variant((x) => { x.digestKeyId = '0'.repeat(16); });
    const r = gate(approve(s, foreign), { exceptions: foreign });
    assert.equal(r.report.result, 'REFUSED');
    assert.ok(r.report.problems.some((p) => /not this run's digest key/.test(p)), r.report.problems.join('; '));
  });

  it('an approved file still cannot reach an unapproved category or an unrelated finding', () => {
    // An entry for another finding: stale, and the finding it was meant for stays open.
    const unrelated = exceptionsFor(first, [{ ...target[0], line: 3 }]);
    const r = gate(approve(s, unrelated), { exceptions: unrelated });
    assert.equal(r.report.result, 'BLOCKED');
    assert.deepEqual(r.report.exceptions.stale, ['E-001']);
    hasOpen(r, 'gate', 'drive-path');
    // A rule that is never excepted is refused before any approval is looked at.
    const unexceptable = exceptionsFor(first, target, { rule: UNEXCEPTABLE_RULES[0] });
    const u = gate(approve(s, unexceptable), { exceptions: unexceptable });
    assert.equal(u.report.result, 'REFUSED');
    assert.ok(u.report.problems.some((p) => /cannot be excepted/.test(p)), u.report.problems.join('; '));
  });

  it('the command line takes the signers from SQLORBIT_EBSA_OWNER_SIGNERS only, and refuses without them', () => {
    const approved = approve(s, ex);
    const files = { allowlist: fresh('allowlist.json'), exceptions: fresh('exceptions.json'), references: fresh('references.json') };
    writeFileSync(files.allowlist, approved.allowlist);
    writeFileSync(files.exceptions, ex);
    writeFileSync(files.references, REFERENCES);
    const env = {};
    for (const [k, v] of Object.entries(process.env)) if (!/^SQLORBIT_/i.test(k)) env[k] = v;
    const report = fresh('cli-report.json');
    const r = spawnSync(process.execPath, [PRIVACY_SCRIPT, 'scan', '--repo', approved.repo, '--snapshot', approved.snapshot, '--commit', approved.commit, '--allowlist', files.allowlist,
      '--references', files.references, '--exceptions', files.exceptions, '--scanners', 'none', '--report', report], { encoding: 'utf8', env });
    assert.equal(r.status, 2, `${r.stdout}${r.stderr}`);
    assert.match(r.stdout, /REFUSED exceptions: not authorized: the approval cannot be authenticated: no owner allowed signers/);
    assert.match(r.stdout, /PRIVACY GATE: REFUSED/);
  });
});

describe('references', () => {
  it('owner/name is read from every remote URL form, and a local path is not a repository', () => {
    // The scp and ssh forms and a drive path are built at run time, so that this file names no address or drive path.
    const user = ['git', 'github.com'].join('@');
    for (const url of ['https://github.com/o/r.git', 'https://github.com/o/r', `${user}:o/r.git`, `ssh://${user}/o/r`]) assert.equal(repositoryOf(url), 'o/r', url);
    assert.equal(repositoryOf('/tmp/some/dir'), null);
    assert.equal(repositoryOf(['E:', 'work', 'repo'].join('/')), null);
  });
});
