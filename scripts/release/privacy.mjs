#!/usr/bin/env node
/**
 * Privacy gate for the public snapshot of a release (scripts/release/snapshot.mjs). The allowlist and every finding
 * exception need the owner's approval, and exceptions name one exact finding each; there is no file, directory or rule
 * exclusion.
 *
 *   node scripts/release/privacy.mjs scan --snapshot DIR --commit R --allowlist FILE --report FILE
 *        [--tarballs DIR] [--references FILE] [--exceptions FILE] [--scanners docker|local|none] [--repo DIR]
 *
 * 1. Inventory, before anything is scanned. DIR must be exactly the allowlisted blobs of R (snapshot.mjs export): no
 *    missing, modified or extra file, no Git metadata (.git anywhere), no release binding, no link or special file,
 *    and a selection that snapshot.mjs accepts (no private-only file, no self-hosted workflow). --tarballs is the
 *    output of `release.mjs pack --commit R`, checked against its manifest. Anything wrong: REFUSED, nothing scanned.
 * 2. The gate's rules over every snapshot file and every file of every tarball. Reference values that cannot be
 *    committed to a public file come from the private repository at run time (authors, remotes, branches, commits,
 *    worktree names) and from the private reference file (--references, default PRIVATE_REFERENCES), which holds
 *    patterns and SHA-256 digests only, never a value.
 * 3. Gitleaks and TruffleHog over the same two directories, offline and without verification, as pinned Docker images
 *    (--scanners docker, the default) or as local executables (--scanners local). A docker scanner runs only from the
 *    image its pin names (SCANNER_PINS: the image ID or registry digest that ci.yml also pins), started by that
 *    immutable reference; an image whose ID differs is not run, and the scanner is missing. Each run must exit with a code that
 *    agrees with its findings, and must report having scanned exactly the bytes on disk; a missing, crashed or partial
 *    scanner is INCOMPLETE, never a pass. --scanners none runs the rules only, and the result is INCOMPLETE.
 * 4. Exceptions (--exceptions, schema sqlorbit-privacy-exceptions/1): each names one finding by source, rule, path,
 *    line, occurrence, value digest and context digest. A malformed, duplicated, broad or unexceptable entry refuses
 *    the whole file; an entry that matches no finding is stale and blocks. An exception file is applied only if it is
 *    approved (exceptionAuthorizationProblems): its status is exactly APPROVED and no field says it is not; the owner's
 *    approval manifest in R names its SHA-256, this snapshot's tree and this allowlist, with a real name and a date;
 *    and R is signed by a key of the owner's allowed signers (SQLORBIT_EBSA_OWNER_SIGNERS), with the manifest last
 *    changed in R. Anything else REFUSES the run: a proposal is never applied, and a caller cannot activate one by
 *    passing --exceptions.
 *
 * Result PASS (exit 0), BLOCKED (open finding or stale exception, exit 1), INCOMPLETE (a scanner did not complete,
 * exit 2) or REFUSED (inventory or input refused, exit 2). The report (schema sqlorbit-privacy-report/1) is
 * deterministic: the same inputs give the same bytes. No value is printed or written: a finding names its rule, file
 * and line, and an HMAC-SHA256 digest of the value keyed by the root commit of the private repository. Raw scanner
 * output, which holds the values, stays in a temporary directory that is removed before the report is written.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir, userInfo } from 'node:os';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPROVAL_PATH, ReleaseError, SIGNERS_ENV, gitRepository, readTarball, sha256Of } from './lib.mjs';
import { DESTINATION_PATH, parseDestination } from './public-repository.mjs';
import {
  BINDING_DIR, MANDATORY_SCANNERS, PRIVACY_REPORT_SCHEMA, gitTreeId, isSafePath, parseAllowlist, privateOnlyReason, readPackOutput, selectSnapshot,
  serialize, snapshotDirectoryProblems, treeEntries, usesSelfHostedRunner,
} from './snapshot.mjs';

export const GATE_ID = 'sqlorbit-public-privacy-gate/1';
export const EXCEPTIONS_SCHEMA = 'sqlorbit-privacy-exceptions/1';
export const REFERENCES_SCHEMA = 'sqlorbit-privacy-references/1';
/** The private reference file. Its *.private.* name keeps it out of the snapshot (PRIVATE_ONLY in snapshot.mjs). */
export const PRIVATE_REFERENCES = 'scripts/release/privacy-references.private.json';
/** The scanner images of Steps 264 to 270. A local image is used as it is; nothing is pulled. */
export const SCANNER_IMAGES = Object.freeze({ gitleaks: 'zricethezav/gitleaks:v8.30.1', trufflehog: 'trufflesecurity/trufflehog:3.90.8' });
/**
 * The immutable identity of each scanner image: the registry digest ci.yml pulls ("pin NAME DIGEST IMAGE-ID TAG") and
 * the image ID it checks. A tag can be moved, so the docker runtime trusts these, not the tag.
 * tests/ci/privacy-scanner-enforcement.test.mjs keeps ci.yml and these pins equal.
 */
export const SCANNER_PINS = Object.freeze({
  gitleaks: Object.freeze({
    image: SCANNER_IMAGES.gitleaks,
    digest: 'sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f',
    imageId: 'sha256:4b81af4c7b4159acfdbbbfede6647bf49b4c9f24dc2a2bbd4581f39d5223fcfa',
  }),
  trufflehog: Object.freeze({
    image: SCANNER_IMAGES.trufflehog,
    digest: 'sha256:5dc064868ba7933601b5cbaea6954954d524ddd5dc6222a9667acea70068bf7d',
    imageId: 'sha256:49d6b9258477a154d216a458d5a995cf0a5fa95d1d0773279d76a7c75d4f55ef',
  }),
});
export const EXIT_CODES = Object.freeze({ PASS: 0, BLOCKED: 1, INCOMPLETE: 2, REFUSED: 2 });
const SCANNER_TIMEOUT_MS = 10 * 60_000;

/** Stated with every result. The scanner limits are those measured in Steps 267 and 270. */
export const PRIVACY_LIMITATIONS = Object.freeze([
  'A clean result does not show that there are no secrets. In Steps 267 and 270, Gitleaks missed 6 of 20 and 5 of 20 freshly generated random hexadecimal values, TruffleHog reported none of them, and neither scanner reported seven of the eight HTTP token sample forms in a plain list.',
  'The credential references find only the exact values whose digests the private reference file lists, and only as whole tokens. No scan shows whether a value was ever a live credential.',
  'Scanners run offline and without verification: a finding is not a confirmed credential. TruffleHog reports some findings at line 1; the gate moves a finding to the line that holds its value and keeps the reported line otherwise.',
  'Only the exported snapshot and the files of the given tarballs are scanned: not Git history, not images, and nothing else. The reference set reads private Git metadata (authors, remotes, branches, commits, worktrees), not the content of the history.',
  'Digests are keyed by the root commit of the private repository: a report or an exception file does not reveal a value, but anyone with the private repository can confirm a guessed value.',
]);

const SHA256 = /^[0-9a-f]{64}$/;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const byteOrder = (x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y));
const gitOut = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 30 });
const nonEmptyLines = (s) => s.split('\n').map((l) => l.trim()).filter(Boolean);

// ---------------------------------------------------------------------------------------------------
// Private references

