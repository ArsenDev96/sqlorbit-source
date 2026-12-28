#!/usr/bin/env node
/**
 * Split release: the private release commit R, a public snapshot S of R's allowlisted files, and a
 * release binding signed by the owner that ties the two together and names the 13 tarballs built from R.
 * The binding carries the result of the full authorization check on the private
 * release commit, and release.mjs publishes from a release binding only after verifying it (SPLIT_PUBLICATION_ENABLED
 * in release.mjs). Everything here verifies; nothing publishes.
 *
 *   node scripts/release/snapshot.mjs select  --commit R --allowlist FILE [--rules-only] [--repo DIR]
 *   node scripts/release/snapshot.mjs export  --commit R --allowlist FILE --out DIR [--with-binding FILE] [--repo DIR]
 *   node scripts/release/snapshot.mjs check   --snapshot DIR --commit R --allowlist FILE [--repo DIR]
 *   node scripts/release/snapshot.mjs binding --commit R --version V --tag T --allowlist FILE
 *                                             --preflight-report FILE --privacy-report FILE --tarballs DIR --out FILE [--repo DIR]
 *   node scripts/release/snapshot.mjs sign    --binding FILE --key FILE
 *   node scripts/release/snapshot.mjs verify  --snapshot DIR [--expect-version V] [--expect-tag T] [--expect-commit SHA]
 *                                             [--tarballs DIR] [--rebuilt DIR] [--private-repo DIR --allowlist FILE]
 *                                             [--privacy-report FILE] [--preflight-report FILE] [--signers FILE] [--public-tip SHA]
 *                                             [--allow-partial] [--json FILE]
 *
 * - The allowlist (schema sqlorbit-snapshot-allowlist/3; the candidate is scripts/release/public-snapshot.allowlist.json)
 *   pins the exact file list. A substitute publishes a path with the blob of its public variant (SECURITY.md with
 *   SECURITY.public.md's blob, D-9): named in the allowlist, so bound with it, and still a blob of the release commit. `select` prints the selection; with --rules-only it skips that one comparison, for the
 *   owner's review of a new file set, and says so. A self-hosted workflow and any *.private.* file are never published.
 * - `export` writes the allowlisted blobs of R, byte for byte, with no transformation and no history. `check` compares
 *   an exported directory with the selection: nothing missing or extra, every file equal to its blob.
 * - `binding` needs the report of `release.mjs preflight --private` for R with no problem, the output of
 *   `release.mjs pack --commit R`, and the report of the privacy gate (`privacy.mjs scan`) with the result PASS for
 *   exactly that snapshot and those tarballs, from the gate, Gitleaks and TruffleHog. A failed, incomplete or missing
 *   privacy gate makes no binding. The order is: preflight --private, pack, export, privacy scan, binding, sign; none
 *   of these reads the output of a later one. It also refuses a release whose public destination
 *   (scripts/release/public-repository.json, D-2) is not VERIFIED or that the manifests do not name, and a published
 *   Markdown file still marked NOT READY (the public SECURITY.md until its reporting channel is verified, D-9). It writes the binding deterministically: the same inputs give the same
 *   bytes. The binding carries a summary of the privacy evidence (B11) and the report's digest (B12, --privacy-report).
 * - `sign` runs `ssh-keygen -Y sign` with the owner's key, in the namespace sqlorbit-release-binding. No key is made here.
 * - `verify` needs no private history: the committed snapshot, the binding and its signature, and the allowed signers
 *   (SQLORBIT_EBSA_OWNER_SIGNERS, or --signers FILE). An entry must allow the namespace sqlorbit-release-binding; one
 *   that allows only "git" (commit signatures) is refused, so a commit signature cannot stand in for a binding.
 *
 * A check that cannot run is reported as NOT RUN, never as passed, and the checks still to be done in the public
 * release repository are reported as PENDING. LIMITATIONS below are printed with every result.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APPROVAL_PATH, AUTHORIZATION_FUNCTION, GATES, POLICY_PATH, ReleaseError, SIGNERS_ENV, describe, integrityOf, lockstepProblems, publishOrder,
  readTarball, releaseProblems, releaseTag, sha256Of, tarballManifest,
} from './lib.mjs';
import { DESTINATION_PATH, linearHistory, metadataProblems, parseDestination, rawParents, releaseDestinationProblems, verifiedHistoryProblems } from './public-repository.mjs';
// privacy.mjs imports this module too. The cycle is safe because these names are used only inside functions, never
// while either module is being evaluated.
import { SCANNER_PINS, pinnedImageProblem, realScannerProblems } from './privacy.mjs';

/**
 * private.authorization of a binding is the signed statement of the full authorization check's result on the private
 * release commit; the private preflight report has the result it is taken from. A binding also names, for each mandatory
 * scanner, the runtime it ran in and the immutable identity of its image, so that B11 can require the pinned Docker
 * scanners publicly. Schema 5 names the release policy by digest instead of a gate list and an amendment. Bindings and
 * reports of earlier schemas are refused, never read as passing: a published release is verified with the tooling of its
 * own release tree, not with this one.
 */
export const BINDING_SCHEMA = 'sqlorbit-release-binding/5';
export const PREFLIGHT_SCHEMA = 'sqlorbit-private-preflight/3';
/** The fields of the private preflight report's authorization result, in order. */
export const AUTHORIZATION_REPORT_KEYS = Object.freeze(['function', 'result', 'problems', 'gates', 'policySha256', 'approvalManifestSha256']);
/** The privacy gate (privacy.mjs): its report schema, and the scanners whose completed runs a binding needs, in order. */
export const PRIVACY_REPORT_SCHEMA = 'sqlorbit-privacy-report/1';
export const MANDATORY_SCANNERS = Object.freeze(['gate', 'gitleaks', 'trufflehog']);
/** The fields of each scanner entry of a binding's privacy summary (schema 4), in this order. */
export const BOUND_SCANNER_FIELDS = Object.freeze(['name', 'version', 'status', 'runtime', 'image', 'imageId']);
/**
 * The one release whose snapshot commit has no parent. Every later snapshot commit has exactly one: the tip of the public
 * main, recorded with its ancestry in the published public-repository.json, which the signed binding covers.
 */
export const FIRST_PUBLIC_RELEASE = '0.1.0-alpha.1';
/** The runtime the gate's own rules record (privacy.mjs); the external scanners must have run in the docker runtime. */
export const GATE_RUNTIME = 'node';
export const SCANNER_RUNTIME = 'docker';
/** The targets each external scanner must have completed for a binding: the exported snapshot and the tarballs. */
export const SCANNED_TARGETS = Object.freeze(['snapshot', 'tarballs']);
/** The privacy gate's rule for the private repository's name: never excepted in a split release. */
export const PRIVATE_REPOSITORY_RULE = 'private-repository';
export const NAMESPACE = 'sqlorbit-release-binding';
/** The only directory of the release repository that is not part of the snapshot: the binding and its signature. */
export const BINDING_DIR = 'release-binding/';
export const BINDING_PATH = `${BINDING_DIR}binding.json`;
export const SIGNATURE_PATH = `${BINDING_PATH}.sig`;
export const LOCKFILE_PATH = 'package-lock.json';
/** A published Markdown file with this line is not ready for release (the public SECURITY.md before G12 route (b), D-9). */
export const NOT_READY = /^\*\*Status: NOT READY\b/m;

/** What the private side cannot check. Each stays pending until the public release repository checks it. */
export const PENDING_CHECKS = Object.freeze([
  ['public-repository', 'the release repository is public (npm provenance needs it)'],
  ['published-commit-on-main', 'the published snapshot commit is on main of the release repository'],
  ['ci-on-published-commit', 'a successful ci.yml run on GitHub-hosted runners for exactly the published snapshot commit'],
  ['hosted-rebuild', 'the tarballs built on a GitHub-hosted runner from the published snapshot commit equal the bound sha256 and integrity values'],
  ['provenance', 'npm provenance of each package names the published snapshot commit and release.yml of the release repository'],
  ['registry-integrity', 'after publication, the registry integrity of each package equals the bound value'],
  ['publication-authorization', "the owner's approval of the npm-release environment, a separate act after this signature"],
].map(([id, check]) => Object.freeze({ id, check })));

export const LIMITATIONS = Object.freeze([
  'A valid signature shows only that the holder of a pinned key signed this binding. It does not show that the private source was reviewed, secure or trustworthy, that the key holder is honest or uncompromised, or that a second person approved the release.',
  "The private half of the binding (release commit and tree, approval, policy and preflight digests) is the signer's statement. It cannot be checked without access to the private repository; --private-repo checks it for those who have that access.",
  'Reproducibility shows that the tarballs follow from the published source with the toolchain used. A toolchain or dependency compromised in both builds would reproduce itself.',
  "A passing privacy gate shows only that its rules, Gitleaks and TruffleHog found nothing in this snapshot and these tarballs that the bound exceptions do not name. Scanners miss secrets, and the private references the gate used are the signer's statement.",
  "The authorization statement (private.authorization) is the signer's statement that the full authorization check passed on the private release commit under the release policy whose SHA-256 the binding names. The evidence it rests on is private and owner-attested. It is not an independent review, and no independent human security audit took place.",
]);

const SHA1 = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const INTEGRITY = /^sha512-[A-Za-z0-9+/]{86}==$/;
const MODES = ['100644', '100755'];
export const ALLOWLIST_SCHEMA = 'sqlorbit-snapshot-allowlist/3';
/**
 * Every key is required. exact, prefixes and excludeRegex select; substitutes name the public variant a selected path
 * is published from; the others constrain what the selection must be.
 */
const ALLOWLIST_KEYS = ['schema', 'exact', 'prefixes', 'excludeRegex', 'neverPublished', 'required', 'packages', 'files', 'substitutes'];
const STRING_LISTS = ALLOWLIST_KEYS.filter((k) => k !== 'schema' && k !== 'substitutes');
/** The public variant of a path: SECURITY.md -> SECURITY.public.md. */
export const publicVariant = (path) => path.replace(/(\.[^./]+)?$/, (ext) => `.public${ext}`);
const ALLOWLIST_NOTES = ['status', 'name', 'rule', 'description'];
/** A workspace package manifest: one of these in the snapshot is a package that will be built and published. */
const PACKAGE_MANIFEST = /^packages\/[^/]+\/package\.json$/;

/**
 * Never published, whatever an allowlist says. A selected path that matches is an error, not a silent filter, so a
 * prefix or a future allowlist change cannot carry one into the snapshot: the allowlist must exclude it explicitly.
 */
export const PRIVATE_ONLY = Object.freeze([
  Object.freeze({ pattern: /^\.github\/workflows\/self-hosted-[^/]*$/, reason: 'a self-hosted workflow' }),
  Object.freeze({ pattern: /(?:^|\/)[^/]*\.private\.[^/]*$/, reason: 'a private-only file (*.private.*)' }),
]);
export const privateOnlyReason = (path) => PRIVATE_ONLY.find((p) => p.pattern.test(path))?.reason ?? null;

export const gitBlobId = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
export const serialize = (value) => `${JSON.stringify(value, null, 2)}\n`;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const run = (repo, args, opts = {}) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 1 << 30, ...opts });

/**
 * Whether two paths name the same directory on disk. Each is resolved by the operating system first
 * (realpathSync.native: symbolic links and, on Windows, 8.3 short names such as a temporary directory under
 * `RUNNER~1`, which Git reports in their long form), then compared; on Windows without regard to letter case or
 * separators. A path that does not exist throws: a caller cannot mistake it for a match.
 */
export function sameDirectory(a, b) {
  const canonical = (p) => {
    const real = realpathSync.native(resolve(p));
    return process.platform === 'win32' ? real.toLowerCase() : real;
  };
  return canonical(a) === canonical(b);
}

/** A relative POSIX path without empty, `.` or `..` segments, drive letters or backslashes. */
export const isSafePath = (p) => typeof p === 'string' && p.length > 0 && !p.startsWith('/') && !p.includes('\\') && !p.includes('\0') &&
  !/^[A-Za-z]:/.test(p) && p.split('/').every((s) => s !== '' && s !== '.' && s !== '..');

/** Git's tree ID of a flat file list ({ path, mode, blob }), computed without Git. */
export function gitTreeId(files) {
  const root = new Map();
  for (const f of files) {
    const parts = f.path.split('/');
    let node = root;
    for (const p of parts.slice(0, -1)) {
      if (!node.has(p)) node.set(p, new Map());
      node = node.get(p);
      if (!(node instanceof Map)) throw new ReleaseError('snapshot', `path conflict at ${f.path}`);
    }
    if (node.has(parts.at(-1))) throw new ReleaseError('snapshot', `path conflict at ${f.path}`);
    node.set(parts.at(-1), f);
  }
  const hash = (node) => {
    const entries = [...node.entries()].map(([name, v]) => (v instanceof Map ? { name, key: `${name}/`, mode: '40000', id: hash(v) } : { name, key: name, mode: v.mode, id: v.blob }));
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.key), Buffer.from(b.key)));
    const body = Buffer.concat(entries.map((e) => Buffer.concat([Buffer.from(`${e.mode} ${e.name}\0`), Buffer.from(e.id, 'hex')])));
    return createHash('sha1').update(`tree ${body.length}\0`).update(body).digest('hex');
  };
  return hash(root);
}

// ---------------------------------------------------------------------------------------------------
// Selection and export

const byteOrder = (x, y) => Buffer.compare(Buffer.from(x), Buffer.from(y));
const duplicatesOf = (list) => [...new Set(list.filter((x, i) => list.indexOf(x) !== i))];

/** Why a path or directory prefix ("dir/") cannot be an allowlist entry, or null. */
function entryProblem(entry, { prefix = false } = {}) {
  if (/[*?[\]{}]/.test(entry)) return 'contains a glob character; entries are literal paths';
  if (/^\s|\s$|[\u0000-\u001f\u007f]/.test(entry)) return 'has leading or trailing white space or a control character';
  if (prefix !== entry.endsWith('/')) return prefix ? 'must end with "/"' : 'must not end with "/"';
  return isSafePath(prefix ? entry.slice(0, -1) : entry) ? null : 'is not a safe relative path';
}

/**
 * The allowlist (schema sqlorbit-snapshot-allowlist/3). Selected: a path in `exact` or under one of `prefixes`, and
 * matched by no `excludeRegex`. The selection must then be exactly `files`, contain every `required` build file and
 * exactly the package manifests in `packages`, and touch nothing in `neverPublished` or PRIVATE_ONLY (selectionProblems).
 *
 * Refused here, before any commit is read: invalid JSON; a missing, extra or mistyped key; an unsafe, glob-like or
 * white-space path; a duplicate entry; a list out of byte order (one canonical form per selection); an unanchored or
 * invalid pattern; and every ambiguous or conflicting rule: an exact path that a prefix also selects, nested
 * prefixes, an exact path that a pattern excludes, and a selection rule or listed file that is never published.
 * A substitute ({ path, source }) must publish an exact, listed path from exactly its public variant (publicVariant),
 * which is itself neither selected nor private only: one source per path, and every substitution stated.
 */
export function parseAllowlist(bytes) {
  let a;
  try {
    a = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new ReleaseError('allowlist', 'the allowlist is not valid JSON');
  }
  if (!isObject(a)) throw new ReleaseError('allowlist', 'the allowlist must be a JSON object');
  const unknown = Object.keys(a).filter((k) => !ALLOWLIST_KEYS.includes(k) && !ALLOWLIST_NOTES.includes(k));
  if (unknown.length) throw new ReleaseError('allowlist', `unrecognized allowlist key(s): ${unknown.join(', ')}; only ${ALLOWLIST_KEYS.join(', ')} and the notes ${ALLOWLIST_NOTES.join(', ')} are recognized`);
  if (a.schema !== ALLOWLIST_SCHEMA) throw new ReleaseError('allowlist', `allowlist.schema must be "${ALLOWLIST_SCHEMA}"`);
  for (const k of ALLOWLIST_NOTES) if (k in a && typeof a[k] !== 'string') throw new ReleaseError('allowlist', `allowlist.${k} must be a string`);
  for (const k of STRING_LISTS) {
    if (!Array.isArray(a[k]) || a[k].some((x) => typeof x !== 'string' || x === '')) throw new ReleaseError('allowlist', `allowlist.${k} must be an array of non-empty strings`);
  }
  if (!Array.isArray(a.substitutes) || a.substitutes.some((x) => !isObject(x) || Object.keys(x).join() !== 'path,source' || typeof x.path !== 'string' || typeof x.source !== 'string')) {
    throw new ReleaseError('allowlist', 'allowlist.substitutes must be an array of { "path", "source" } objects');
  }
  if (a.exact.length + a.prefixes.length === 0) throw new ReleaseError('allowlist', 'the allowlist selects nothing');

  const p = [];
  const lists = { exact: {}, prefixes: { prefix: true }, required: {}, packages: {}, files: {} };
  for (const [k, opts] of Object.entries(lists)) {
    for (const e of a[k]) {
      const bad = entryProblem(e, opts);
      if (bad) p.push(`allowlist.${k} entry ${JSON.stringify(e)} ${bad}`);
    }
  }
  for (const e of a.neverPublished) {
    const bad = entryProblem(e, { prefix: e.endsWith('/') });
    if (bad) p.push(`allowlist.neverPublished entry ${JSON.stringify(e)} ${bad}`);
  }
  for (const k of STRING_LISTS) {
    const dup = duplicatesOf(a[k]);
    if (dup.length) p.push(`allowlist.${k} lists ${dup.map((d) => JSON.stringify(d)).join(', ')} more than once`);
    if (k !== 'excludeRegex' && a[k].join('\n') !== [...a[k]].sort(byteOrder).join('\n')) p.push(`allowlist.${k} is not sorted by byte order (the canonical form)`);
  }
  const folded = duplicatesOf(a.files.map((f) => f.toLowerCase()));
  if (folded.length) p.push(`allowlist.files has paths that differ only in case (${folded.join(', ')}); they collide on Windows and macOS checkouts`);
  for (const e of a.packages) if (!PACKAGE_MANIFEST.test(e)) p.push(`allowlist.packages entry ${e} is not a packages/<name>/package.json manifest`);
  for (const k of ['required', 'packages']) for (const e of a[k]) if (!a.files.includes(e)) p.push(`allowlist.${k} entry ${e} is not in allowlist.files`);

  const exclude = [];
  for (const r of a.excludeRegex) {
    if (!r.startsWith('^') || !r.endsWith('$')) {
      p.push(`allowlist.excludeRegex pattern ${r} must be anchored with ^ and $`);
      continue;
    }
    try {
      exclude.push({ source: r, re: new RegExp(r) });
    } catch {
      p.push(`allowlist.excludeRegex has an invalid pattern: ${r}`);
    }
  }
  const under = (path, prefix) => path.startsWith(prefix);
  const never = (path) => a.neverPublished.find((n) => (n.endsWith('/') ? under(path, n) : path === n));
  for (const e of a.exact) {
    const by = a.prefixes.find((x) => under(e, x));
    if (by) p.push(`ambiguous: ${e} is selected both by allowlist.exact and by the prefix ${by}`);
    const ex = exclude.find((x) => x.re.test(e));
    if (ex) p.push(`conflicting: ${e} is in allowlist.exact and excluded by ${ex.source}`);
  }
  for (const x of a.prefixes) {
    const outer = a.prefixes.find((y) => y !== x && under(x, y));
    if (outer) p.push(`ambiguous: the prefix ${x} lies inside the prefix ${outer}`);
    const n = a.neverPublished.find((y) => y.endsWith('/') && under(x, y));
    if (n) p.push(`conflicting: the prefix ${x} lies inside ${n}, which is never published`);
  }
  for (const k of ['exact', 'files']) {
    for (const e of a[k]) {
      const n = never(e);
      if (n) p.push(`conflicting: ${e} is in allowlist.${k} and in allowlist.neverPublished (${n})`);
      const why = privateOnlyReason(e);
      if (why) p.push(`conflicting: ${e} is in allowlist.${k}, but it is ${why} and is never published`);
    }
  }
  const selects = (path) => (a.exact.includes(path) || a.prefixes.some((x) => under(path, x))) && !exclude.some((x) => x.re.test(path));
  const subPaths = a.substitutes.map((x) => x.path);
  if (duplicatesOf(subPaths).length) p.push(`allowlist.substitutes names ${duplicatesOf(subPaths).join(', ')} more than once`);
  if (subPaths.join('\n') !== [...subPaths].sort(byteOrder).join('\n')) p.push('allowlist.substitutes is not sorted by path (the canonical form)');
  for (const { path, source } of a.substitutes) {
    for (const [k, v] of [['path', path], ['source', source]]) {
      const bad = entryProblem(v);
      if (bad) p.push(`allowlist.substitutes ${k} ${JSON.stringify(v)} ${bad}`);
    }
    if (!a.exact.includes(path) || !a.files.includes(path)) p.push(`allowlist.substitutes path ${path} must be in allowlist.exact and allowlist.files`);
    if (source !== publicVariant(path)) p.push(`allowlist.substitutes source for ${path} must be its public variant ${publicVariant(path)}`);
    if (selects(source) || a.files.includes(source)) p.push(`allowlist.substitutes source ${source} is itself selected: it would be published twice`);
    if (privateOnlyReason(source) || never(source)) p.push(`allowlist.substitutes source ${source} is never published`);
  }
  if (p.length) throw new ReleaseError('allowlist', p.join('; '));

  const substitute = new Map(a.substitutes.map((x) => [x.path, x.source]));
  return Object.freeze({ ...a, exclude, never, selects, substitute });
}

/**
 * The selection of an allowlist from the paths of one commit, and every reason it is not the approved one. Pure: the
 * caller supplies the paths (a commit's tree, or the working tree in the private allowlist test).
 *
 * Fails closed on: an exact path, required file or listed package that is not there; a prefix that selects nothing
 * and a pattern that excludes nothing (stale or mistyped rules); a selected path that is never published or private
 * only; a package manifest not in `packages`; and any difference from `files`. `ignorePin` leaves out the comparison
 * with `files` (and only that), for `snapshot.mjs select --rules-only` when the owner reviews a new file set.
 */