/** owner/name of a remote URL (https, ssh or scp form), or null for a local path. */
export function repositoryOf(url) {
  const m = /^(?:[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?[^/]+\/|[^@:/\s]+@[^:/\s]+:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(String(url).trim());
  return m ? `${m[1]}/${m[2]}` : null;
}

const REFERENCE_KEYS = ['schema', 'status', 'credentialDigests', 'internalNames', 'markers', 'repositories'];
const DIGEST_KEYS = ['id', 'sha256', 'length', 'locator'];
const MARKER_KEYS = ['rule', 'category', 'pattern', 'flags'];
const compiles = (pattern, flags) => {
  try {
    const re = new RegExp(pattern, flags);
    return !re.test('') ? re : null;
  } catch {
    return null;
  }
};

/**
 * The private reference file (schema sqlorbit-privacy-references/1). Every key but `status` is required. Refused: an
 * unknown key, a digest that is not 64 hex digits, a duplicate, a pattern that does not compile or matches the empty
 * string, and a marker rule that reuses a built-in rule name.
 */
export function parseReferences(bytes) {
  let r;
  try {
    r = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new ReleaseError('references', 'the private reference file is not valid JSON');
  }
  if (!isObject(r)) throw new ReleaseError('references', 'the private reference file must be a JSON object');
  const p = [];
  const unknown = Object.keys(r).filter((k) => !REFERENCE_KEYS.includes(k));
  if (unknown.length) p.push(`unrecognized key(s) ${unknown.join(', ')}`);
  if (r.schema !== REFERENCES_SCHEMA) p.push(`schema must be "${REFERENCES_SCHEMA}"`);
  if ('status' in r && typeof r.status !== 'string') p.push('status must be a string');
  for (const k of REFERENCE_KEYS.slice(2)) if (!Array.isArray(r[k])) p.push(`${k} must be an array`);
  if (p.length) throw new ReleaseError('references', p.join('; '));
  for (const d of r.credentialDigests) {
    const extra = isObject(d) ? Object.keys(d).filter((k) => !DIGEST_KEYS.includes(k)) : [];
    if (!isObject(d) || extra.length || !/^[A-Za-z0-9-]{1,32}$/.test(d.id ?? '') || !SHA256.test(d.sha256 ?? '') || !Number.isSafeInteger(d.length) || d.length < 12 || d.length > 256 ||
      ('locator' in d && !isSafePath(d.locator))) p.push(`credentialDigests entry ${JSON.stringify(d?.id)} is malformed (id, sha256, length 12 to 256, optional locator)`);
  }
  for (const k of ['id', 'sha256']) {
    const vals = r.credentialDigests.map((d) => d?.[k]);
    if (new Set(vals).size !== vals.length) p.push(`credentialDigests has a duplicate ${k}`);
  }
  for (const n of r.internalNames) if (typeof n !== 'string' || !compiles(n, 'g')) p.push(`internalNames pattern ${JSON.stringify(n)} does not compile or matches the empty string`);
  const builtIn = new Set(BUILT_IN_RULES);
  for (const m of r.markers) {
    const extra = isObject(m) ? Object.keys(m).filter((k) => !MARKER_KEYS.includes(k)) : [];
    if (!isObject(m) || extra.length || !/^[a-z][a-z0-9-]{2,40}$/.test(m.rule ?? '') || !/^[a-z][a-z0-9-]{2,40}$/.test(m.category ?? '') || !['', 'i'].includes(m.flags ?? null) ||
      typeof m.pattern !== 'string' || !compiles(m.pattern, `g${m.flags}`)) p.push(`markers entry ${JSON.stringify(m?.rule)} is malformed (rule, category, pattern, flags "" or "i")`);
    else if (builtIn.has(m.rule)) p.push(`markers entry ${m.rule} reuses a built-in rule name`);
  }
  const rules = r.markers.map((m) => m?.rule);
  if (new Set(rules).size !== rules.length) p.push('markers has a duplicate rule');
  for (const x of r.repositories) if (typeof x !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(x)) p.push(`repositories entry ${JSON.stringify(x)} is not owner/name`);
  if (p.length) throw new ReleaseError('references', p.join('; '));
  return Object.freeze(r);
}

/** Names too common to stand for this machine or account: the host-name and account rules are off for them. */
const GENERIC_NAMES = new Set(['admin', 'administrator', 'build', 'builder', 'ci', 'default', 'docker', 'guest', 'home', 'localhost', 'node', 'root', 'runner', 'test', 'ubuntu', 'user', 'vagrant']);

/**
 * The reference set of one run: private Git metadata of `repo` (never file content of the history), this machine's
 * names, and the private reference file. Kept in memory; the report holds counts and the digest key's ID only.
 * `local` replaces this machine's host and account names (tests); an empty name turns its rule off.
 */
export function localNames() {
  let account = '';
  try {
    account = userInfo().username;
  } catch {
    // no account name: the rule is off
  }
  return { host: hostname(), account };
}

export function collectReferences({ repo, commit, references, local = localNames() }) {
  const parsed = parseReferences(references);
  const authors = [...new Set(nonEmptyLines(gitOut(repo, ['log', '--all', '--format=%ae%n%ce'])).map((e) => e.toLowerCase()))]
    .filter((e) => e.includes('@') && !/noreply/i.test(e)).sort(byteOrder);
  const urls = nonEmptyLines(gitOut(repo, ['remote'])).flatMap((r) => nonEmptyLines(gitOut(repo, ['remote', 'get-url', '--all', r])));
  const repositories = [...new Set([...urls.map(repositoryOf).filter(Boolean), ...parsed.repositories])].sort(byteOrder);
  const branches = [...new Set([
    ...nonEmptyLines(gitOut(repo, ['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads'])),
    ...nonEmptyLines(gitOut(repo, ['for-each-ref', '--format=%(refname:lstrip=3)', 'refs/remotes'])),
  ])].filter((b) => b.includes('/') && b !== 'HEAD').sort(byteOrder);
  const commits = new Map();
  for (const c of [...nonEmptyLines(gitOut(repo, ['rev-list', '--all'])), commit]) {
    const k = c.slice(0, 7);
    if (!commits.has(k)) commits.set(k, new Set());
    commits.get(k).add(c);
  }
  const roots = nonEmptyLines(gitOut(repo, ['rev-list', '--max-parents=0', commit])).sort(byteOrder);
  const worktrees = [...new Set(nonEmptyLines(gitOut(repo, ['worktree', 'list', '--porcelain'])).filter((l) => l.startsWith('worktree '))
    .map((l) => basename(l.slice('worktree '.length).replace(/[\\/]+$/, ''))))]
    .filter((n) => n.length >= 6 && /[-_]/.test(n) && !/^sqlorbit$/i.test(n)).sort(byteOrder);
  const host = local.host ?? '';
  const account = local.account ?? '';
  const usable = (n) => n.length >= 3 && !GENERIC_NAMES.has(n.toLowerCase());
  const key = createHash('sha256').update(`${GATE_ID}\n${roots.join('\n')}`).digest();
  return {
    parsed,
    sha256: sha256Of(Buffer.from(references)),
    key,
    keyId: createHash('sha256').update('key-id\n').update(key).digest('hex').slice(0, 16),
    authors,
    repositories,
    branches,
    commits,
    worktrees,
    host: usable(host) ? host : null,
    account: usable(account) ? account : null,
    credentials: new Map(parsed.credentialDigests.map((d) => [d.sha256, d])),
    counts: {
      authorAddresses: authors.length, repositories: repositories.length, branches: branches.length, commits: [...commits.values()].reduce((n, s) => n + s.size, 0),
      worktreeNames: worktrees.length, credentialDigests: parsed.credentialDigests.length, internalNames: parsed.internalNames.length, markers: parsed.markers.length,
      hostNameRule: usable(host), accountRule: usable(account),
    },
  };
}

// ---------------------------------------------------------------------------------------------------
// Rules

/** Rule names of the gate itself. Exceptions name these (or a scanner's rule); markers may not reuse them. */
export const BUILT_IN_RULES = Object.freeze([
  'historical-address', 'email', 'credential-reference', 'private-key', 'token-format', 'host-name', 'os-account', 'drive-path', 'home-path',
  'internal-workspace', 'private-repository', 'other-owner-repository', 'unverified-destination', 'private-branch', 'ci-run-number', 'private-commit',
  'unpublished-document-in-shipped-file', 'unpublished-document', 'scanner-suppression', 'broken-relative-link', 'source-map-file',
  'private-config-file', 'scanner-config-file', 'private-only-file', 'never-published-file', 'self-hosted-workflow', 'git-metadata',
]);
/**
 * Never excepted: each is a file that must not be published, a known private credential, a scanner bypass, or a
 * reference to a public destination the owner has not verified (only VERIFIED in public-repository.json ends that).
 */
export const UNEXCEPTABLE_RULES = Object.freeze(['credential-reference', 'git-metadata', 'never-published-file', 'private-only-file', 'scanner-config-file', 'scanner-suppression', 'self-hosted-workflow', 'unverified-destination']);

/** Addresses that reach nobody: reserved names (RFC 2606, RFC 6761) and GitHub's no-reply addresses. */
const RESERVED_MAIL = /@(?:(?:[\w-]+\.)*(?:test|example|invalid|localhost)|example\.(?:com|org|net)|users\.noreply\.github\.com)$/i;
/** Files that hold credentials or local configuration by their name. A template (.example, .sample, .template) is not one. */
const PRIVATE_CONFIG = /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.npmrc|\.yarnrc(?:\.yml)?|\.pypirc|\.netrc|\.git-credentials|\.dockercfg|id_(?:rsa|dsa|ecdsa|ed25519)|credentials\.json|settings\.local\.json|[^/]+\.(?:pem|key|p12|pfx|jks|keystore|kdbx))$|(?:^|\/)(?:\.claude|\.docker|\.ssh|\.aws)\//;
const TEMPLATE = /\.(?:example|sample|template)$/;
const SCANNER_CONFIG = /(?:^|\/)(?:\.gitleaks\.toml|\.gitleaksignore|\.trufflehogignore|\.secretsignore)$/;
/** In-line markers that make a scanner skip a line. Gitleaks runs with --ignore-gitleaks-allow; TruffleHog has no such switch. */
const SUPPRESSION = new RegExp(['gitleaks', 'trufflehog'].map((s, i) => `${s}:${i ? 'ignore' : 'allow'}`).join('|'), 'gi');
/** A shipped file: in a tarball, or a package's sources, README, manifest or entry point in the snapshot. */
const shipped = (path) => path.startsWith('tarballs/') || /^snapshot\/packages\/[^/]+\/(?:src\/|README\.md$|package\.json$|index\.)/.test(path);

/**
 * The text rules of one run, from the Step 264 prototype. Class "block" is a finding that must be removed or
 * excepted; "owner-decision" is a reference that needs the owner's decision (D-2, D-6, D-13): it blocks as well.
 */
export function textRules(ref, allowlist) {
  const rules = [];
  const rule = (name, category, cls, re, pred = null, where = null) => rules.push({ rule: name, category, class: cls, re, pred, where });
  if (ref.authors.length) rule('historical-address', 'personal-address', 'block', new RegExp(ref.authors.map(esc).join('|'), 'gi'));
  rule('email', 'personal-address', 'block', /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, (m) => !RESERVED_MAIL.test(m) && !ref.authors.includes(m.toLowerCase()));
  rule('private-key', 'credential', 'block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/g);
  rule('token-format', 'credential', 'block', /\b(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{20,}|npm_[A-Za-z0-9]{36}|xox[baprs]-[A-Za-z0-9-]{10,}|sk-[A-Za-z0-9]{32,}|AIza[0-9A-Za-z_-]{35})\b/g);
  if (ref.host) rule('host-name', 'local-environment', 'block', new RegExp(`(?<![A-Za-z0-9])${esc(ref.host)}(?![A-Za-z0-9])`, 'gi'));
  if (ref.account) rule('os-account', 'local-environment', 'block', new RegExp(`(?<![A-Za-z])${esc(ref.account)}(?![A-Za-z])`, 'g'));
  rule('drive-path', 'local-environment', 'block', /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s'"`)\]]{2,}/g, (m) => !/^[a-z]:\/\//i.test(m));
  rule('home-path', 'local-environment', 'block', /(?:\/Users\/|\/home\/|\\Users[\\]|AppData[\\/])[^\s'"`)]*/g);
  for (const n of ref.parsed.internalNames) rule('internal-workspace', 'internal-reference', 'block', new RegExp(n, 'g'));
  if (ref.worktrees.length) rule('internal-workspace', 'internal-reference', 'block', new RegExp(`(?<![A-Za-z0-9])(?:${ref.worktrees.map(esc).join('|')})(?![A-Za-z0-9])`, 'gi'));
  for (const m of ref.parsed.markers) rule(m.rule, m.category, 'block', new RegExp(m.pattern, `g${m.flags}`));
  rule('scanner-suppression', 'scanner-integrity', 'block', SUPPRESSION);
  // The public destination (scripts/release/public-repository.json in the snapshot, D-2): while it is a CANDIDATE,
  // each reference to it is a finding that only the owner's verification ends; once VERIFIED, it is the public
  // repository and no longer "another repository of the owner".
  const dest = ref.destination ?? null;
  if (dest && dest.status !== 'VERIFIED') rule('unverified-destination', 'public-destination', 'owner-decision', new RegExp(`(?<![A-Za-z0-9_.-])${esc(dest.slug)}(?![A-Za-z0-9_-])`, 'gi'));
  if (ref.repositories.length) {
    rule('private-repository', 'private-repository', 'owner-decision', new RegExp(`(?<![A-Za-z0-9_.-])(?:${ref.repositories.map(esc).join('|')})(?![A-Za-z0-9_-])`, 'gi'));
    const owners = [...new Set(ref.repositories.map((r) => r.split('/')[0]))];
    const names = [...ref.repositories.map((r) => r.split('/')[1]), ...(dest && owners.some((o) => o.toLowerCase() === dest.owner.toLowerCase()) ? [dest.name] : [])];
    rule('other-owner-repository', 'private-repository', 'owner-decision',
      new RegExp(`(?<![A-Za-z0-9_.-])(?:${owners.map(esc).join('|')})/(?!(?:${names.map(esc).join('|')})(?![A-Za-z0-9_-]))[A-Za-z0-9_.-]+`, 'gi'));
  }
  // Not part of a longer name or path; a full stop that ends a sentence does not hide the name (Step 264 missed that).
  if (ref.branches.length) rule('private-branch', 'private-history', 'owner-decision', new RegExp(`(?<![\\w/-])(?:refs/heads/)?(?:${ref.branches.map(esc).join('|')})(?![\\w/-]|\\.[\\w-])`, 'g'));
  rule('ci-run-number', 'private-history', 'owner-decision', /\bCI (?:run )?#\d+/g);
  rule('private-commit', 'private-history', 'owner-decision', /(?<![0-9a-f])[0-9a-f]{7,40}(?![0-9a-f])/g, (m) => /\d/.test(m) && [...(ref.commits.get(m.slice(0, 7)) ?? [])].some((c) => c.startsWith(m)));
  // Unpublished documents: the never-published Markdown files by name, and anything under a never-published directory.
  const names = allowlist.neverPublished.filter((n) => !n.endsWith('/') && n.endsWith('.md'));
  const dirs = allowlist.neverPublished.filter((n) => n.endsWith('/'));
  const docs = [...dirs.map((d) => `(?<![\\w/.-])${esc(d)}[\\w./-]+`), ...(names.length ? [`(?<![\\w/.-])(?:${names.map(esc).join('|')})(?![\\w-])`] : [])];
  // Under a never-published directory, a first segment that starts with a letter or digit is always a reference (as
  // every name of a record is); any other one (a route segment such as "__name", or "..") is a reference only if the
  // release commit has that entry there (ref.neverPublishedEntries; a hidden file, for example). Without the tree,
  // everything counts.
  const isDocument = (m) => {
    const d = dirs.find((x) => m.startsWith(x));
    if (!d) return true;
    const segment = m.slice(d.length).split('/')[0];
    return /^[A-Za-z0-9]/.test(segment) || !ref.neverPublishedEntries || ref.neverPublishedEntries.has(`${d}${segment}`);
  };
  if (docs.length) {
    rule('unpublished-document-in-shipped-file', 'internal-documentation', 'block', new RegExp(docs.join('|'), 'g'), isDocument, shipped);
    rule('unpublished-document', 'internal-documentation', 'owner-decision', new RegExp(docs.join('|'), 'g'), isDocument, (f) => !shipped(f));
  }
  return rules;
}

/** Token forms a credential value may take; a reference value is matched only as a whole token of one of them. */
const TOKEN_FORMS = [/[A-Za-z0-9]+/g, /[A-Za-z0-9_-]+/g, /[A-Za-z0-9+/=]+/g, /[A-Za-z0-9_.~+/=-]+/g];
function credentialCandidates(line, lengths) {
  const out = new Set();
  for (const re of TOKEN_FORMS) {
    for (const m of line.matchAll(re)) {
      const t = m[0];
      for (const n of lengths) {
        if (t.length === n) out.add(t);
        else if (t.length > n && t.length <= n + 4) out.add(t.slice(0, n)).add(t.slice(-n));
      }
    }
  }
  return out;
}

const GIT_CONTENT = [
  [/^# v[23] git bundle\n/, 'a Git bundle'],
  [/^PACK\0\0\0[23]/, 'a Git pack file'],
  [/^DIRC\0\0\0[234]/, 'a Git index'],
];

/**
 * Every finding of the gate's own rules in `entries` ([{ path, bytes }], paths prefixed "snapshot/" or "tarballs/").
 * Each finding carries the value's digest and its line's digest with the value blanked out; never the value.
 */
export function scanEntries({ entries, ref, allowlist, digest }) {
  const rules = textRules(ref, allowlist);
  const lengths = [...new Set([...ref.credentials.values()].map((d) => d.length))];
  const findings = [];
  const add = (rule, category, cls, path, line, value, context) => findings.push({
    source: 'gate', rule, category, class: cls, path, line, valueDigest: digest(value), contextDigest: digest(context.split(value).join('\u0000')),
  });
  const present = new Set(entries.map((e) => e.path));
  const isDir = (p) => entries.some((e) => e.path.startsWith(`${p}/`));
  for (const { path, bytes } of entries) {
    const inner = path.startsWith('snapshot/') ? path.slice('snapshot/'.length) : path.split('/').slice(3).join('/');
    // By name
    if (path.split('/').includes('.git')) add('git-metadata', 'private-file', 'block', path, 0, path, '');
    if (/\.map$/.test(path)) add('source-map-file', 'private-file', 'block', path, 0, path, '');
    if (PRIVATE_CONFIG.test(path) && !TEMPLATE.test(path)) add('private-config-file', 'private-file', 'block', path, 0, path, '');
    if (SCANNER_CONFIG.test(path)) add('scanner-config-file', 'scanner-integrity', 'block', path, 0, path, '');
    if (privateOnlyReason(inner) && !/^\.github\//.test(inner)) add('private-only-file', 'private-file', 'block', path, 0, path, '');
    if (allowlist.never(inner)) add('never-published-file', 'private-policy', 'block', path, 0, path, '');
    const text = bytes.toString('latin1');
    // By content
    for (const [re] of GIT_CONTENT) if (re.test(text)) add('git-metadata', 'private-file', 'block', path, 1, path, '');
    if (/^\.github\/workflows\/[^/]+$/.test(inner) && (/^\.github\/workflows\/self-hosted-/.test(inner) || usesSelfHostedRunner(bytes.toString('utf8')))) {
      add('self-hosted-workflow', 'self-hosted-workflow', 'block', path, 0, path, '');
    }
    text.split('\n').forEach((raw, i) => {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      for (const r of rules) {
        if (r.where && !r.where(path)) continue;
        for (const m of line.matchAll(r.re)) if (!r.pred || r.pred(m[0])) add(r.rule, r.category, r.class, path, i + 1, m[0], line);
      }
      if (lengths.length) {
        for (const t of credentialCandidates(line, lengths)) {
          const d = ref.credentials.get(sha256Of(Buffer.from(t, 'latin1')));
          if (d && d.length === t.length) add(`credential-reference/${d.id}`, 'credential', 'block', path, i + 1, t, line);
        }
      }
    });
    // Relative Markdown links of the snapshot that lead nowhere in it (outside code blocks).
    if (path.startsWith('snapshot/') && path.endsWith('.md')) {
      const s = text.replace(/```[\s\S]*?```/g, (b) => b.replace(/[^\n]/g, ' '));
      for (const m of s.matchAll(/!?\[[^\]]*\]\(([^)\s]+)\)/g)) {
        if (/^(?:[a-z][a-z0-9+.-]*:|#)/i.test(m[1])) continue;
        let link = m[1].split('#')[0];
        try {
          link = decodeURI(link);
        } catch {
          // kept as written
        }
        const target = posix.normalize(posix.join(posix.dirname(path), link)).replace(/\/$/, '');
        if (!target.startsWith('snapshot/') || (!present.has(target) && !isDir(target))) {
          const n = s.slice(0, m.index).split('\n').length;
          add('broken-relative-link', 'internal-documentation', 'block', path, n, m[1], text.split('\n')[n - 1].replace(/\r$/, ''));
        }
      }
    }
  }
  return findings;
}

// ---------------------------------------------------------------------------------------------------
// Scanners

const stripAnsi = (s) => s.replace(/\u001b\[[0-9;]*m/g, '');
const hostPath = (p) => (process.platform === 'win32' ? resolve(p).replace(/\\/g, '/') : resolve(p));
const dockerProgram = () => process.env.SQLORBIT_DOCKER || 'docker';
const firstLine = (s) => `${s ?? ''}`.trim().split('\n')[0].slice(0, 200);

/** How to start each scanner, by runtime. `run(target, out)` returns the raw result; the gate judges it. */
const ADAPTERS = {
  // Debug logging names each file the default configuration's global allowlist skips; nothing else is read from it.
  gitleaks: {
    args: (scan, out) => ['dir', scan, '--no-banner', '--no-color', '--log-level', 'debug', '--report-format', 'json', '--report-path', `${out}/gitleaks.json`,
      '--exit-code', '1', '--ignore-gitleaks-allow', '--gitleaks-ignore-path', out],
    version: ['version'],
  },
  // Log level 4 names every file scanned ("scanning file") and skipped ("skipping file: …").
  trufflehog: {
    args: (scan) => ['filesystem', scan, '--no-verification', '--json', '--no-update', '--fail', '--log-level', '4'],
    version: ['--version'],
  },
};

const spawnRaw = (program, args) => {
  const r = spawnSync(program, args, { encoding: 'utf8', maxBuffer: 1 << 30, timeout: SCANNER_TIMEOUT_MS, windowsHide: true });
  return { exitCode: r.status, signal: r.signal, error: r.error ? (r.error.code ?? r.error.message) : null, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
};

/**
 * Why a local image (its `docker image inspect` ID, or null) is not the pinned scanner image `name`, or null. The ID
 * must be the pinned image ID, or the pinned registry digest (an image store that reports digests as IDs), never a tag.
 */
export function pinnedImageProblem(name, id, pins = SCANNER_PINS) {
  const pin = pins[name];
  if (!pin) return `no pinned image for ${name}`;
  if (!id) return `the image ${pin.image} is not present locally (it is never pulled by the gate)`;
  if (id === pin.imageId || id === pin.digest) return null;
  return `the image ${pin.image} is ${id}, not the pinned ${pin.imageId}: a tag can be moved, so an unpinned image is not run`;
}

/**
 * The scanners of a runtime: docker (pinned local images, no network, read-only mount) or local executables. A docker
 * scanner runs only from the image whose ID its pin names, and is started by that ID, not by its tag. `pins` is for
 * the negative tests; the command line always uses SCANNER_PINS.
 */
export function scannerRuntime(mode, { pins = SCANNER_PINS } = {}) {
  if (mode === 'none') return Object.fromEntries(['gitleaks', 'trufflehog'].map((name) => [name, { identity: () => ({ runtime: 'none', version: null }), notRun: 'not run (--scanners none)' }]));
  if (mode === 'docker') {
    const docker = dockerProgram();
    let daemon;
    const daemonProblem = () => {
      if (daemon === undefined) {
        const r = spawnRaw(docker, ['version', '--format', '{{.Server.Version}}']);
        daemon = r.exitCode === 0 ? null : `Docker is not available (${r.error ?? firstLine(r.stderr) ?? `exit ${r.exitCode}`})`;
      }
      return daemon;
    };
    return Object.fromEntries(Object.entries(ADAPTERS).map(([name, a]) => {
      const image = SCANNER_IMAGES[name];
      let id;
      const imageId = () => {
        if (id === undefined) {
          const r = spawnRaw(docker, ['image', 'inspect', '--format', '{{.Id}}', image]);
          id = r.exitCode === 0 ? r.stdout.trim() : null;
        }
        return id;
      };
      const pin = pins[name];
      // The verified image, by an immutable reference: its ID, or repository@digest where the store reports the digest.
      const pinnedRef = () => (imageId() === pin?.imageId ? pin.imageId : `${image.slice(0, image.lastIndexOf(':'))}@${pin?.digest}`);
      return [name, {
        identity: () => ({ runtime: 'docker', version: image.split(':').pop(), image, imageId: daemonProblem() ? null : imageId() }),
        missing: () => daemonProblem() ?? pinnedImageProblem(name, imageId(), pins),
        prefix: '/scan/',
        run: (dir, out) => {
          const problem = daemonProblem() ?? pinnedImageProblem(name, imageId(), pins);
          if (problem) return { exitCode: null, signal: null, error: `unpinned: ${problem}`, stdout: '', stderr: '' };
          const mounts = ['-v', `${hostPath(dir)}:/scan:ro`, ...(name === 'gitleaks' ? ['-v', `${hostPath(out)}:/out`] : [])];
          const raw = spawnRaw(docker, ['run', '--rm', '--network', 'none', ...mounts, pinnedRef(), ...a.args('/scan', '/out')]);
          return { ...raw, report: name === 'gitleaks' && existsSync(join(out, 'gitleaks.json')) ? readFileSync(join(out, 'gitleaks.json'), 'utf8') : null };
        },
      }];
    }));
  }
  if (mode === 'local') {
    return Object.fromEntries(Object.entries(ADAPTERS).map(([name, a]) => {
      const program = process.env[`SQLORBIT_${name.toUpperCase()}`] || name;
      let version;
      const probe = () => {
        if (version === undefined) {
          const r = spawnRaw(program, a.version);
          version = r.exitCode === 0 ? firstLine(`${r.stdout}${r.stderr}`).replace(/^[^0-9v]*/, '') || 'unknown' : null;
        }
        return version;
      };
      return [name, {
        identity: () => ({ runtime: 'local', version: probe(), program: basename(program) }),
        missing: () => (probe() ? null : `${program} was not found or did not start`),
        prefix: null,
        run: (dir, out) => {
          const raw = spawnRaw(program, a.args(hostPath(dir), hostPath(out)));
          return { ...raw, report: name === 'gitleaks' && existsSync(join(out, 'gitleaks.json')) ? readFileSync(join(out, 'gitleaks.json'), 'utf8') : null };
        },
      }];
    }));
  }
  throw new ReleaseError('usage', `--scanners must be docker, local or none, not ${mode}`);
}

/** Paths a scanner names, relative to the target: under the mount prefix, or null for a path outside it. */
const relativeTo = (prefix, path) => {
  const p = String(path).replace(/\\/g, '/');
  return p.startsWith(prefix) ? p.slice(prefix.length) : null;
};

/** TruffleHog 3.90.8 reads a file in 10 KiB chunks, each with the next 3 KiB attached; its byte count includes those. */
export const TRUFFLEHOG_CHUNK = Object.freeze({ size: 10 * 1024, peek: 3 * 1024 });
export function trufflehogVolume(sizes) {
  let bytes = 0;
  let chunks = 0;
  for (const n of sizes) {
    for (let s = 0; s < n; s += TRUFFLEHOG_CHUNK.size) {
      bytes += Math.min(n - s, TRUFFLEHOG_CHUNK.size + TRUFFLEHOG_CHUNK.peek);
      chunks++;
    }
  }
  return { bytes, chunks };
}

/**
 * A raw Gitleaks run judged against its target ({ files: Map(relative path → bytes), prefix }): completed only if
 * its exit code, its report and its own summary agree, and the bytes it scanned plus the files it says it skipped
 * (its default global allowlist) are exactly the target's bytes. Skipped files are returned by name.
 */
export function judgeGitleaks(raw, target) {
  const expectedBytes = [...target.files.values()].reduce((n, b) => n + b.length, 0);
  if (raw.error) return { status: raw.error === 'ENOENT' ? 'missing' : 'failed', detail: `did not start (${raw.error})` };
  if (raw.signal) return { status: 'failed', detail: `killed by ${raw.signal}` };
  if (![0, 1].includes(raw.exitCode)) return { status: 'failed', detail: `exit ${raw.exitCode} (0: no leak, 1: leaks; anything else is an error)` };
  let report;
  try {
    report = JSON.parse(raw.report ?? '');
  } catch {
    return { status: 'failed', detail: `exit ${raw.exitCode} without a readable JSON report` };
  }
  if (!Array.isArray(report)) return { status: 'failed', detail: 'the JSON report is not a list' };
  const log = stripAnsi(`${raw.stderr}\n${raw.stdout}`);
  const scanned = /scanned ~(\d+) bytes/.exec(log);
  if (!scanned) return { status: 'incomplete', detail: 'no "scanned ~N bytes" summary: the scan did not finish' };
  const bytes = Number(scanned[1]);
  const leaks = /leaks found: (\d+)/.exec(log);
  if (raw.exitCode === 0 && (report.length || !/no leaks found/.test(log))) return { status: 'incomplete', detail: 'exit 0, but the report or the summary lists leaks' };
  if (raw.exitCode === 1 && (!report.length || !leaks || Number(leaks[1]) !== report.length)) return { status: 'incomplete', detail: `exit 1, but the summary (${leaks?.[1] ?? 'none'}) and the report (${report.length}) disagree` };
  const skipped = [];
  for (const m of log.matchAll(/global allowlist path=(\S+)/g)) {
    const rel = relativeTo(target.prefix, m[1]);
    if (rel === null || !target.files.has(rel)) return { status: 'incomplete', detail: 'it skipped a path outside the target' };
    if (!skipped.some((s) => s.path === rel)) skipped.push({ path: rel, reason: 'global allowlist path (default configuration)' });
  }
  skipped.sort((a, b) => byteOrder(a.path, b.path));
  const skippedBytes = skipped.reduce((n, s) => n + target.files.get(s.path).length, 0);
  if (bytes + skippedBytes !== expectedBytes) return { status: 'incomplete', detail: `scanned ${bytes} bytes and skipped ${skippedBytes} of ${expectedBytes}`, bytes, skipped };
  const findings = [];
  for (const g of report) {
    if (!isObject(g) || typeof g.RuleID !== 'string' || typeof g.File !== 'string' || typeof g.Secret !== 'string' || !Number.isSafeInteger(g.StartLine)) {
      return { status: 'incomplete', detail: 'a report entry lacks RuleID, File, StartLine or Secret' };
    }
    findings.push({ rule: g.RuleID, file: g.File, line: g.StartLine, value: g.Secret });
  }
  return { status: 'completed', detail: `exit ${raw.exitCode}, ${bytes} bytes, ${skipped.length} file(s) skipped, ${findings.length} finding(s)`, exitCode: raw.exitCode, bytes, skipped, findings };
}

/**
 * A raw TruffleHog run (--json --fail, log level 4) judged against its target: exit 0 or 183, every output line parsed,
 * every file of the target named once as scanned or skipped and nothing else, and its summary's results, chunks and
 * bytes equal to what the scanned files give (trufflehogVolume). Skipped files are returned by name.
 */
export function judgeTrufflehog(raw, target) {
  if (raw.error) return { status: raw.error === 'ENOENT' ? 'missing' : 'failed', detail: `did not start (${raw.error})` };
  if (raw.signal) return { status: 'failed', detail: `killed by ${raw.signal}` };
  if (![0, 183].includes(raw.exitCode)) return { status: 'failed', detail: `exit ${raw.exitCode} (0: none, 183: results; anything else is an error)` };
  const findings = [];
  for (const l of raw.stdout.split('\n').filter((x) => x.trim())) {
    let t;
    try {
      t = JSON.parse(l);
    } catch {
      return { status: 'incomplete', detail: 'an output line is not JSON' };
    }
    if (!('DetectorName' in t)) continue;
    const fs = t.SourceMetadata?.Data?.Filesystem;
    if (typeof t.DetectorName !== 'string' || !isObject(fs) || typeof fs.file !== 'string' || typeof t.Raw !== 'string') return { status: 'incomplete', detail: 'a result lacks DetectorName, file or Raw' };
    findings.push({ rule: t.DetectorName, file: fs.file, line: Number.isSafeInteger(fs.line) && fs.line > 0 ? fs.line : 1, value: t.Raw, verified: t.Verified === true });
  }
  let summary = null;
  const seen = new Set();
  const skipped = [];
  for (const l of raw.stderr.split('\n')) {
    let j;
    try {
      j = JSON.parse(l);
    } catch {
      continue; // a log line that is not JSON
    }
    if (j?.msg === 'finished scanning') summary = j;
    const named = typeof j?.path === 'string' ? relativeTo(target.prefix, j.path) : undefined;
    if (j?.msg === 'scanning file' || /^skipping file/.test(j?.msg ?? '')) {
      if (named === null || !target.files.has(named)) return { status: 'incomplete', detail: 'it named a file outside the target' };
      seen.add(named);
      if (/^skipping file/.test(j.msg) && !skipped.some((s) => s.path === named)) skipped.push({ path: named, reason: j.msg.replace(/^skipping file:?\s*/, '') || 'skipped' });
    }
  }
  if (!summary) return { status: 'incomplete', detail: 'no "finished scanning" summary: the scan did not finish' };
  const unnamed = [...target.files.keys()].filter((p) => !seen.has(p));
  if (unnamed.length) return { status: 'incomplete', detail: `${unnamed.length} file(s) of the target were neither scanned nor skipped by name` };
  skipped.sort((a, b) => byteOrder(a.path, b.path));
  const reported = Number(summary.verified_secrets ?? NaN) + Number(summary.unverified_secrets ?? NaN);
  if (reported !== findings.length) return { status: 'incomplete', detail: `the summary counts ${reported} result(s), the output has ${findings.length}` };
  if ((raw.exitCode === 0) !== (findings.length === 0)) return { status: 'incomplete', detail: `exit ${raw.exitCode} disagrees with ${findings.length} result(s)` };
  const skip = new Set(skipped.map((s) => s.path));
  const want = trufflehogVolume([...target.files].filter(([p]) => !skip.has(p)).map(([, b]) => b.length));
  if (summary.bytes !== want.bytes || summary.chunks !== want.chunks) {
    return { status: 'incomplete', detail: `scanned ${summary.bytes} bytes in ${summary.chunks} chunks; the scanned files give ${want.bytes} in ${want.chunks}`, bytes: summary.bytes, skipped };
  }
  return { status: 'completed', detail: `exit ${raw.exitCode}, ${summary.bytes} bytes in ${summary.chunks} chunks, ${skipped.length} file(s) skipped, ${findings.length} finding(s)`, exitCode: raw.exitCode, bytes: summary.bytes, skipped, findings };
}
const JUDGES = { gitleaks: judgeGitleaks, trufflehog: judgeTrufflehog };

/** Writes in-memory files below a new directory, for the scanners. */
function materialize(dir, files) {
  for (const [path, bytes] of files) {
    const file = join(dir, ...path.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, bytes);
  }
}

/**
 * Runs each scanner over each target ({ label, dir, files: Map(relative path → bytes) }) and returns the scanners'
 * records and their findings (values kept in memory only, for the digests). `runtime` is scannerRuntime(mode), or an
 * object of the same shape (tests).
 */
export function runScanners({ targets, runtime }) {
  const records = [];
  const found = [];
  const scratch = mkdtempSync(join(tmpdir(), 'sqlorbit-privacy-'));
  try {
    for (const name of ['gitleaks', 'trufflehog']) {
      const s = runtime[name];
      const record = { name, ...s.identity(), status: 'completed', detail: '', targets: [] };
      records.push(record);
      const missing = s.notRun ? null : s.missing?.();
      if (s.notRun || missing) {
        Object.assign(record, { status: s.notRun ? 'not-run' : 'missing', detail: s.notRun ?? missing });
        continue;
      }
      for (const t of targets) {
        const out = join(scratch, `${name}-${t.label}`);
        mkdirSync(out, { recursive: true });
        const prefix = s.prefix ?? `${hostPath(t.dir)}/`;
        const expected = [...t.files.values()].reduce((n, b) => n + b.length, 0);
        const verdict = JUDGES[name](s.run(t.dir, out, { label: t.label, files: t.files }), { files: t.files, prefix });
        record.targets.push({
          target: t.label, status: verdict.status, exitCode: verdict.exitCode ?? null, files: t.files.size, expectedBytes: expected, bytesScanned: verdict.bytes ?? null,
          skipped: verdict.skipped ?? [], findings: verdict.findings?.length ?? 0, detail: verdict.detail,
        });
        if (verdict.status !== 'completed') {
          if (record.status === 'completed') Object.assign(record, { status: verdict.status, detail: `${t.label}: ${verdict.detail}` });
          continue;
        }
        for (const f of verdict.findings) found.push({ source: name, rule: f.rule, target: t.label, rel: relativeTo(prefix, f.file), line: f.line, value: f.value, verified: f.verified });
      }
      if (record.status === 'completed') record.detail = record.targets.map((t) => `${t.target}: ${t.detail}`).join('; ');
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  return { records, found };
}

/**
 * Every reason a gate report is not evidence that the real, pinned scanners ran: the gate and both scanners must have
 * completed, each scanner in the docker runtime, from its pinned image, over every target with bytes scanned. A stand-in
 * runtime, a local executable, a skipped, missing, failed or partial scanner, or an unpinned image is never such
 * evidence. This is what SQLORBIT_PRIVACY_SCANNERS=required asks of tests/release/privacy-scanners-real.test.mjs. It is
 * not part of the gate's result: --scanners local remains a supported local check.
 */
export function realScannerProblems(report, pins = SCANNER_PINS) {
  const problems = [];
  const records = Array.isArray(report?.scanners) ? report.scanners : [];
  if (records.map((s) => s?.name).join() !== MANDATORY_SCANNERS.join()) problems.push(`the report must list exactly the scanners ${MANDATORY_SCANNERS.join(', ')}`);
  for (const name of MANDATORY_SCANNERS) {
    const s = records.find((x) => x?.name === name);
    if (!s) continue;
    if (s.status !== 'completed') problems.push(`${name} is ${s.status}, not completed`);
    if (name === 'gate') continue;
    if (s.runtime !== 'docker') problems.push(`${name} ran in the ${JSON.stringify(s.runtime)} runtime, not from its pinned docker image`);
    else {
      if (s.image !== pins[name]?.image) problems.push(`${name} ran ${s.image}, not ${pins[name]?.image}`);
      const p = pinnedImageProblem(name, s.imageId, pins);
      if (p) problems.push(`${name}: ${p}`);
    }
    const targets = Array.isArray(s.targets) ? s.targets : [];
    if (!targets.length) problems.push(`${name} scanned no target`);
    for (const t of targets) if (t?.status !== 'completed' || !(t.bytesScanned > 0)) problems.push(`${name} did not complete ${t?.target} with bytes scanned`);
  }
  return problems;
}

// ---------------------------------------------------------------------------------------------------
// Exceptions

const EXCEPTION_FILE_KEYS = ['schema', 'status', 'digestKeyId', 'entries'];
const EXCEPTION_KEYS = ['id', 'source', 'rule', 'path', 'line', 'occurrence', 'valueDigest', 'contextDigest', 'reason', 'reviewed'];
const SOURCES = ['gate', 'gitleaks', 'trufflehog'];

/**
 * An exception file (schema sqlorbit-privacy-exceptions/1), for the digest key of this run. Every entry names one
 * finding exactly. Refused, as a whole: invalid JSON; a missing, extra or mistyped key; another digest key; an entry
 * with a pattern-like or directory path, a rule that is not exceptable or not a gate rule, a line or occurrence below 1,
 * a digest that is not 64 hex digits, or an empty reason; and duplicate IDs or findings.
 */
export function parseExceptions(bytes, keyId) {
  let x;
  try {
    x = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new ReleaseError('exceptions', 'the exception file is not valid JSON');
  }
  const p = [];
  if (!isObject(x)) throw new ReleaseError('exceptions', 'the exception file must be a JSON object');
  const extra = Object.keys(x).filter((k) => !EXCEPTION_FILE_KEYS.includes(k));
  if (extra.length) p.push(`unrecognized key(s) ${extra.join(', ')}`);
  if (x.schema !== EXCEPTIONS_SCHEMA) p.push(`schema must be "${EXCEPTIONS_SCHEMA}"`);
  if (typeof x.status !== 'string') p.push('status must be a string');
  if (x.digestKeyId !== keyId) p.push(`digestKeyId ${JSON.stringify(x.digestKeyId)} is not this run's digest key (${keyId}): the digests were made for another repository`);
  if (!Array.isArray(x.entries)) p.push('entries must be an array');
  if (p.length) throw new ReleaseError('exceptions', p.join('; '));
  const gateRules = new Set(BUILT_IN_RULES);
  x.entries.forEach((e, i) => {
    const at = `entry ${i + 1}${isObject(e) && typeof e.id === 'string' ? ` (${e.id})` : ''}`;
    if (!isObject(e)) return p.push(`${at} is not an object`);
    if (Object.keys(e).join() !== EXCEPTION_KEYS.join()) p.push(`${at} must have exactly the fields ${EXCEPTION_KEYS.join(', ')}, in that order`);
    if (!/^E-\d{3,}$/.test(e.id ?? '')) p.push(`${at}: id must be E-NNN`);
    if (!SOURCES.includes(e.source)) p.push(`${at}: source must be one of ${SOURCES.join(', ')}`);
    if (typeof e.rule !== 'string' || !/^[A-Za-z0-9][\w./-]{0,80}$/.test(e.rule)) p.push(`${at}: rule must be one exact rule name`);
    else if (e.source === 'gate' && !gateRules.has(e.rule.split('/')[0]) && !/^[a-z][a-z0-9-]{2,40}$/.test(e.rule)) p.push(`${at}: ${e.rule} is not a gate rule`);
    if (UNEXCEPTABLE_RULES.includes(String(e.rule).split('/')[0])) p.push(`${at}: ${e.rule} findings cannot be excepted`);
    if (typeof e.path !== 'string' || !isSafePath(e.path) || !/^(?:snapshot|tarballs)\//.test(e.path) || /[*?[\]{}]/.test(e.path)) p.push(`${at}: path must be one exact file path under snapshot/ or tarballs/`);
    if (!Number.isSafeInteger(e.line) || e.line < 1) p.push(`${at}: line must be 1 or more (file-level findings cannot be excepted)`);
    if (!Number.isSafeInteger(e.occurrence) || e.occurrence < 1) p.push(`${at}: occurrence must be 1 or more`);
    for (const k of ['valueDigest', 'contextDigest']) if (!SHA256.test(e[k] ?? '')) p.push(`${at}: ${k} must be 64 hex digits`);
    for (const k of ['reason', 'reviewed']) if (typeof e[k] !== 'string' || e[k].trim().length < 10) p.push(`${at}: ${k} must say why and by whom (at least 10 characters)`);
  });
  const ids = x.entries.map((e) => e?.id);
  const dupIds = [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
  if (dupIds.length) p.push(`duplicate id(s) ${dupIds.join(', ')}`);
  const keys = x.entries.map((e) => exceptionKey(e ?? {}));
  if (new Set(keys).size !== keys.length) p.push('two entries name the same finding');
  if (p.length) throw new ReleaseError('exceptions', p.join('; '));
  return x;
}
const exceptionKey = (e) => [e.source, e.rule, e.path, e.line, e.occurrence, e.valueDigest, e.contextDigest].join('\n');

/** A date as the owner records one: YYYY-MM-DD, and a real calendar day. */
export const isCalendarDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().startsWith(v);
/** Template marks and placeholder words that an unfilled owner field still carries. */
const PLACEHOLDER = /[<>{}[\]]|_{2,}|\.\.\.|…|\b(?:tbd|tbc|todo|fixme|placeholder|unknown|name|owner|date|n\/a|x{2,})\b/i;
/** A person's name as an owner record gives it: trimmed, with a letter, and no template mark or placeholder word. */
export const isRealName = (v) => typeof v === 'string' && v === v.trim() && v.length >= 2 && v.length <= 120 && /\p{L}/u.test(v) && !PLACEHOLDER.test(v);
/** Template marks that an unfilled free-text record still carries. */
const TEMPLATE_MARK = /[<>{}]|_{2,}|\.\.\.|…|\b(?:tbd|tbc|todo|fixme|placeholder)\b/i;
/** Words that mark a file or an entry as not approved. */
const UNAPPROVED = /\bnot\s+(?:approved|active|reviewed)\b|\bproposal\b|\bdraft\b/i;
/** The owner's approval record of one exception file, in the approval manifest: exactly these fields. */
export const EXCEPTIONS_APPROVAL_KEYS = Object.freeze(['sha256', 'snapshotTree', 'allowlistSha256', 'date']);

/**
 * Whether the exception file may be applied to this run. It must be approved, and the approval must be the owner's,
 * for exactly this file, snapshot and allowlist. The owner's approval is the existing owner-signed approval manifest
 * of the release commit (APPROVAL_PATH): `approval.owner.name`, and `approval.owner.privacyExceptions` with the file's
 * SHA-256, the snapshot tree, the allowlist's SHA-256 and the date. The manifest is authenticated as the release check
 * authenticates it: R is signed by a key in the owner's allowed signers, and the manifest was last changed in R.
 * A signature shows only that the key holder approved this file; it is not a review of the exceptions. Returns the
 * problems; any problem refuses the run.
 */
export function exceptionAuthorizationProblems({ repo, commit, exceptions, parsed, snapshotTree, allowlistSha256, signers }) {
  const p = [];
  if (parsed.status !== 'APPROVED') p.push(`the exception file's status is ${JSON.stringify(parsed.status)}, not "APPROVED": a proposal or an unapproved file is never applied`);
  const marked = parsed.entries.filter((e) => UNAPPROVED.test(e.reviewed) || UNAPPROVED.test(e.reason) || TEMPLATE_MARK.test(e.reviewed)).map((e) => e.id);
  if (marked.length) p.push(`entries ${marked.join(', ')} are marked unapproved, or their review record is a placeholder`);
  const fileSha = sha256Of(Buffer.from(exceptions));
  let g;
  try {
    g = gitRepository(repo);
  } catch (e) {
    return [...p, `the release commit cannot be read: ${e.message}`];
  }
  const blob = g.blob(commit, APPROVAL_PATH);
  let a = null;
  if (blob === null) p.push(`the release commit has no owner approval manifest (${APPROVAL_PATH}) that approves an exception file`);
  else {
    try {
      a = JSON.parse(blob.toString('utf8'));
    } catch {
      p.push('the owner approval manifest is not valid JSON');
    }
  }
  if (a !== null) {
    const owner = isObject(a) && isObject(a.owner) ? a.owner : null;
    const ap = owner?.privacyExceptions;
    if (!owner || !isRealName(owner.name)) p.push('the owner approval manifest names no owner (approval.owner.name is missing, blank or a placeholder)');
    if (!isObject(ap)) p.push('the owner approval manifest approves no exception file (approval.owner.privacyExceptions is missing)');
    else {
      const keys = Object.keys(ap);
      if (keys.join() !== EXCEPTIONS_APPROVAL_KEYS.join()) p.push(`approval.owner.privacyExceptions must have exactly the fields ${EXCEPTIONS_APPROVAL_KEYS.join(', ')}, in that order`);
      if (ap.sha256 !== fileSha) p.push('the owner approved another exception file: its SHA-256 differs (a changed, added or removed entry is a different file)');
      if (ap.snapshotTree !== snapshotTree) p.push(`the owner approved the exceptions for snapshot tree ${JSON.stringify(ap.snapshotTree)}, not this one (${snapshotTree})`);
      if (ap.allowlistSha256 !== allowlistSha256) p.push('the owner approved the exceptions for another allowlist');
      if (!isCalendarDate(ap.date)) p.push('approval.owner.privacyExceptions.date must be a calendar date (YYYY-MM-DD)');
    }
  }
  if (typeof signers !== 'string' || !signers.trim()) p.push(`the approval cannot be authenticated: no owner allowed signers (${SIGNERS_ENV}); an unauthenticated approval is never applied`);
  else {
    try {
      const s = g.signature(commit, signers);
      if (!s.verified) p.push(`the release commit is not signed by a key of the owner's allowed signers (signature status ${JSON.stringify(s.status)}): the approval is not authenticated`);
      if (blob !== null && g.lastChange(commit, APPROVAL_PATH) !== commit) p.push('the owner approval manifest was last changed in another commit than the signed release commit');
    } catch (e) {
      p.push(`the approval cannot be authenticated: ${e.message}`);
    }
  }
  return p;
}

/** Marks each finding an entry names, exactly; returns the entries that named none (stale). */
export function applyExceptions(findings, entries) {
  const byKey = new Map(entries.map((e) => [exceptionKey(e), e]));
  const used = new Set();
  for (const f of findings) {
    const e = byKey.get(exceptionKey(f));
    f.exception = e ? e.id : null;
    if (e) used.add(e.id);
  }
  return entries.filter((e) => !used.has(e.id)).map((e) => e.id);
}

// ---------------------------------------------------------------------------------------------------
// The gate

/** Numbers identical findings, gives each a stable ID, notes which other sources found the same value, and sorts. */
export function finalizeFindings(findings) {
  const seen = new Map();
  for (const f of findings) {
    const k = [f.source, f.rule, f.path, f.line, f.valueDigest].join('\n');
    seen.set(k, (seen.get(k) ?? 0) + 1);
    f.occurrence = seen.get(k);
  }
  const at = new Map();
  for (const f of findings) {
    const k = [f.path, f.line, f.valueDigest].join('\n');
    if (!at.has(k)) at.set(k, new Set());
    at.get(k).add(f.source);
  }
  const out = findings.map((f) => ({
    id: `PG-${createHash('sha256').update([f.source, f.rule, f.path, f.line, f.occurrence, f.valueDigest].join('\n')).digest('hex').slice(0, 16)}`,
    source: f.source, rule: f.rule, category: f.category, class: f.class, path: f.path, line: f.line, occurrence: f.occurrence,
    ...(f.reportedLine !== undefined ? { reportedLine: f.reportedLine } : {}),
    valueDigest: f.valueDigest, contextDigest: f.contextDigest,
    corroboratedBy: [...at.get([f.path, f.line, f.valueDigest].join('\n'))].filter((s) => s !== f.source).sort(),
    ...(f.verified !== undefined ? { verified: f.verified } : {}),
    exception: null,
  }));
  return out.sort((a, b) => byteOrder(a.path, b.path) || a.line - b.line || byteOrder(a.source, b.source) || byteOrder(a.rule, b.rule) || a.occurrence - b.occurrence || byteOrder(a.valueDigest, b.valueDigest));
}

/** Every path under `dir` (relative, POSIX), hidden entries and .git included; links and special files reported. */
function everything(dir, rel = '') {
  const out = [];
  for (const d of readdirSync(join(dir, ...rel.split('/').filter(Boolean)), { withFileTypes: true })) {
    const path = rel ? `${rel}/${d.name}` : d.name;
    if (d.isSymbolicLink()) out.push({ path, kind: 'link' });
    else if (d.isDirectory()) out.push({ path, kind: 'dir' }, ...(d.name === '.git' ? [] : everything(dir, path)));
    else out.push({ path, kind: d.isFile() ? 'file' : 'special' });
  }
  return out;
}

/**
 * The inventory of an exported snapshot and its tarballs, before any scan. Returns { problems, files, pack, tarballFiles }.
 * `files` is the selection of `commit` (snapshot.mjs selectSnapshot); `tarballFiles` maps "<tgz>/<entry>" to bytes.
 */
export function privacyInventory({ repo, commit, snapshot, allowlist, tarballs = null }) {
  const problems = [];
  let files = null;
  try {
    files = selectSnapshot({ repo, commit, allowlist }).files;
  } catch (e) {
    problems.push(`selection: ${e.message}`);
  }
  if (!existsSync(snapshot) || !statSync(snapshot).isDirectory()) return { problems: [...problems, `${snapshot} is not a directory`], files: null, pack: null, tarballFiles: null };
  for (const e of everything(snapshot)) {
    if (e.path === '.git' || e.path.endsWith('/.git')) {
      problems.push(`Git metadata: ${e.path}; the snapshot must be an export (snapshot.mjs export), not a checkout or a copy with history`);
    } else if (e.kind === 'link' || e.kind === 'special') problems.push(`${e.path} is a ${e.kind === 'link' ? 'symbolic link' : 'special file'}`);
    else if (e.path === BINDING_DIR.slice(0, -1) && e.kind === 'dir') problems.push(`${BINDING_DIR} is present: the gate runs before a binding exists`);
  }
  if (files) for (const p of snapshotDirectoryProblems({ dir: snapshot, files, allowlist })) if (!/^unexpected file release-binding\//.test(p)) problems.push(p);
  let pack = null;
  let tarballFiles = null;
  if (tarballs !== null) {
    try {
      pack = readPackOutput(tarballs);
      if (pack.manifest.commit !== commit) problems.push(`the tarballs were packed from ${pack.manifest.commit}, not ${commit}`);
      tarballFiles = new Map();
      for (const k of pack.packages) for (const [name, bytes] of readTarball(k.bytes)) {
        if (!isSafePath(name)) problems.push(`${k.file} holds an unsafe path ${JSON.stringify(name)}`);
        else tarballFiles.set(`${k.file}/${name}`, bytes);
      }
    } catch (e) {
      problems.push(`tarballs: ${e.message}`);
    }
  }
  return { problems: [...new Set(problems)], files, pack, tarballFiles };
}

const resultOf = ({ problems, scanners, open, stale }) => {
  if (problems.length) return 'REFUSED';
  if (scanners.some((s) => s.status !== 'completed')) return 'INCOMPLETE';
  return open || stale.length ? 'BLOCKED' : 'PASS';
};

/**
 * The privacy gate. `scanners` is "docker", "local", "none", or a runtime object (tests). Returns { report, exitCode }.
 * Nothing is written here; the caller writes serialize(report).
 */
export function runPrivacyGate({ repo, commit, snapshot, allowlist, tarballs = null, references = null, exceptions = null, signers = null, scanners = 'docker', local = localNames() }) {
  const problems = [];
  let parsedAllowlist = null;
  try {
    parsedAllowlist = parseAllowlist(allowlist);
  } catch (e) {
    problems.push(`allowlist: ${e.message}`);
  }
  const inv = parsedAllowlist ? privacyInventory({ repo, commit, snapshot, allowlist, tarballs }) : { problems: [], files: null, pack: null, tarballFiles: null };
  problems.push(...inv.problems);
  let ref = null;
  if (references === null) problems.push(`no private reference file (--references, default ${PRIVATE_REFERENCES}): the private references cannot be checked`);
  else {
    try {
      ref = collectReferences({ repo, commit, references, local });
    } catch (e) {
      problems.push(`references: ${e.message}`);
    }
  }
  if (ref && inv.files?.some((f) => f.path === DESTINATION_PATH)) {
    try {
      ref.destination = parseDestination(readFileSync(join(snapshot, ...DESTINATION_PATH.split('/'))));
      if (ref.repositories.some((r) => r.toLowerCase() === ref.destination.slug.toLowerCase())) problems.push(`${DESTINATION_PATH} names the private development repository as the public destination`);
    } catch (e) {
      problems.push(`destination: ${e.message}`);
    }
  }
  // The first-level entries of each never-published directory in the release commit, for the unpublished-document rule.
  if (ref && parsedAllowlist && inv.files) {
    const dirs = parsedAllowlist.neverPublished.filter((n) => n.endsWith('/'));
    ref.neverPublishedEntries = new Set();
    for (const { path } of treeEntries(repo, commit)) {
      const d = dirs.find((x) => path.startsWith(x));
      if (d) ref.neverPublishedEntries.add(`${d}${path.slice(d.length).split('/')[0]}`);
    }
  }
  let ex = null;
  if (exceptions !== null && ref) {
    try {
      ex = parseExceptions(exceptions, ref.keyId);
    } catch (e) {
      problems.push(`exceptions: ${e.message}`);
    }
    if (ex) {
      const auth = exceptionAuthorizationProblems({
        repo, commit, exceptions, parsed: ex, snapshotTree: inv.files ? gitTreeId(inv.files) : null, allowlistSha256: sha256Of(Buffer.from(allowlist)), signers,
      });
      problems.push(...auth.map((m) => `exceptions: not authorized: ${m}`));
    }
  }
  const head = {
    schema: PRIVACY_REPORT_SCHEMA,
    gate: GATE_ID,
    releaseCommit: commit,
    snapshot: inv.files ? {
      tree: gitTreeId(inv.files), files: inv.files.length, bytes: inv.files.reduce((n, f) => n + f.size, 0),
      fileListSha256: sha256Of(Buffer.from(`${inv.files.map((f) => f.path).join('\n')}\n`)),
    } : null,
    allowlistSha256: sha256Of(Buffer.from(allowlist)),
    tarballs: inv.pack ? {
      releaseManifestSha256: sha256Of(inv.pack.raw), packages: inv.pack.packages.length, files: inv.tarballFiles.size,
      bytes: [...inv.tarballFiles.values()].reduce((n, b) => n + b.length, 0),
    } : null,
    references: ref ? { sha256: ref.sha256, digestKeyId: ref.keyId, counts: ref.counts } : null,
    exceptions: exceptions === null ? null : { sha256: sha256Of(Buffer.from(exceptions)), entries: ex ? ex.entries.length : null, applied: 0, stale: [] },
  };
  const notRun = (name, detail) => ({ name, runtime: null, version: null, status: 'not-run', detail, targets: [] });
  if (problems.length) {
    const scannerRecords = MANDATORY_SCANNERS.map((n) => notRun(n, 'not run: the inputs were refused'));
    const report = { ...head, result: 'REFUSED', scanners: scannerRecords, summary: { findings: 0, excepted: 0, open: 0, openLocations: 0, byRule: {} }, problems: [...problems], findings: [], limitations: [...PRIVACY_LIMITATIONS] };
    return { report: order(report), exitCode: EXIT_CODES.REFUSED };
  }

  const digest = digestFor(ref);
  const snapshotFiles = new Map(inv.files.map((f) => [f.path, readFileSync(join(snapshot, ...f.path.split('/')))]));
  const entries = [...[...snapshotFiles].map(([p, bytes]) => ({ path: `snapshot/${p}`, bytes })),
    ...[...(inv.tarballFiles ?? new Map())].map(([p, bytes]) => ({ path: `tarballs/${p}`, bytes }))];
  const raw = scanEntries({ entries, ref, allowlist: parsedAllowlist, digest });

  // Scanners: the exported directory itself, read only, and the tarball files written out for them.
  const runtime = typeof scanners === 'string' ? scannerRuntime(scanners) : scanners;
  const extracted = inv.tarballFiles?.size ? mkdtempSync(join(tmpdir(), 'sqlorbit-privacy-tarballs-')) : null;
  let scanned;
  try {
    if (extracted) materialize(extracted, inv.tarballFiles);
    const targets = [{ label: 'snapshot', dir: resolve(snapshot), files: snapshotFiles }, ...(extracted ? [{ label: 'tarballs', dir: extracted, files: inv.tarballFiles }] : [])];
    scanned = runScanners({ targets, runtime });
  } finally {
    if (extracted) rmSync(extracted, { recursive: true, force: true });
  }
  raw.push(...scannerFindings({ scanned, entries, digest }));
  const findings = finalizeFindings(raw);
  const stale = ex ? applyExceptions(findings, ex.entries) : [];
  const open = findings.filter((f) => !f.exception);
  const byRule = {};
  for (const f of findings) {
    const k = `${f.source}:${f.rule}`;
    byRule[k] ??= { category: f.category, class: f.class, open: 0, excepted: 0 };
    byRule[k][f.exception ? 'excepted' : 'open']++;
  }
  const scannerRecords = [
    { name: 'gate', runtime: 'node', version: GATE_ID, status: 'completed', detail: `${entries.length} files, ${raw.filter((f) => f.source === 'gate').length} finding(s)`, targets: [] },
    ...scanned.records,
  ];
  const report = {
    ...head,
    exceptions: head.exceptions && { ...head.exceptions, applied: findings.length - open.length, stale },
    result: resultOf({ problems, scanners: scannerRecords, open: open.length, stale }),
    scanners: scannerRecords,
    summary: {
      findings: findings.length, excepted: findings.length - open.length, open: open.length,
      openLocations: new Set(open.map((f) => `${f.path}\n${f.line}\n${f.valueDigest}`)).size,
      byRule: Object.fromEntries(Object.entries(byRule).sort(([a], [b]) => byteOrder(a, b))),
    },
    problems,
    findings,
    limitations: [...PRIVACY_LIMITATIONS],
  };
  return { report: order(report), exitCode: EXIT_CODES[report.result] };
}

/** The digest of this run: HMAC-SHA256 keyed by the private repository's root commit(s) (collectReferences). */
export const digestFor = (ref) => (v) => createHmac('sha256', ref.key).update(Buffer.from(v, 'latin1')).digest('hex');

/**
 * The scanners' findings (runScanners) as gate findings over `entries`: each moved to the line that holds its value
 * where the reported line does not, with the value's and the line's digests. A finding in a file the gate did not
 * give the scanner is kept, and that scanner is marked incomplete in `scanned.records`.
 */
export function scannerFindings({ scanned, entries, digest }) {
  const out = [];
  const textOf = new Map(entries.map((e) => [e.path, e.bytes.toString('latin1').split('\n').map((l) => l.replace(/\r$/, ''))]));
  for (const f of scanned.found) {
    const path = f.rel === null ? `${f.target}/?` : `${f.target}/${f.rel}`;
    const lines = textOf.get(path);
    const value = Buffer.from(f.value, 'utf8').toString('latin1');
    let line = f.line;
    let reportedLine;
    if (lines && !lines[line - 1]?.includes(value)) {
      const at = lines.findIndex((l) => l.includes(value));
      if (at >= 0) {
        reportedLine = line;
        line = at + 1;
      }
    }
    const context = lines?.[line - 1] ?? '';
    out.push({ source: f.source, rule: f.rule, category: 'credential', class: 'block', path, line, ...(reportedLine !== undefined ? { reportedLine } : {}),
      valueDigest: digest(value), contextDigest: digest(context.split(value).join('\u0000')), ...(f.verified !== undefined ? { verified: f.verified } : {}) });
    if (!lines) {
      const r = scanned.records.find((x) => x.name === f.source);
      Object.assign(r, { status: 'incomplete', detail: `reported a file outside the scanned ${f.target} set; its finding is kept as ${path}` });
    }
  }
  return out;
}

/** The report's fields in one fixed order. */
const REPORT_KEYS = ['schema', 'gate', 'result', 'releaseCommit', 'snapshot', 'allowlistSha256', 'tarballs', 'references', 'exceptions', 'scanners', 'summary', 'problems', 'findings', 'limitations'];
const order = (r) => Object.fromEntries(REPORT_KEYS.map((k) => [k, r[k]]));

// ---------------------------------------------------------------------------------------------------
// Command line

const scriptRepo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) out._.push(a);
    else {
      if (i + 1 >= argv.length) throw new ReleaseError('usage', `${a} needs a value`);
      out[a.slice(2)] = argv[++i];
    }
  }
  return out;
}

function main() {
  let o;
  try {
    o = args(process.argv.slice(2));
    if (o._[0] !== 'scan') throw new ReleaseError('usage', 'command: scan --snapshot DIR --commit R --allowlist FILE --report FILE [--tarballs DIR] [--references FILE] [--exceptions FILE] [--scanners docker|local|none] [--repo DIR]');
    const missing = ['snapshot', 'commit', 'allowlist', 'report'].filter((n) => typeof o[n] !== 'string' || !o[n]);
    if (missing.length) throw new ReleaseError('usage', `missing ${missing.map((n) => `--${n}`).join(', ')}`);
    if (existsSync(o.report)) throw new ReleaseError('usage', `${o.report} already exists`);
    const repo = resolve(o.repo ?? scriptRepo);
    const refFile = o.references ?? join(repo, ...PRIVATE_REFERENCES.split('/'));
    const { report, exitCode } = runPrivacyGate({
      repo, commit: o.commit, snapshot: resolve(o.snapshot), allowlist: readFileSync(o.allowlist),
      tarballs: o.tarballs ? resolve(o.tarballs) : null,
      references: existsSync(refFile) ? readFileSync(refFile) : null,
      exceptions: o.exceptions ? readFileSync(o.exceptions) : null,
      signers: process.env[SIGNERS_ENV] ?? null,
      scanners: o.scanners ?? 'docker',
    });
    const text = serialize(report);
    writeFileSync(o.report, text);
    for (const p of report.problems) console.log(`REFUSED ${p}`);
    for (const s of report.scanners) console.log(`scanner ${s.name} ${s.status}${s.version ? ` (${s.runtime} ${s.version})` : ''}${s.detail ? ` -- ${s.detail}` : ''}`);
    for (const [k, v] of Object.entries(report.summary.byRule)) console.log(`${v.open ? 'OPEN    ' : 'EXCEPTED'} ${k} [${v.class}, ${v.category}]: ${v.open} open, ${v.excepted} excepted`);
    for (const id of report.exceptions?.stale ?? []) console.log(`STALE   exception ${id} matches no finding`);
    console.log(`findings ${report.summary.findings}; excepted ${report.summary.excepted}; open ${report.summary.open} at ${report.summary.openLocations} location(s)`);
    for (const l of report.limitations) console.log(`LIMITATION ${l}`);
    console.log(`report ${o.report} sha256 ${sha256Of(Buffer.from(text))}`);
    console.log(`PRIVACY GATE: ${report.result}`);
    process.exitCode = exitCode;
  } catch (e) {
    console.error(`privacy ${o?._?.[0] ?? ''}: ${e.code ? `${e.code}: ` : ''}${e.message}`);
    process.exitCode = 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