export function selectionProblems(allowlist, paths, { ignorePin = false } = {}) {
  const a = typeof allowlist?.selects === 'function' ? allowlist : parseAllowlist(allowlist);
  const present = new Set(paths);
  const p = [];
  for (const e of a.exact) if (!present.has(e)) p.push(`allowlist.exact names ${e}, which is not in the commit`);
  for (const x of a.prefixes) if (!paths.some((path) => path.startsWith(x))) p.push(`allowlist.prefixes ${x} selects no file of the commit`);
  const candidates = paths.filter((path) => a.exact.includes(path) || a.prefixes.some((x) => path.startsWith(x)));
  for (const x of a.exclude) if (!candidates.some((path) => x.re.test(path))) p.push(`allowlist.excludeRegex ${x.source} excludes nothing: a stale or mistyped rule`);
  const selected = paths.filter(a.selects).sort(byteOrder);
  if (!selected.length) p.push('the allowlist selects no file of this commit');
  for (const path of selected) {
    const n = a.never(path);
    if (n) p.push(`${path} is selected, but allowlist.neverPublished lists ${n}`);
    const why = privateOnlyReason(path);
    if (why) p.push(`${path} is ${why}: it is never published, and the allowlist must exclude it explicitly`);
  }
  const chosen = new Set(selected);
  for (const e of a.required) if (!chosen.has(e)) p.push(`required build file ${e} is ${present.has(e) ? 'not selected' : 'not in the commit'}`);
  const manifests = selected.filter((path) => PACKAGE_MANIFEST.test(path));
  for (const m of manifests) if (!a.packages.includes(m)) p.push(`unexpected package manifest ${m}: it is not in allowlist.packages`);
  for (const m of a.packages) if (!chosen.has(m)) p.push(`package manifest ${m} is ${present.has(m) ? 'not selected' : 'not in the commit'}`);
  for (const [path, source] of a.substitute) if (!present.has(source)) p.push(`the substitute ${source} for ${path} is not in the commit`);
  if (!ignorePin) {
    const pinned = new Set(a.files);
    for (const path of selected) if (!pinned.has(path)) p.push(`unexpected file ${path}: selected by the rules but not in allowlist.files`);
    for (const path of a.files) if (!chosen.has(path)) p.push(`${path} is in allowlist.files but ${present.has(path) ? 'not selected by the rules' : 'not in the commit'}`);
  }
  return { selected, problems: p };
}

/** Every entry of a commit's tree, recursively. */
export function treeEntries(repo, commit) {
  return run(repo, ['ls-tree', '-r', '-z', '--full-tree', commit]).split('\0').filter(Boolean).map((line) => {
    const tab = line.indexOf('\t');
    const [mode, type, blob] = line.slice(0, tab).split(' ');
    return { path: line.slice(tab + 1), mode, type, blob };
  });
}

/** The bytes of many blobs, with one `git cat-file --batch`. */
export function readBlobs(repo, ids) {
  const out = new Map();
  if (!ids.length) return out;
  const raw = execFileSync('git', ['-C', repo, 'cat-file', '--batch'], { input: `${ids.join('\n')}\n`, maxBuffer: 1 << 30, stdio: ['pipe', 'pipe', 'pipe'] });
  let offset = 0;
  for (const id of ids) {
    const nl = raw.indexOf(10, offset);
    const [sha, type, size] = raw.subarray(offset, nl).toString('utf8').split(' ');
    if (sha !== id || type !== 'blob') throw new ReleaseError('snapshot', `cannot read blob ${id}`);
    const start = nl + 1;
    out.set(id, Buffer.from(raw.subarray(start, start + Number(size))));
    offset = start + Number(size) + 1;
  }
  return out;
}

const isWorkflow = (path) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path);
/** A workflow that names a self-hosted runner outside a comment. Such a runner must never serve the public repository. */
export const usesSelfHostedRunner = (text) => text.split(/\r?\n/).some((l) => !/^\s*#/.test(l) && /\bself-hosted\b/.test(l));

/**
 * The allowlisted files of `commit`, sorted by path, with mode, blob ID, SHA-256 and size. Refused: a commit that is
 * not there, an allowlist that parseAllowlist refuses, a selection that selectionProblems refuses (not exactly the
 * pinned files, a missing required or package file, a private-only or never-published path), a symbolic link or
 * submodule, anything under the binding directory, and any workflow that runs on a self-hosted runner.
 */
export function selectSnapshot({ repo, commit, allowlist, ignorePin = false }) {
  if (!SHA1.test(commit ?? '')) throw new ReleaseError('snapshot', '--commit must be a full 40-character commit SHA');
  try {
    run(repo, ['cat-file', '-e', `${commit}^{commit}`]);
  } catch {
    throw new ReleaseError('snapshot', `${commit} is not a commit in ${repo}`);
  }
  const allowed = parseAllowlist(allowlist);
  const entries = treeEntries(repo, commit);
  if (entries.some((e) => e.path.startsWith(BINDING_DIR))) throw new ReleaseError('snapshot', `${commit} contains ${BINDING_DIR}: the private release commit must not carry a release binding`);
  const { selected, problems: selection } = selectionProblems(allowed, entries.map((e) => e.path), { ignorePin });
  if (selection.length) throw new ReleaseError('snapshot', selection.join('; '));
  const wanted = new Set(selected);
  const at = new Map(entries.map((e) => [e.path, e]));
  // A substituted path carries its public variant's mode and blob; the path is the published one.
  const chosen = entries.filter((e) => wanted.has(e.path)).map((e) => (allowed.substitute.has(e.path) ? { ...at.get(allowed.substitute.get(e.path)), path: e.path } : e));
  const problems = [];
  for (const e of chosen) if (e.type !== 'blob' || !MODES.includes(e.mode)) problems.push(`${e.path} is a ${e.type} with mode ${e.mode}; only regular files can be published`);
  if (problems.length) throw new ReleaseError('snapshot', problems.join('; '));
  const blobs = readBlobs(repo, [...new Set(chosen.map((e) => e.blob))]);
  for (const e of chosen) if (isWorkflow(e.path) && usesSelfHostedRunner(blobs.get(e.blob).toString('utf8'))) problems.push(`${e.path} runs on a self-hosted runner; it must not be published`);
  if (problems.length) throw new ReleaseError('snapshot', problems.join('; '));
  const files = chosen
    .map((e) => ({ path: e.path, mode: e.mode, blob: e.blob, sha256: sha256Of(blobs.get(e.blob)), size: blobs.get(e.blob).length }))
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  return { files, blobs };
}

/** Writes the selected blobs to an empty directory, unchanged, and the signed binding if one is given. */
export function exportSnapshot({ files, blobs, out, binding = null }) {
  if (existsSync(out) && readdirSync(out).length) throw new ReleaseError('export', `${out} exists and is not empty`);
  for (const f of files) {
    const file = join(out, ...f.path.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, blobs.get(f.blob));
    if (f.mode === '100755' && process.platform !== 'win32') chmodSync(file, 0o755);
  }
  if (binding) {
    if (!existsSync(binding) || !existsSync(`${binding}.sig`)) throw new ReleaseError('export', `${binding} and ${binding}.sig must both exist`);
    mkdirSync(join(out, ...BINDING_DIR.split('/').filter(Boolean)), { recursive: true });
    copyFileSync(binding, join(out, ...BINDING_PATH.split('/')));
    copyFileSync(`${binding}.sig`, join(out, ...SIGNATURE_PATH.split('/')));
  }
}

/** Every file under `dir` as a relative POSIX path, without `.git/` at the top. Symbolic links are reported as such. */
function filesUnder(dir, rel = '') {
  const out = [];
  for (const d of readdirSync(join(dir, ...rel.split('/').filter(Boolean)), { withFileTypes: true })) {
    const path = rel ? `${rel}/${d.name}` : d.name;
    if (!rel && d.name === '.git') continue;
    if (d.isDirectory()) out.push(...filesUnder(dir, path));
    else out.push(d.isFile() ? path : `${path} (not a regular file)`);
  }
  return out;
}

/**
 * An exported snapshot directory against the selection of the release commit, without a binding: exactly the
 * selected files (nothing missing, nothing extra apart from `.git/`, and the binding and its signature if present),
 * each byte for byte the blob of the release commit, and every required build file and package manifest present.
 */
export function snapshotDirectoryProblems({ dir, files, allowlist }) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [`${dir} is not a directory`];
  const a = parseAllowlist(allowlist);
  const p = [];
  const listed = new Map(files.map((f) => [f.path, f]));
  const onDisk = filesUnder(dir);
  for (const path of onDisk) if (!listed.has(path) && path !== BINDING_PATH && path !== SIGNATURE_PATH) p.push(`unexpected file ${path}`);
  const present = new Set(onDisk);
  for (const f of files) {
    if (!present.has(f.path)) {
      p.push(`missing ${f.path}`);
      continue;
    }
    const bytes = readFileSync(join(dir, ...f.path.split('/')));
    if (gitBlobId(bytes) !== f.blob || sha256Of(bytes) !== f.sha256) p.push(`${f.path} differs from its blob ${f.blob.slice(0, 12)}`);
  }
  for (const e of a.required) if (!present.has(e)) p.push(`required build file ${e} is missing`);
  for (const e of a.packages) if (!present.has(e)) p.push(`package manifest ${e} is missing`);
  for (const path of onDisk) if (PACKAGE_MANIFEST.test(path) && !a.packages.includes(path)) p.push(`unexpected package manifest ${path}`);
  return p;
}

// ---------------------------------------------------------------------------------------------------
// Tarballs

/**
 * The output of `release.mjs pack`: release-manifest.json and its tarballs, each checked against the manifest. Returns
 * { manifest, raw, packages: [{ name, file, sha256, integrity, bytes, pkg }] } or throws with every problem found.
 */
export function readPackOutput(dir) {
  const path = join(dir, 'release-manifest.json');
  if (!existsSync(path)) throw new ReleaseError('tarballs', `${dir} has no release-manifest.json (the output of release.mjs pack)`);
  const raw = readFileSync(path);
  let manifest;
  try {
    manifest = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ReleaseError('tarballs', 'release-manifest.json is not valid JSON');
  }
  const problems = [];
  if (!Array.isArray(manifest.packages) || !manifest.packages.length) throw new ReleaseError('tarballs', 'release-manifest.json lists no package');
  const packages = manifest.packages.map((e) => {
    if (typeof e.file !== 'string' || !isSafePath(e.file) || e.file.includes('/')) {
      problems.push(`unsafe tarball name ${JSON.stringify(e.file)}`);
      return null;
    }
    const file = join(dir, e.file);
    if (!existsSync(file)) {
      problems.push(`missing ${e.file}`);
      return null;
    }
    const bytes = readFileSync(file);
    if (sha256Of(bytes) !== e.sha256 || integrityOf(bytes) !== e.integrity) problems.push(`${e.file} does not match release-manifest.json`);
    let pkg = null;
    try {
      pkg = tarballManifest(bytes);
    } catch (err) {
      problems.push(`${e.file}: ${err.message}`);
    }
    if (pkg && pkg.name !== e.name) problems.push(`${e.file} contains ${pkg.name}, not ${e.name}`);
    return { name: e.name, file: e.file, sha256: e.sha256, integrity: e.integrity, bytes, pkg };
  });
  const listed = new Set(manifest.packages.map((e) => e.file));
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.tgz'))) if (!listed.has(f)) problems.push(`${f} is not listed in release-manifest.json`);
  if (problems.length) throw new ReleaseError('tarballs', problems.join('; '));
  return { manifest, raw, packages };
}

/** Name, version, private flag and exact internal pins of tarball manifests (the same rules as the release). */
function packageSetProblems(manifests, version) {
  const problems = [];
  for (const m of manifests) {
    if (m.version !== version) problems.push(`${m.name} is at ${m.version}, not ${version}`);
    if (m.private === true) problems.push(`${m.name} is marked private`);
  }
  try {
    problems.push(...lockstepProblems(describe(manifests), version));
  } catch (e) {
    problems.push(e.message);
  }
  return [...new Set(problems)];
}

// ---------------------------------------------------------------------------------------------------
// Privacy evidence (the report of privacy.mjs scan)

/**
 * Every reason a privacy report is not evidence for a binding of `commit`: it must be the canonical report of the gate
 * with the result PASS, for exactly this snapshot tree, allowlist and pack output, with a private reference file, every
 * mandatory scanner completed, no problem, no stale exception and no open finding. Returns { problems, report }.
 *
 * R2-01: it must also be evidence that the real scanners ran (privacy.mjs realScannerProblems): the gate's rules in
 * their own runtime, and Gitleaks and TruffleHog in the docker runtime from the images SCANNER_PINS names, each over
 * both the snapshot and the tarballs with bytes scanned. A PASS from `--scanners local` (unpinned executables), from
 * stand-in scanners or with a scanner skipped is a supported local check, never evidence for a binding. What the
 * report records is the gate's statement of what ran; it is not proof that it ran (LIMITATIONS).
 */
export function privacyEvidenceProblems(bytes, { commit, tree, allowlistSha256, releaseManifestSha256, pins = SCANNER_PINS }) {
  let r;
  try {
    r = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    return { problems: ['the privacy report is not valid JSON'], report: null };
  }
  if (!isObject(r)) return { problems: ['the privacy report must be a JSON object'], report: null };
  const p = [];
  if (r.schema !== PRIVACY_REPORT_SCHEMA) p.push(`the privacy report is not ${PRIVACY_REPORT_SCHEMA}`);
  else if (Buffer.from(bytes).toString('utf8') !== serialize(r)) p.push('the privacy report is not in the canonical form the gate writes');
  if (r.result !== 'PASS') p.push(`the privacy gate did not pass (result ${JSON.stringify(r.result)}); no binding is made for a snapshot that failed the gate or was not fully scanned`);
  if (r.releaseCommit !== commit) p.push(`the privacy report is for ${r.releaseCommit}, not ${commit}`);
  if (r.snapshot?.tree !== tree) p.push(`the privacy report scanned the snapshot tree ${r.snapshot?.tree ?? 'none'}, not ${tree}`);
  if (r.allowlistSha256 !== allowlistSha256) p.push('the privacy report was made with another allowlist');
  if (r.tarballs?.releaseManifestSha256 !== releaseManifestSha256) p.push('the privacy report did not scan these tarballs');
  if (!SHA256.test(r.references?.sha256 ?? '')) p.push('the privacy report names no private reference file');
  const scanners = Array.isArray(r.scanners) ? r.scanners : [];
  if (scanners.map((s) => s?.name).join() !== MANDATORY_SCANNERS.join()) p.push(`the privacy report must list exactly the scanners ${MANDATORY_SCANNERS.join(', ')}`);
  for (const s of scanners) if (s?.status !== 'completed') p.push(`scanner ${s?.name} is ${s?.status}, not completed: missing scanner evidence is never a pass`);
  // R2-01: the real, pinned scanners, not a local or stand-in run, over exactly the snapshot and the tarballs.
  for (const problem of realScannerProblems(r, pins)) p.push(`not real-scanner evidence: ${problem}`);
  const gate = scanners.find((s) => s?.name === 'gate');
  if (gate && (gate.runtime !== GATE_RUNTIME || (gate.image ?? null) !== null || (gate.imageId ?? null) !== null)) {
    p.push(`not real-scanner evidence: the gate's rules ran in the ${JSON.stringify(gate.runtime)} runtime${gate.image || gate.imageId ? ' with an image' : ''}, not ${GATE_RUNTIME} with no image`);
  }
  for (const s of scanners) {
    if (!isObject(s) || s.name === 'gate') continue;
    const labels = (Array.isArray(s.targets) ? s.targets : []).map((t) => t?.target);
    // Compared label by label, each a string: one label "snapshot,tarballs" or a nested array is not two targets.
    const sorted = [...labels].sort();
    const expected = [...SCANNED_TARGETS].sort();
    if (sorted.length !== expected.length || sorted.some((l, i) => typeof l !== 'string' || l !== expected[i])) {
      p.push(`not real-scanner evidence: ${s.name} scanned ${labels.join(', ') || 'nothing'}, not exactly ${SCANNED_TARGETS.join(' and ')}`);
    }
  }
  const findings = Array.isArray(r.findings) ? r.findings : null;
  if (!findings) p.push('the privacy report has no findings list');
  else {
    const open = findings.filter((f) => !isObject(f) || typeof f.exception !== 'string' || !f.exception);
    if (open.length) p.push(`the privacy report has ${open.length} open finding(s)`);
    // No private repository identifier is
    // published, so for a split release no exception can allow one. Excepted or not, such a finding makes no binding.
    const repository = findings.filter((f) => isObject(f) && f.rule === PRIVATE_REPOSITORY_RULE);
    if (repository.length) p.push(`the privacy report has ${repository.length} ${PRIVATE_REPOSITORY_RULE} finding(s): a split release publishes no private repository identifier, and no exception can allow one`);
    if (!isObject(r.summary) || r.summary.findings !== findings.length || r.summary.open !== open.length || r.summary.excepted !== findings.length - open.length) p.push('the privacy report summary disagrees with its findings');
  }
  if (!Array.isArray(r.problems) || r.problems.length) p.push('the privacy report records problems');
  if (r.exceptions !== null && (!isObject(r.exceptions) || !SHA256.test(r.exceptions.sha256 ?? '') || !Array.isArray(r.exceptions.stale) || r.exceptions.stale.length)) p.push('the privacy report has stale or malformed exceptions');
  if (r.exceptions === null && findings?.length) p.push('the privacy report excepts findings without an exception file');
  return { problems: p, report: r };
}

/**
 * R2-01, for B11: every reason the bound scanner entries (schema 4) do not show the real, pinned scanners. The gate's
 * rules ran in their own runtime with no image; Gitleaks and TruffleHog ran in the docker runtime, from the image
 * `pins` names, identified by its pinned image ID or registry digest, never by a tag alone. Public: it reads only the
 * signed binding and the pins of this tree. Like the rest of the binding it is the signer's statement of what ran.
 */
export function boundScannerProblems(scanners, pins = SCANNER_PINS) {
  const p = [];
  const list = Array.isArray(scanners) ? scanners : [];
  for (const name of MANDATORY_SCANNERS) {
    const s = list.find((x) => isObject(x) && x.name === name);
    if (!s) {
      p.push(`${name} is not bound`);
      continue;
    }
    if (name === 'gate') {
      if (s.runtime !== GATE_RUNTIME || s.image !== null || s.imageId !== null) p.push(`the gate is bound with the runtime ${JSON.stringify(s.runtime)}, image ${JSON.stringify(s.image)} and image ID ${JSON.stringify(s.imageId)}, not its own rules (${GATE_RUNTIME}, no image)`);
      continue;
    }
    if (s.runtime !== SCANNER_RUNTIME) {
      p.push(`${name} ran in the ${JSON.stringify(s.runtime)} runtime, not from its pinned ${SCANNER_RUNTIME} image: a local or stand-in scanner is not the required real scanner`);
      continue;
    }
    if (s.image !== pins[name]?.image) p.push(`${name} ran ${JSON.stringify(s.image)}, not ${pins[name]?.image}`);
    const problem = pinnedImageProblem(name, s.imageId, pins);
    if (problem) p.push(`${name}: ${problem}`);
  }
  return p;
}

/** The summary of a passing privacy report that the binding carries (B11). */
function privacySummary(bytes, r) {
  return {
    reportSha256: sha256Of(Buffer.from(bytes)),
    result: r.result,
    snapshotTree: r.snapshot.tree,
    releaseManifestSha256: r.tarballs.releaseManifestSha256,
    referencesSha256: r.references.sha256,
    exceptionsSha256: r.exceptions?.sha256 ?? null,
    scanners: r.scanners.map((s) => ({ name: s.name, version: String(s.version), status: s.status, runtime: s.runtime, image: s.image ?? null, imageId: s.imageId ?? null })),
    findings: { total: r.summary.findings, excepted: r.summary.excepted, open: r.summary.open },
  };
}

// ---------------------------------------------------------------------------------------------------
// The binding

/**
 * Builds the binding object for release commit `commit`. Refuses unless the private preflight report says the commit
 * passed with no problem, the tarballs were packed from that commit at `version`, they are exactly the packages of the
 * snapshot, and the privacy gate passed on exactly that snapshot and those tarballs (privacyEvidenceProblems). The
 * result names every pending check as pending: nothing public is claimed.
 */
export function createBinding({ repo, commit, version, tag, allowlist, preflightReport, privacyReport, tarballs }) {
  const problems = [...releaseProblems({ version, tag })];
  const { files, blobs } = selectSnapshot({ repo, commit, allowlist });
  const tree = run(repo, ['rev-parse', `${commit}^{tree}`]).trim();

  let report = null;
  try {
    report = JSON.parse(Buffer.from(preflightReport).toString('utf8'));
  } catch {
    problems.push('the private preflight report is not valid JSON');
  }
  if (report) {
    if (report.schema !== PREFLIGHT_SCHEMA) problems.push(`the private preflight report is not ${PREFLIGHT_SCHEMA}`);
    if (report.commit !== commit) problems.push(`the private preflight report is for ${report.commit}, not ${commit}`);
    if (report.tree !== tree) problems.push(`the private preflight report names tree ${report.tree}, not ${tree}`);
    if (report.version !== version || report.tag !== tag) problems.push(`the private preflight report is for ${report.version} under ${report.tag}, not ${version} under ${tag}`);
    if (report.ok !== true || !Array.isArray(report.problems) || report.problems.length !== 0) {
      problems.push(`the private preflight did not pass (${Array.isArray(report.problems) ? report.problems.length : 'unknown number of'} problem(s)); no binding is made for a commit that failed it`);
    }
  }

  const blobAt = (path) => {
    const e = treeEntries(repo, commit).find((x) => x.path === path);
    return e ? readBlobs(repo, [e.blob]).get(e.blob) : null;
  };
  const approval = blobAt(APPROVAL_PATH);
  const policy = blobAt(POLICY_PATH);
  const lockfile = blobAt(LOCKFILE_PATH);
  if (!approval) problems.push(`${APPROVAL_PATH} is not in ${commit}`);
  if (!policy) problems.push(`${POLICY_PATH} is not in ${commit}`);
  if (!lockfile) problems.push(`${LOCKFILE_PATH} is not in ${commit}`);

  // The full authorization check's result on this commit, as the private preflight recorded it. Every digest is compared
  // with the release commit's own blobs.
  let authorization = null;
  if (report) {
    const auth = report.authorization;
    const ap = [];
    if (!isObject(auth)) ap.push('the private preflight report records no authorization result: no binding is made without the full check');
    else {
      if (Object.keys(auth).join() !== AUTHORIZATION_REPORT_KEYS.join()) ap.push(`the private preflight report's authorization result must have exactly the fields ${AUTHORIZATION_REPORT_KEYS.join(', ')}`);
      if (auth.function !== AUTHORIZATION_FUNCTION) ap.push(`the private preflight report's authorization result is not from ${AUTHORIZATION_FUNCTION}()`);
      if (auth.result !== 'PASS' || auth.problems !== 0) ap.push(`the full authorization check did not pass on the private release commit (result ${JSON.stringify(auth.result)}, ${JSON.stringify(auth.problems)} problem(s)); no binding is made`);
      if (JSON.stringify(auth.gates) !== JSON.stringify(GATES)) ap.push(`the private preflight report's authorization result must name exactly the gates ${GATES.join(', ')}`);
      if (!policy || auth.policySha256 !== sha256Of(policy)) ap.push('the authorization result was not made with the policy text of this commit');
      if (!approval || auth.approvalManifestSha256 !== sha256Of(approval)) ap.push('the authorization result was not made with the approval manifest of this commit');
    }
    problems.push(...ap);
    if (!ap.length) authorization = { function: auth.function, result: auth.result, gates: [...auth.gates] };
  }

  let pack = null;
  try {
    pack = readPackOutput(tarballs);
  } catch (e) {
    problems.push(e.message);
  }
  if (pack) {
    if (pack.manifest.commit !== commit) problems.push(`the tarballs were packed from ${pack.manifest.commit}, not ${commit}`);
    if (pack.manifest.version !== version) problems.push(`the tarballs are for ${pack.manifest.version}, not ${version}`);
    const tc = pack.manifest.toolchain;
    if (!isObject(tc) || ['node', 'npm', 'platform'].some((k) => typeof tc[k] !== 'string' || !tc[k])) problems.push('release-manifest.json records no toolchain (node, npm, platform); pack with this release.mjs');
    const manifests = pack.packages.map((p) => p.pkg);
    problems.push(...packageSetProblems(manifests, version));
    const order = publishOrder(describe(manifests));
    if (order.join() !== pack.packages.map((p) => p.name).join()) problems.push(`the tarballs are not in dependency order (${order.join(', ')})`);
    const sources = files.filter((f) => /^packages\/[^/]+\/package\.json$/.test(f.path)).map((f) => JSON.parse(blobs.get(f.blob).toString('utf8')).name).sort();
    const packed = pack.packages.map((p) => p.name).sort();
    if (sources.join() !== packed.join()) problems.push(`the tarballs (${packed.join(', ')}) are not exactly the snapshot's packages (${sources.join(', ') || 'none'})`);
  }

  // The public destination (D-2) and readiness (D-9), from the published files themselves.
  const published = (path) => {
    const f = files.find((x) => x.path === path);
    return f ? blobs.get(f.blob) : null;
  };
  const dest = published(DESTINATION_PATH);
  if (!dest) problems.push(`${DESTINATION_PATH} is not published: no public destination (D-2)`);
  else {
    try {
      const destination = parseDestination(dest);
      problems.push(...releaseDestinationProblems(destination));
      if (version !== FIRST_PUBLIC_RELEASE) problems.push(...verifiedHistoryProblems(destination, version));
      problems.push(...metadataProblems(destination, files.filter((f) => PACKAGE_MANIFEST.test(f.path)).map((f) => ({ path: f.path, manifest: JSON.parse(blobs.get(f.blob).toString('utf8')) }))));
    } catch (e) {
      problems.push(e.message);
    }
  }
  for (const f of files) if (f.path.endsWith('.md') && NOT_READY.test(blobs.get(f.blob).toString('utf8'))) problems.push(`${f.path} is marked NOT READY: it may not be released`);

  let privacy = null;
  if (!privacyReport) problems.push('no privacy report (privacy.mjs scan): no binding is made for a snapshot whose privacy gate has not run');
  else {
    const evidence = privacyEvidenceProblems(privacyReport, {
      commit, tree: gitTreeId(files), allowlistSha256: sha256Of(Buffer.from(allowlist)), releaseManifestSha256: pack ? sha256Of(pack.raw) : null,
    });
    problems.push(...evidence.problems);
    // An excepted finding is bound only under the exception file the owner's approval manifest of this commit approves
    // for this snapshot and allowlist (the gate authenticates that manifest; this re-checks the report against it).
    const used = evidence.report?.exceptions;
    if (isObject(used)) {
      let ap;
      try {
        ap = approval ? JSON.parse(approval.toString('utf8'))?.owner?.privacyExceptions : undefined;
      } catch {
        ap = undefined;
      }
      if (!isObject(ap) || ap.sha256 !== used.sha256 || ap.snapshotTree !== gitTreeId(files) || ap.allowlistSha256 !== sha256Of(Buffer.from(allowlist))) {
        problems.push(`the privacy report applied an exception file that ${APPROVAL_PATH} of ${commit} does not approve for this snapshot and allowlist`);
      }
    }
    if (!evidence.problems.length) privacy = privacySummary(privacyReport, evidence.report);
  }
  if (problems.length) throw new ReleaseError('binding', problems.join('; '));

  return {
    schema: BINDING_SCHEMA,
    version,
    tag,
    private: {
      releaseCommit: commit,
      releaseTree: tree,
      approvalManifestSha256: sha256Of(approval),
      policySha256: sha256Of(policy),
      preflightReportSha256: sha256Of(Buffer.from(preflightReport)),
      authorization,
    },
    snapshot: {
      allowlistSha256: sha256Of(Buffer.from(allowlist)),
      tree: gitTreeId(files),
      excluded: [BINDING_DIR],
      files,
    },
    packages: pack.packages.map(({ name, file, sha256, integrity }) => ({ name, file, sha256, integrity })),
    build: {
      releaseManifestSha256: sha256Of(pack.raw),
      lockfileSha256: sha256Of(lockfile),
      toolchain: { node: pack.manifest.toolchain.node, npm: pack.manifest.toolchain.npm, platform: pack.manifest.toolchain.platform },
    },
    privacy,
    pending: PENDING_CHECKS.map(({ id, check }) => ({ id, check, status: 'pending' })),
    limitations: [...LIMITATIONS],
  };
}

/** Exact keys, in order: a binding with a missing, extra or reordered field is not this schema. */
function keys(value, where, expected, problems) {
  if (!isObject(value)) {
    problems.push(`${where} must be an object`);
    return false;
  }
  if (Object.keys(value).join() !== expected.join()) problems.push(`${where} must have exactly the fields ${expected.join(', ')}`);
  return true;
}

/** Every structural problem of a parsed binding. Run only on bytes whose signature verified. */
export function bindingProblems(b) {
  const p = [];
  if (!keys(b, 'binding', ['schema', 'version', 'tag', 'private', 'snapshot', 'packages', 'build', 'privacy', 'pending', 'limitations'], p)) return p;
  if (b.schema !== BINDING_SCHEMA) p.push(`schema is ${JSON.stringify(b.schema)}, not ${BINDING_SCHEMA}`);
  p.push(...releaseProblems(b));
  if (keys(b.private, 'private', ['releaseCommit', 'releaseTree', 'approvalManifestSha256', 'policySha256', 'preflightReportSha256', 'authorization'], p)) {
    for (const k of ['releaseCommit', 'releaseTree']) if (!SHA1.test(b.private[k] ?? '')) p.push(`private.${k} must be 40 hex digits`);
    for (const k of ['approvalManifestSha256', 'policySha256', 'preflightReportSha256']) if (!SHA256.test(b.private[k] ?? '')) p.push(`private.${k} must be 64 hex digits`);
    const a = b.private.authorization;
    if (keys(a, 'private.authorization', ['function', 'result', 'gates'], p)) {
      for (const k of ['function', 'result']) if (typeof a[k] !== 'string' || !a[k]) p.push(`private.authorization.${k} must be a non-empty string`);
      if (!Array.isArray(a.gates) || a.gates.some((g) => typeof g !== 'string')) p.push('private.authorization.gates must be a list of gate names');
    }
  }
  if (keys(b.snapshot, 'snapshot', ['allowlistSha256', 'tree', 'excluded', 'files'], p)) {
    if (!SHA256.test(b.snapshot.allowlistSha256 ?? '')) p.push('snapshot.allowlistSha256 must be 64 hex digits');
    if (!SHA1.test(b.snapshot.tree ?? '')) p.push('snapshot.tree must be 40 hex digits');
    if (JSON.stringify(b.snapshot.excluded) !== JSON.stringify([BINDING_DIR])) p.push(`snapshot.excluded must be ["${BINDING_DIR}"]`);
    const files = Array.isArray(b.snapshot.files) ? b.snapshot.files : [];
    if (!files.length) p.push('snapshot.files lists no file');
    const paths = files.map((f) => f?.path);
    for (const f of files) {
      const bad = [];
      if (!isObject(f) || Object.keys(f).join() !== 'path,mode,blob,sha256,size') bad.push('fields');
      else {
        if (!isSafePath(f.path)) bad.push('unsafe path');
        else if (f.path.startsWith(BINDING_DIR)) bad.push(`inside ${BINDING_DIR}`);
        if (!MODES.includes(f.mode)) bad.push('mode');
        if (!SHA1.test(f.blob ?? '')) bad.push('blob');
        if (!SHA256.test(f.sha256 ?? '')) bad.push('sha256');
        if (!Number.isSafeInteger(f.size) || f.size < 0) bad.push('size');
      }
      if (bad.length) p.push(`snapshot file ${JSON.stringify(f?.path)}: ${bad.join(', ')}`);
    }
    if (new Set(paths).size !== paths.length) p.push('snapshot.files has duplicate paths');
    const sorted = [...paths].sort((x, y) => Buffer.compare(Buffer.from(String(x)), Buffer.from(String(y))));
    if (paths.join('\n') !== sorted.join('\n')) p.push('snapshot.files is not sorted by path');
  }
  const pkgs = Array.isArray(b.packages) ? b.packages : [];
  if (!pkgs.length) p.push('packages lists no package');
  for (const k of pkgs) {
    if (!isObject(k) || Object.keys(k).join() !== 'name,file,sha256,integrity' || typeof k.name !== 'string' || !/^@sqlorbit\/[a-z0-9-]+$/.test(k.name) ||
      !isSafePath(k.file) || k.file.includes('/') || !k.file.endsWith('.tgz') || !SHA256.test(k.sha256 ?? '') || !INTEGRITY.test(k.integrity ?? '')) p.push(`package entry ${JSON.stringify(k?.name)} is malformed`);
  }
  if (new Set(pkgs.map((k) => k?.name)).size !== pkgs.length || new Set(pkgs.map((k) => k?.file)).size !== pkgs.length) p.push('packages has duplicate names or files');
  if (keys(b.build, 'build', ['releaseManifestSha256', 'lockfileSha256', 'toolchain'], p)) {
    for (const k of ['releaseManifestSha256', 'lockfileSha256']) if (!SHA256.test(b.build[k] ?? '')) p.push(`build.${k} must be 64 hex digits`);
    if (keys(b.build.toolchain, 'build.toolchain', ['node', 'npm', 'platform'], p)) for (const k of ['node', 'npm', 'platform']) if (typeof b.build.toolchain[k] !== 'string' || !b.build.toolchain[k]) p.push(`build.toolchain.${k} is empty`);
  }
  // The privacy evidence: its form here; whether it is a pass for this snapshot is B11.
  if (keys(b.privacy, 'privacy', ['reportSha256', 'result', 'snapshotTree', 'releaseManifestSha256', 'referencesSha256', 'exceptionsSha256', 'scanners', 'findings'], p)) {
    const v = b.privacy;
    for (const k of ['reportSha256', 'releaseManifestSha256', 'referencesSha256']) if (!SHA256.test(v[k] ?? '')) p.push(`privacy.${k} must be 64 hex digits`);
    if (v.exceptionsSha256 !== null && !SHA256.test(v.exceptionsSha256 ?? '')) p.push('privacy.exceptionsSha256 must be null or 64 hex digits');
    if (!SHA1.test(v.snapshotTree ?? '')) p.push('privacy.snapshotTree must be 40 hex digits');
    if (typeof v.result !== 'string') p.push('privacy.result must be a string');
    const scanners = Array.isArray(v.scanners) ? v.scanners : [];
    if (!scanners.length) p.push('privacy.scanners lists no scanner');
    for (const s of scanners) {
      if (
        !isObject(s) || Object.keys(s).join() !== BOUND_SCANNER_FIELDS.join() || ['name', 'version', 'status', 'runtime'].some((k) => typeof s[k] !== 'string' || !s[k])
        || ['image', 'imageId'].some((k) => s[k] !== null && (typeof s[k] !== 'string' || !s[k]))
      ) p.push(`privacy scanner entry ${JSON.stringify(s?.name)} is malformed: it must have exactly the fields ${BOUND_SCANNER_FIELDS.join(', ')}`);
    }
    if (keys(v.findings, 'privacy.findings', ['total', 'excepted', 'open'], p)) for (const k of ['total', 'excepted', 'open']) if (!Number.isSafeInteger(v.findings[k]) || v.findings[k] < 0) p.push(`privacy.findings.${k} must be a count`);
  }
  const expectedPending = PENDING_CHECKS.map(({ id, check }) => ({ id, check, status: 'pending' }));
  if (JSON.stringify(b.pending) !== JSON.stringify(expectedPending)) p.push(`pending must list exactly the checks ${PENDING_CHECKS.map((c) => c.id).join(', ')}, each with status "pending"; a binding cannot record a public check as done`);
  if (JSON.stringify(b.limitations) !== JSON.stringify(LIMITATIONS)) p.push('limitations must be the statement of this tool, unchanged');
  return p;
}

// ---------------------------------------------------------------------------------------------------
// Signatures (OpenSSH, `ssh-keygen -Y`)

let keygen = null;
/** ssh-keygen with -Y support: SQLORBIT_SSH_KEYGEN, then PATH, then (Windows) the copy Git for Windows ships. */
export function sshKeygen() {
  if (keygen) return keygen;
  const candidates = [process.env.SQLORBIT_SSH_KEYGEN, 'ssh-keygen'].filter(Boolean);
  if (process.platform === 'win32') {
    try {
      const exec = execFileSync('git', ['--exec-path'], { encoding: 'utf8' }).trim();
      candidates.push(join(exec, '..', '..', '..', 'usr', 'bin', 'ssh-keygen.exe'));
    } catch {
      // no Git: PATH only
    }
  }
  for (const program of candidates) {
    const r = spawnSync(program, ['-Y', 'sign', '--help'], { encoding: 'utf8' });
    if (!r.error && /-Y find-principals/.test(`${r.stdout}${r.stderr}`)) return (keygen = program);
  }
  throw new ReleaseError('ssh-keygen', `ssh-keygen with -Y signature support (OpenSSH 8.2 or later) was not found (tried ${candidates.join(', ')})`);
}

/** Signs a binding file with the owner's key, as FILE.sig. Refuses to replace an existing signature. */
export function signBinding({ binding, key }) {
  const problems = bindingProblems(JSON.parse(readFileSync(binding, 'utf8')));
  if (problems.length) throw new ReleaseError('sign', `not a valid binding, not signed: ${problems.join('; ')}`);
  if (existsSync(`${binding}.sig`)) throw new ReleaseError('sign', `${binding}.sig already exists; remove it deliberately before signing again`);
  const r = spawnSync(sshKeygen(), ['-q', '-Y', 'sign', '-f', key, '-n', NAMESPACE, binding], { encoding: 'utf8' });
  if (r.status !== 0) throw new ReleaseError('sign', `ssh-keygen -Y sign failed: ${`${r.stderr}${r.stdout}`.trim().split('\n')[0]}`);
  return `${binding}.sig`;
}

/**
 * Verifies `signature` over the exact bytes `data` against `signers` (allowed_signers text), in the binding namespace.
 * Returns { ok, principal, detail }. No signer, no signature or a key outside the list is a failure.
 */
export function verifySignature({ data, signature, signers }) {
  const lines = (signers ?? '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!lines.length) return { ok: false, detail: `no allowed signers configured (${SIGNERS_ENV} or --signers)` };
  if (!signature || !signature.length) return { ok: false, detail: `no signature (${SIGNATURE_PATH})` };
  const dir = mkdtempSync(join(tmpdir(), 'sqlorbit-binding-'));
  try {
    const allowed = join(dir, 'allowed_signers');
    const sig = join(dir, 'binding.json.sig');
    writeFileSync(allowed, `${lines.join('\n')}\n`);
    writeFileSync(sig, signature);
    const found = spawnSync(sshKeygen(), ['-Y', 'find-principals', '-s', sig, '-f', allowed], { encoding: 'utf8' });
    const principals = found.status === 0 ? found.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
    if (!principals.length) return { ok: false, detail: `the signature is not by a key in the allowed signers (${`${found.stderr}`.trim().split('\n')[0] || 'no principal'})` };
    let last = '';
    for (const principal of principals) {
      const v = spawnSync(sshKeygen(), ['-Y', 'verify', '-f', allowed, '-I', principal, '-n', NAMESPACE, '-s', sig], { input: data });
      if (v.status === 0) return { ok: true, principal, detail: `signed by ${principal}, namespace ${NAMESPACE}` };
      last = `${v.stderr ?? ''}${v.stdout ?? ''}`.trim().split('\n')[0];
    }
    return { ok: false, detail: `the signature does not verify in namespace ${NAMESPACE}: ${last}` };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------------
// Verification

/** Tarballs in `dir` against the binding: exactly its files, with its digests, names, version and pins. */
function tarballProblems(dir, binding) {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [`${dir} is not a directory`];
  const p = [];
  const present = readdirSync(dir).filter((f) => f.endsWith('.tgz'));
  const manifests = [];
  for (const k of binding.packages) {
    const file = join(dir, k.file);
    if (!existsSync(file)) {
      p.push(`missing ${k.file}`);
      continue;
    }
    const bytes = readFileSync(file);
    if (sha256Of(bytes) !== k.sha256 || integrityOf(bytes) !== k.integrity) {
      p.push(`${k.file} does not match the bound sha256 and integrity`);
      continue;
    }
    const m = tarballManifest(bytes);
    if (m.name !== k.name) p.push(`${k.file} contains ${m.name}, not ${k.name}`);
    manifests.push(m);
  }
  for (const f of present) if (!binding.packages.some((k) => k.file === f)) p.push(`${f} is not in the binding`);
  if (!p.length) p.push(...packageSetProblems(manifests, binding.version));
  return p;
}

/** Where a rebuild differs from the bound tarball: content (and which files), or only the archive bytes. */
function rebuildDifference(boundBytes, rebuiltBytes) {
  if (!boundBytes) return 'differs from the bound digests';
  const want = readTarball(boundBytes);
  const got = readTarball(rebuiltBytes);
  const diff = [...new Set([...want.keys(), ...got.keys()])].filter((n) => !want.has(n) || !got.has(n) || !want.get(n).equals(got.get(n)));
  return diff.length ? `content differs in ${diff.slice(0, 4).join(', ')}${diff.length > 4 ? ` (+${diff.length - 4})` : ''}` : 'same files, but the archive bytes differ (not bit-for-bit reproducible)';
}

/** The checks that need private material (the private repository, the privacy report, the private preflight report). */
export const PRIVATE_CHECKS = Object.freeze(['B10', 'B12', 'B14', 'B16']);
/**
 * Every check the publish step of a public release repository needs, each PASS. NOT RUN is
 * never enough: the publish step gives the tarballs it publishes (B8) and its hosted build of them (B9).
 */
export const PUBLICATION_CHECKS = Object.freeze(['R0', 'B1', 'B2', 'B3', 'B4', 'B5', 'B6', 'B7', 'B8', 'B9', 'B11', 'B13', 'B15']);

/**
 * Why a verification result does not permit publishing from a release binding: a check of PUBLICATION_CHECKS that is
 * missing, NOT RUN or FAIL, any other check that FAILs, or a result that is not ok. An empty list only when all pass.
 * It decides nothing on its own: release.mjs refuses publication from a binding while SPLIT_PUBLICATION_ENABLED is false.
 */
export function splitPublicationProblems(result) {
  const checks = Array.isArray(result?.checks) ? result.checks : [];
  const p = [];
  for (const id of PUBLICATION_CHECKS) {
    const c = checks.find((x) => x.id === id);
    if (!c) p.push(`release binding ${id} was not evaluated: publication needs it to pass`);
    else if (c.state !== 'PASS') p.push(`release binding ${id} is ${c.state}, not PASS: ${c.name}${c.detail ? ` (${c.detail})` : ''}`);
  }
  for (const c of checks) if (!PUBLICATION_CHECKS.includes(c.id) && c.state === 'FAIL') p.push(`release binding ${c.id} FAILED: ${c.name}${c.detail ? ` (${c.detail})` : ''}`);
  if (result?.ok !== true) p.push('the release binding did not verify');
  return p;
}

/**
 * Verifies a checkout of the public release repository against its signed binding. Every check is PASS, FAIL or
 * NOT RUN; the binding's pending checks are reported as pending. Content is read only after its signature verified.
 *
 * `rebuilt` is the output of `release.mjs pack` from this checkout (the hosted rebuild); `tarballs` is any set of
 * tarballs to compare (as downloaded, or as about to be published); `privateRepo` with `allowlist` checks the
 * private half of the binding, for those with access to the private repository.
 */
export function verifyRelease({ snapshot, signers, expectVersion, expectTag = releaseTag(expectVersion), expectCommit, tarballs, rebuilt, privateRepo, allowlist, privacyReport, preflightReport, publicTip }) {
  const checks = [];
  const check = (id, cls, name, fn) => {
    let r;
    try {
      r = fn();
    } catch (e) {
      r = { ok: false, detail: `error: ${e.message}` };
    }
    const state = r.skipped ? 'NOT RUN' : r.ok ? 'PASS' : 'FAIL';
    checks.push({ id, class: cls, name, state, detail: r.detail ?? '' });
    return state === 'PASS';
  };
  const gitIn = (args) => run(snapshot, ['-c', 'core.quotepath=off', ...args]);
  let head = null;
  let committed = null;
  let binding = null;

  const repoOk = check('R0', 'snapshot', 'the snapshot is a Git checkout of one commit', () => {
    if (!existsSync(join(snapshot, '.git'))) return { ok: false, detail: `${snapshot} is not a Git checkout: the commit cannot be bound` };
    // Not a directory inside some other checkout: Git would answer for that one.
    const top = gitIn(['rev-parse', '--show-toplevel']).trim();
    if (!sameDirectory(top, snapshot)) return { ok: false, detail: `${snapshot} is inside the checkout ${top}, not a checkout of its own` };
    head = gitIn(['rev-parse', 'HEAD']).trim();
    committed = treeEntries(snapshot, head);
    if (expectCommit !== undefined && head !== expectCommit) return { ok: false, detail: `the checkout is ${head}, not the expected commit ${expectCommit}` };
    return { ok: true, detail: head };
  });

  let data = null;
  const sigOk = repoOk && check('B1', 'authenticity', `signature over ${BINDING_PATH} (pinned allowed signers, namespace ${NAMESPACE})`, () => {
    const at = (path) => committed.find((e) => e.path === path);
    const b = at(BINDING_PATH);
    const s = at(SIGNATURE_PATH);
    if (!b) return { ok: false, detail: `${BINDING_PATH} is not in the committed snapshot` };
    if (!s) return { ok: false, detail: `${SIGNATURE_PATH} is not in the committed snapshot` };
    const blobs = readBlobs(snapshot, [b.blob, s.blob]);
    data = blobs.get(b.blob);
    return verifySignature({ data, signature: blobs.get(s.blob), signers });
  });
  if (!sigOk && repoOk) checks.push({ id: 'B2', class: 'integrity', name: 'binding well-formed', state: 'FAIL', detail: 'not evaluated: the signature did not verify, so its content is not used' });

  const formOk = sigOk && check('B2', 'integrity', 'binding well-formed (schema, fields, safe sorted unique paths, digests, pending checks)', () => {
    try {
      binding = JSON.parse(data.toString('utf8'));
    } catch {
      return { ok: false, detail: 'not valid JSON' };
    }
    if (data.toString('utf8') !== serialize(binding)) return { ok: false, detail: 'not in the canonical form this tool writes' };
    const p = bindingProblems(binding);
    return { ok: !p.length, detail: p.slice(0, 6).join('; ') };
  });

  if (formOk) {
    const files = binding.snapshot.files;
    const listed = new Map(files.map((f) => [f.path, f]));

    check('B3', 'integrity', 'expected version and dist-tag', () => {
      const p = [];
      if (expectVersion !== undefined && binding.version !== expectVersion) p.push(`the binding is for ${binding.version}, not ${expectVersion}`);
      if (binding.tag !== expectTag) p.push(`the binding is for dist-tag ${binding.tag}, not ${expectTag}`);
      return { ok: !p.length, detail: p.join('; ') || `${binding.version} under ${binding.tag}` };
    });

    check('B4', 'integrity', 'the bound file list hashes to the bound snapshot tree', () => {
      const computed = gitTreeId(files);
      return { ok: computed === binding.snapshot.tree, detail: computed === binding.snapshot.tree ? `tree ${computed}, ${files.length} files` : `the file list hashes to ${computed}, the binding names ${binding.snapshot.tree}` };
    });

    check('B5', 'integrity', 'committed snapshot = bound files exactly (path, mode, blob), plus only the binding and its signature', () => {
      const p = [];
      const extra = committed.filter((e) => e.path.startsWith(BINDING_DIR));
      if (extra.map((e) => e.path).sort().join() !== [BINDING_PATH, SIGNATURE_PATH].sort().join()) p.push(`${BINDING_DIR} must hold exactly binding.json and binding.json.sig`);
      for (const e of extra) if (e.mode !== '100644') p.push(`${e.path} has mode ${e.mode}`);
      const rest = committed.filter((e) => !e.path.startsWith(BINDING_DIR));
      for (const e of rest) {
        const f = listed.get(e.path);
        if (!f) p.push(`unbound file ${e.path}`);
        else if (e.type !== 'blob' || e.mode !== f.mode || e.blob !== f.blob) p.push(`${e.path} differs from the binding (${e.mode} ${e.blob.slice(0, 12)})`);
      }
      const inCommit = new Set(rest.map((e) => e.path));
      for (const f of files) if (!inCommit.has(f.path)) p.push(`missing ${f.path}`);
      return { ok: !p.length, detail: p.slice(0, 8).join('; ') + (p.length > 8 ? ` (+${p.length - 8} more)` : '') || `${rest.length} files` };
    });

    check('B6', 'integrity', 'files on disk = committed snapshot (no modified, missing or untracked file)', () => {
      const p = [];
      for (const f of files) {
        const file = join(snapshot, ...f.path.split('/'));
        if (!existsSync(file)) {
          p.push(`missing on disk ${f.path}`);
          continue;
        }
        const bytes = readFileSync(file);
        if (gitBlobId(bytes) !== f.blob || sha256Of(bytes) !== f.sha256) p.push(`modified on disk ${f.path}`);
      }
      const status = gitIn(['status', '--porcelain', '--untracked-files=all']).split('\n').filter(Boolean);
      for (const l of status) p.push(`working tree: ${l}`);
      return { ok: !p.length, detail: p.slice(0, 8).join('; ') + (p.length > 8 ? ` (+${p.length - 8} more)` : '') || `${files.length} files` };
    });

    check('B7', 'integrity', "the snapshot's package manifests = the bound packages (names, version, not private, exact pins)", () => {
      const sources = files.filter((f) => /^packages\/[^/]+\/package\.json$/.test(f.path)).map((f) => JSON.parse(readFileSync(join(snapshot, ...f.path.split('/')), 'utf8')));
      const p = [];
      const names = sources.map((m) => m.name).sort();
      const bound = binding.packages.map((k) => k.name).sort();
      if (names.join() !== bound.join()) p.push(`the snapshot's packages (${names.join(', ')}) are not the bound packages (${bound.join(', ')})`);
      p.push(...packageSetProblems(sources, binding.version));
      const order = publishOrder(describe(sources));
      if (!p.length && order.join() !== binding.packages.map((k) => k.name).join()) p.push(`the bound packages are not in dependency order (${order.join(', ')})`);
      return { ok: !p.length, detail: p.slice(0, 6).join('; ') || `${sources.length} packages at ${binding.version}` };
    });

    check('B8', 'packages', 'tarballs = bound sha256 and integrity, exactly the bound set', () => {
      if (!tarballs) return { skipped: true, detail: 'no --tarballs given' };
      const p = tarballProblems(tarballs, binding);
      return { ok: !p.length, detail: p.slice(0, 6).join('; ') || `${binding.packages.length} tarballs` };
    });

    check('B9', 'reproducibility', 'rebuild from this checkout = bound tarballs, bit for bit', () => {
      if (!rebuilt) return { skipped: true, detail: 'no --rebuilt given: reproducibility UNVERIFIED' };
      const pack = readPackOutput(rebuilt);
      // The bound bytes, where --tarballs supplies them and they match the binding, to say what a mismatch is.
      const boundBytes = (k) => {
        const file = tarballs ? join(tarballs, k.file) : null;
        const bytes = file && existsSync(file) ? readFileSync(file) : null;
        return bytes && integrityOf(bytes) === k.integrity ? bytes : null;
      };
      const p = [];
      if (pack.manifest.commit !== head) p.push(`the rebuild was packed from ${pack.manifest.commit}, not this checkout (${head})`);
      if (pack.manifest.version !== binding.version) p.push(`the rebuild is ${pack.manifest.version}, not ${binding.version}`);
      const byFile = new Map(pack.packages.map((k) => [k.file, k]));
      for (const k of binding.packages) {
        const r = byFile.get(k.file);
        if (!r) p.push(`the rebuild has no ${k.file}`);
        else if (r.integrity !== k.integrity || r.sha256 !== k.sha256) p.push(`${k.file}: ${rebuildDifference(boundBytes(k), r.bytes)}`);
      }
      for (const r of pack.packages) if (!binding.packages.some((k) => k.file === r.file)) p.push(`the rebuild has an unbound ${r.file}`);
      const tc = pack.manifest.toolchain;
      const same = isObject(tc) && ['node', 'npm', 'platform'].every((k) => tc[k] === binding.build.toolchain[k]);
      return { ok: !p.length, detail: p.slice(0, 6).join('; ') || `${binding.packages.length} of ${binding.packages.length} bit-for-bit identical${same ? '' : ` (toolchain ${JSON.stringify(tc)} differs from the bound ${JSON.stringify(binding.build.toolchain)})`}` };
    });

    check('B10', 'private source', 'private half: release commit, tree, digests and allowlisted selection (needs the private repository)', () => {
      if (!privateRepo) return { skipped: true, detail: 'no --private-repo: the private half is the signer\'s statement only' };
      if (!allowlist) return { ok: false, detail: '--private-repo needs --allowlist' };
      const r = binding.private.releaseCommit;
      const p = [];
      let tree = null;
      try {
        tree = run(privateRepo, ['rev-parse', '--verify', `${r}^{tree}`]).trim();
      } catch {
        return { ok: false, detail: `${r} is not in ${privateRepo}` };
      }
      if (tree !== binding.private.releaseTree) p.push(`the tree of ${r} is ${tree}, not ${binding.private.releaseTree}`);
      if (sha256Of(Buffer.from(allowlist)) !== binding.snapshot.allowlistSha256) p.push('the allowlist is not the bound one');
      const entries = treeEntries(privateRepo, r);
      const digest = (path) => {
        const e = entries.find((x) => x.path === path);
        return e ? sha256Of(readBlobs(privateRepo, [e.blob]).get(e.blob)) : null;
      };
      if (digest(APPROVAL_PATH) !== binding.private.approvalManifestSha256) p.push(`${APPROVAL_PATH} differs`);
      if (digest(POLICY_PATH) !== binding.private.policySha256) p.push(`${POLICY_PATH} differs`);
      if (digest(LOCKFILE_PATH) !== binding.build.lockfileSha256) p.push(`${LOCKFILE_PATH} differs`);
      if (!p.length) {
        const { files: selected } = selectSnapshot({ repo: privateRepo, commit: r, allowlist });
        if (serialize(selected) !== serialize(files)) p.push('the allowlisted selection of the release commit is not the bound file list');
      }
      return { ok: !p.length, detail: p.join('; ') || `${r}: tree, digests and selection match` };
    });

    check('B11', 'privacy', `bound privacy evidence: PASS from ${MANDATORY_SCANNERS.join(', ')} for exactly this snapshot and these tarballs`, () => {
      const v = binding.privacy;
      const p = [];
      if (v.result !== 'PASS') p.push(`the bound privacy result is ${v.result}, not PASS`);
      if (v.scanners.map((s) => s.name).join() !== MANDATORY_SCANNERS.join()) p.push(`the bound scanners are ${v.scanners.map((s) => s.name).join(', ')}, not ${MANDATORY_SCANNERS.join(', ')}`);
      for (const s of v.scanners) if (s.status !== 'completed') p.push(`${s.name} is ${s.status}: missing scanner evidence is not a pass`);
      p.push(...boundScannerProblems(v.scanners));
      if (v.findings.open !== 0 || v.findings.total !== v.findings.excepted) p.push(`${v.findings.open} open finding(s) of ${v.findings.total}, ${v.findings.excepted} excepted`);
      if (v.findings.excepted > 0 && v.exceptionsSha256 === null) p.push('findings are excepted without an exception file');
      if (v.snapshotTree !== binding.snapshot.tree) p.push(`the privacy gate scanned the snapshot tree ${v.snapshotTree}, not the bound ${binding.snapshot.tree}`);
      if (v.releaseManifestSha256 !== binding.build.releaseManifestSha256) p.push('the privacy gate scanned other tarballs than the bound ones');
      return { ok: !p.length, detail: p.join('; ') || `PASS (${v.scanners.map((s) => `${s.name} ${s.version}${s.imageId ? ` ${s.runtime} ${s.imageId.slice(0, 19)}` : ''}`).join(', ')}); ${v.findings.total} finding(s), all named by ${v.exceptionsSha256 ? `the exception file ${v.exceptionsSha256.slice(0, 12)}` : 'no exception file'}` };
    });

    check('B12', 'privacy', 'the privacy report is the bound one and is evidence for this binding (needs the private report)', () => {
      if (!privacyReport) return { skipped: true, detail: "no --privacy-report: the privacy evidence is the signer's statement only" };
      if (sha256Of(Buffer.from(privacyReport)) !== binding.privacy.reportSha256) return { ok: false, detail: 'the privacy report is not the bound one (sha256 differs)' };
      const { problems } = privacyEvidenceProblems(privacyReport, {
        commit: binding.private.releaseCommit, tree: binding.snapshot.tree, allowlistSha256: binding.snapshot.allowlistSha256, releaseManifestSha256: binding.build.releaseManifestSha256,
      });
      return { ok: !problems.length, detail: problems.slice(0, 6).join('; ') || 'the bound report, PASS, for this commit, snapshot, allowlist and tarballs' };
    });

    // The signer's statement that the full check passed on the private release commit: anything else is refused.
    // Public: it reads only the binding.
    check('B13', 'authorization', `signed authorization statement: ${AUTHORIZATION_FUNCTION}() PASS on the private release commit (${GATES.join(', ')})`, () => {
      const a = binding.private.authorization;
      const p = [];
      if (a.function !== AUTHORIZATION_FUNCTION) p.push(`the bound authorization result is from ${a.function}, not ${AUTHORIZATION_FUNCTION}()`);
      if (a.result !== 'PASS') p.push(`the bound authorization result is ${a.result}, not PASS`);
      if (JSON.stringify(a.gates) !== JSON.stringify(GATES)) p.push(`the bound authorization result names the gates ${a.gates.join(', ') || 'none'}, not exactly ${GATES.join(', ')}`);
      return { ok: !p.length, detail: p.join('; ') || `PASS on ${binding.private.releaseCommit} (report sha256 ${binding.private.preflightReportSha256.slice(0, 12)}, policy sha256 ${binding.private.policySha256.slice(0, 12)}): the signer's statement` };
    });

    check('B14', 'authorization', 'the private preflight report is the bound one and records that result for this release commit (needs the private report)', () => {
      if (!preflightReport) return { skipped: true, detail: "no --preflight-report: the authorization result is the signer's statement only" };
      if (sha256Of(Buffer.from(preflightReport)) !== binding.private.preflightReportSha256) return { ok: false, detail: 'the private preflight report is not the bound one (sha256 differs)' };
      let r;
      try {
        r = JSON.parse(Buffer.from(preflightReport).toString('utf8'));
      } catch {
        return { ok: false, detail: 'the private preflight report is not valid JSON' };
      }
      const p = [];
      const a = isObject(r) ? r.authorization : null;
      if (!isObject(r) || r.schema !== PREFLIGHT_SCHEMA) p.push(`the private preflight report is not ${PREFLIGHT_SCHEMA}`);
      else {
        if (r.ok !== true || !Array.isArray(r.problems) || r.problems.length) p.push('the private preflight report does not pass');
        if (r.commit !== binding.private.releaseCommit || r.tree !== binding.private.releaseTree) p.push('the private preflight report is for another commit or tree');
        if (r.version !== binding.version || r.tag !== binding.tag) p.push('the private preflight report is for another version or dist-tag');
        if (!isObject(a) || a.function !== binding.private.authorization.function || a.result !== 'PASS' || a.problems !== 0 || JSON.stringify(a.gates) !== JSON.stringify(binding.private.authorization.gates)) p.push("the report's authorization result is not the bound PASS");
        else {
          if (a.policySha256 !== binding.private.policySha256 || a.approvalManifestSha256 !== binding.private.approvalManifestSha256) p.push("the report's authorization result was made with another policy text or approval manifest");
        }
      }
      return { ok: !p.length, detail: p.join('; ') || 'the bound report: the full check passed on this release commit, with the bound policy and approval' };
    });

    // The first public release started the public history; every later one continues it. The record is a bound file.
    check('B15', 'history', 'public parent and ancestry: exactly the recorded public history, or no parent for the first public release', () => {
      const parents = rawParents(snapshot, head);
      if (binding.version === FIRST_PUBLIC_RELEASE) return { ok: !parents.length && publicTip === undefined, detail: parents.length ? `${head} has ${parents.length} parent(s), but ${binding.version} started the public history and has none` : publicTip !== undefined ? 'a public tip was given for a release without a parent' : 'no parent' };
      const e = committed.find((x) => x.path === DESTINATION_PATH);
      if (!e) return { ok: false, detail: `${DESTINATION_PATH} is not in the committed snapshot` };
      const destination = parseDestination(readBlobs(snapshot, [e.blob]).get(e.blob));
      const p = verifiedHistoryProblems(destination, binding.version);
      if (p.length) return { ok: false, detail: p.join('; ') };
      const { parent, ancestors } = destination.history;
      if (parents.length !== 1 || parents[0] !== parent) return { ok: false, detail: `${head} has the parent(s) ${parents.join(', ') || 'none'}, not exactly ${parent}` };
      if (publicTip !== undefined && publicTip !== parent) return { ok: false, detail: `the tip of the public main is ${publicTip}, not the recorded parent ${parent}: this is no fast-forward of it` };
      const actual = linearHistory(snapshot, parent);
      if (actual.join() !== ancestors.join()) return { ok: false, detail: `the ancestry of ${parent} (${actual.length} commit(s)) is not the recorded one (${ancestors.length})` };
      return { ok: true, detail: `one parent ${parent}, ${ancestors.length} public ancestor(s) down to ${ancestors.at(-1)}, as recorded` };
    });

    check('B16', 'history', 'no commit or tag object of this checkout is in the private repository (needs the private repository)', () => {
      if (!privateRepo) return { skipped: true, detail: 'no --private-repo: not compared' };
      const objects = gitIn(['cat-file', '--batch-all-objects', '--batch-check=%(objecttype) %(objectname)']).split('\n').filter((l) => /^(commit|tag) /.test(l)).map((l) => l.split(' ')[1]);
      const found = run(privateRepo, ['cat-file', '--batch-check=%(objecttype) %(objectname)'], { input: `${objects.join('\n')}\n` }).split('\n').filter((l) => /^(commit|tag) [0-9a-f]{40}$/.test(l));
      return { ok: objects.length > 0 && !found.length, detail: found.length ? `${found.length} object(s) of the private repository are in this checkout, first ${found[0].split(' ')[1]}` : `${objects.length} commit and tag object(s), none of them private` };
    });
  }

  const failed = checks.filter((c) => c.state === 'FAIL');
  // B10, B12, B14 and B16 need private material: not running them does not make a public verification partial.
  const notRun = checks.filter((c) => c.state === 'NOT RUN' && !PRIVATE_CHECKS.includes(c.id)).map((c) => c.id);
  const result = failed.length || !formOk ? 'REJECTED' : notRun.length ? `VERIFIED-PARTIAL (not run: ${notRun.join(', ')})` : 'VERIFIED';
  return {
    result,
    ok: !failed.length && formOk,
    complete: !failed.length && formOk && !notRun.length,
    head,
    binding: formOk ? binding : null,
    checks,
    pending: formOk ? binding.pending : PENDING_CHECKS.map(({ id, check }) => ({ id, check, status: 'pending' })),
    limitations: [...LIMITATIONS],
  };
}

// ---------------------------------------------------------------------------------------------------
// Command line

const scriptRepo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) out._.push(a);
    else if (['--allow-partial', '--rules-only'].includes(a)) out[a.slice(2)] = true;
    else {
      if (i + 1 >= argv.length) throw new ReleaseError('usage', `${a} needs a value`);
      out[a.slice(2)] = argv[++i];
    }
  }
  return out;
}
const need = (o, ...names) => {
  const missing = names.filter((n) => typeof o[n] !== 'string' || !o[n]);
  if (missing.length) throw new ReleaseError('usage', `missing ${missing.map((n) => `--${n}`).join(', ')}`);
};

function main() {
  let o;
  try {
    o = args(process.argv.slice(2));
    const command = o._[0];
    const repo = resolve(o.repo ?? scriptRepo);
    if (command === 'select') {
      need(o, 'commit', 'allowlist');
      const { files } = selectSnapshot({ repo, commit: o.commit, allowlist: readFileSync(o.allowlist), ignorePin: o['rules-only'] === true });
      for (const f of files) console.log(f.path);
      const list = files.map((f) => f.path).join('\n');
      console.log(`${files.length} files of ${o.commit}, file list sha256 ${sha256Of(Buffer.from(`${list}\n`))}, snapshot tree ${gitTreeId(files)}${o['rules-only'] ? ' (rules only: allowlist.files not compared; NOT an approved file set)' : ' (equal to allowlist.files)'}`);
    } else if (command === 'check') {
      need(o, 'snapshot', 'commit', 'allowlist');
      const allowlist = readFileSync(o.allowlist);
      const { files } = selectSnapshot({ repo, commit: o.commit, allowlist });
      const p = snapshotDirectoryProblems({ dir: resolve(o.snapshot), files, allowlist });
      for (const x of p) console.log(`FAIL ${x}`);
      console.log(p.length ? `RESULT: REJECTED (${p.length} problem(s))` : `RESULT: ${files.length} files, each equal to its blob in ${o.commit}; nothing missing or extra; required build files and ${files.filter((f) => PACKAGE_MANIFEST.test(f.path)).length} package manifests present`);
      if (p.length) process.exitCode = 1;
    } else if (command === 'export') {
      need(o, 'commit', 'allowlist', 'out');
      const { files, blobs } = selectSnapshot({ repo, commit: o.commit, allowlist: readFileSync(o.allowlist) });
      exportSnapshot({ files, blobs, out: resolve(o.out), binding: o['with-binding'] ? resolve(o['with-binding']) : null });
      console.log(`exported ${files.length} files of ${o.commit} (snapshot tree ${gitTreeId(files)})${o['with-binding'] ? ` and the signed binding in ${BINDING_DIR}` : ''}`);
    } else if (command === 'binding') {
      need(o, 'commit', 'version', 'tag', 'allowlist', 'preflight-report', 'privacy-report', 'tarballs', 'out');
      if (existsSync(o.out)) throw new ReleaseError('binding', `${o.out} already exists`);
      const binding = createBinding({
        repo, commit: o.commit, version: o.version, tag: o.tag, allowlist: readFileSync(o.allowlist),
        preflightReport: readFileSync(o['preflight-report']), privacyReport: readFileSync(o['privacy-report']), tarballs: resolve(o.tarballs),
      });
      const text = serialize(binding);
      writeFileSync(o.out, text);
      console.log(`binding ${o.out} sha256 ${sha256Of(Buffer.from(text))}: ${binding.snapshot.files.length} files, snapshot tree ${binding.snapshot.tree}, ${binding.packages.length} packages`);
      console.log('UNSIGNED. It authorizes nothing until the owner signs it (snapshot.mjs sign), and publication stays a separate act.');
      for (const p of binding.pending) console.log(`pending: ${p.id}: ${p.check}`);
    } else if (command === 'sign') {
      need(o, 'binding', 'key');
      console.log(`signed: ${signBinding({ binding: resolve(o.binding), key: resolve(o.key) })} (namespace ${NAMESPACE})`);
    } else if (command === 'verify') {
      need(o, 'snapshot');
      const r = verifyRelease({
        snapshot: resolve(o.snapshot),
        signers: o.signers ? readFileSync(o.signers, 'utf8') : process.env[SIGNERS_ENV],
        expectVersion: o['expect-version'],
        expectTag: o['expect-tag'] ?? releaseTag(o['expect-version']),
        expectCommit: o['expect-commit'],
        tarballs: o.tarballs ? resolve(o.tarballs) : undefined,
        rebuilt: o.rebuilt ? resolve(o.rebuilt) : undefined,
        privateRepo: o['private-repo'] ? resolve(o['private-repo']) : undefined,
        allowlist: o.allowlist ? readFileSync(o.allowlist) : undefined,
        privacyReport: o['privacy-report'] ? readFileSync(o['privacy-report']) : undefined,
        preflightReport: o['preflight-report'] ? readFileSync(o['preflight-report']) : undefined,
        publicTip: o['public-tip'],
      });
      for (const c of r.checks) console.log(`${c.state.padEnd(7)} ${c.id.padEnd(3)} [${c.class}] ${c.name}${c.detail ? ` -- ${c.detail}` : ''}`);
      for (const p of r.pending) console.log(`PENDING ${p.id}: ${p.check}`);
      for (const l of r.limitations) console.log(`LIMITATION ${l}`);
      console.log(`RESULT: ${r.result}`);
      if (o.json) writeFileSync(o.json, serialize({ result: r.result, head: r.head, checks: r.checks, pending: r.pending, limitations: r.limitations }));
      if (!r.ok || (!r.complete && !o['allow-partial'])) process.exitCode = 1;
    } else {
      throw new ReleaseError('usage', 'commands: select, export, check, binding, sign, verify');
    }
  } catch (e) {
    console.error(`snapshot ${o?._?.[0] ?? ''}: ${e.code ? `${e.code}: ` : ''}${e.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
