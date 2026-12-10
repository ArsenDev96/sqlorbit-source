/**
 * Release logic shared by scripts/release/release.mjs and tests/release: the publish-order planner, the
 * lockstep-version and gate checks, a dependency-free tarball reader, and a restartable publisher that
 * never republishes a version. Network access goes through injected `registry` and `publisher` objects,
 * so the tests run it against a local mock registry.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

// ---------------------------------------------------------------------------------------------------
// Release-authorization names shared by the public and the private side (Step 283, O-4, PROPOSED, NOT ADOPTED).
// The EBSA-001 authorization check itself is private-only; the public side needs only these names: where the private
// release commit keeps the policy text and the approval manifest (read by the private side only), which variable carries
// the owner's allowed signers, and the ten gate identifiers a release binding states as passed.

export const POLICY_PATH = 'EBSA-001.md';
export const EVIDENCE_ROOT = 'docs/security-verification/ebsa-001/';
export const APPROVAL_PATH = `${EVIDENCE_ROOT}approval.json`;
export const SIGNERS_ENV = 'SQLORBIT_EBSA_OWNER_SIGNERS';
export const GATES = Object.freeze(['E1', 'E2', 'E3', 'E4', 'E5', 'E6', 'E7', 'E8', 'E9', 'E10']);
/** The function whose result on the private release commit a release binding carries. */
export const AUTHORIZATION_FUNCTION = 'releaseAuthorizationProblems';

const SHA1_HEX = /^[0-9a-f]{40}$/;

/** Git, read-only, on Git objects only (never the working tree, so a local edit cannot change a result). */
export function gitRepository(repo, { program = 'git' } = {}) {
  const run = (args, encoding = 'utf8') => execFileSync(program, ['-C', repo, ...args], { encoding, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
  const ok = (args) => {
    try {
      run(args);
      return true;
    } catch {
      return false;
    }
  };
  return {
    isCommit: (sha) => SHA1_HEX.test(sha) && ok(['cat-file', '-e', `${sha}^{commit}`]),
    isAncestor: (a, b) => ok(['merge-base', '--is-ancestor', a, b]),
    changedFiles: (a, b) => run(['diff', '--name-only', '--no-renames', '-z', a, b]).split('\0').filter(Boolean),
    blob(sha, path) {
      try {
        return run(['cat-file', 'blob', `${sha}:${path}`], 'buffer');
      } catch {
        return null;
      }
    },
    commitDate: (sha) => run(['log', '-1', '--format=%cs', sha]).trim(),
    tree(sha) {
      try {
        return run(['rev-parse', '--verify', `${sha}^{tree}`]).trim();
      } catch {
        return null;
      }
    },
    lastChange: (sha, path) => run(['log', '-1', '--format=%H', sha, '--', path]).trim(),
    signature(sha, signers) {
      const dir = mkdtempSync(join(tmpdir(), 'sqlorbit-ebsa-'));
      try {
        const file = join(dir, 'allowed_signers');
        writeFileSync(file, signers.endsWith('\n') ? signers : `${signers}\n`);
        const config = ['-c', 'gpg.format=ssh', '-c', `gpg.ssh.allowedSignersFile=${file}`];
        const [status, signer, fingerprint] = run([...config, 'log', '-1', '--format=%G?%x1f%GS%x1f%GF', sha]).trim().split('\x1f');
        const verified = status === 'G' && ok([...config, 'verify-commit', sha]);
        return { status, signer, fingerprint, verified };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  };
}

export const NPM_REGISTRY = 'https://registry.npmjs.org/';
/** Owner decision (RELEASING.md): every publication uses this dist-tag until the release line changes. */
export const RELEASE_TAG = 'alpha';
export const ALPHA_VERSION = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)-alpha\.(0|[1-9]\d*)$/;

export class ReleaseError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------------------------------------------------------------------------------------------------
// Manifests and the publish order

const DEPENDENCY_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'];

/** One entry per manifest: name, version, private flag and every dependency on another release package. */
export function describe(manifests) {
  const names = new Set(manifests.map((m) => m.name));
  if (names.size !== manifests.length) throw new ReleaseError('duplicate-package', 'two manifests have the same name');
  return manifests.map((m) => {
    const internal = {};
    for (const field of DEPENDENCY_FIELDS) {
      for (const [dep, range] of Object.entries(m[field] ?? {})) if (names.has(dep)) internal[dep] = range;
    }
    return { name: m.name, version: m.version, private: m.private === true, internal };
  });
}

export function loadWorkspace(repo) {
  const root = join(repo, 'packages');
  return readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(root, d.name, 'package.json')))
    .map((d) => JSON.parse(readFileSync(join(root, d.name, 'package.json'), 'utf8')));
}

/**
 * Topological order: a package comes after every release package it depends on. Among packages that are
 * ready at the same time, the alphabetically first goes first, so the order is deterministic.
 */
export function publishOrder(packages) {
  const pending = new Map(packages.map((p) => [p.name, new Set(Object.keys(p.internal))]));
  const order = [];
  while (pending.size) {
    const ready = [...pending].filter(([, deps]) => deps.size === 0).map(([n]) => n).sort();
    if (!ready.length) throw new ReleaseError('dependency-cycle', `dependency cycle among ${[...pending.keys()].sort().join(', ')}`);
    const next = ready[0];
    order.push(next);
    pending.delete(next);
    for (const deps of pending.values()) deps.delete(next);
  }
  return order;
}

/** Every package at `version`, and every dependency between them pinned to exactly that version. */
export function lockstepProblems(packages, version) {
  const problems = [];
  for (const p of packages) {
    if (p.version !== version) problems.push(`${p.name} is at ${p.version}, not ${version}`);
    for (const [dep, range] of Object.entries(p.internal)) {
      if (range !== version) problems.push(`${p.name} depends on ${dep}@${range}, not exactly ${version}`);
    }
  }
  return problems;
}

/** The release line is alpha only: `X.Y.Z-alpha.N` published under `alpha`, never under `latest`. */
export function releaseProblems({ version, tag }) {
  const problems = [];
  if (!ALPHA_VERSION.test(version ?? '')) problems.push(`version ${version} is not X.Y.Z-alpha.N`);
  if (tag !== RELEASE_TAG) problems.push(`dist-tag ${tag} is not "${RELEASE_TAG}"`);
  return problems;
}

// ---------------------------------------------------------------------------------------------------
// Release gates (RELEASE_CRITERIA.md, section 8)

const GATE_MET = /^(\*\*(Resolved|Closed)\*\*|(Criteria met|Done)\b)/;

/**
 * Reads the gate table. G13 (CI on the release commit) is checked against the CI run itself, so it is
 * reported as `ci`; every other gate must be resolved, closed or done. A table that lacks G1 to G13 is a
 * failure, not a pass, and so is a gate listed more than once: a second row must not override the first.
 */
export function gateStatus(markdown) {
  const rows = new Map();
  const count = new Map();
  for (const line of markdown.split(/\r?\n/)) {
    const cells = line.split(/(?<!\\)\|/).map((c) => c.trim());
    if (cells.length >= 6 && /^G\d+$/.test(cells[1])) {
      rows.set(cells[1], cells[4]);
      count.set(cells[1], (count.get(cells[1]) ?? 0) + 1);
    }
  }
  const gates = [];
  for (let n = 1; n <= 13; n++) {
    const gate = `G${n}`;
    const status = rows.get(gate);
    if (status === undefined) gates.push({ gate, state: 'missing' });
    else if (count.get(gate) > 1) gates.push({ gate, state: 'open', status: `listed ${count.get(gate)} times; exactly one row is allowed` });
    else if (gate === 'G13') gates.push({ gate, state: 'ci' });
    else gates.push({ gate, state: GATE_MET.test(status) ? 'met' : 'open', status: status.slice(0, 60) });
  }
  return gates;
}

/** G13: a successful run of the CI workflow for exactly this commit (needs `actions: read`). */
export async function ciSucceeded({ repository, sha, token, fetch = globalThis.fetch, workflow = 'ci.yml', api = 'https://api.github.com' }) {
  const url = `${api}/repos/${repository}/actions/workflows/${workflow}/runs?head_sha=${sha}&status=success&per_page=20`;
  const res = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
  if (!res.ok) throw new ReleaseError('ci-status', `GitHub API answered ${res.status} for the CI runs of ${sha}`);
  const body = await res.json();
  return (body.workflow_runs ?? []).some((r) => r.head_sha === sha && r.conclusion === 'success');
}

// ---------------------------------------------------------------------------------------------------
// Tarballs

export const integrityOf = (bytes) => `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
export const sha256Of = (bytes) => createHash('sha256').update(bytes).digest('hex');

/** The regular files of a .tgz, by path (ustar, with pax and GNU long names). */
export function readTarball(bytes) {
  const tar = gunzipSync(bytes);
  const files = new Map();
  let offset = 0;
  let longName = null;
  const text = (start, length) => tar.subarray(start, start + length).toString('utf8').replace(/\0.*$/s, '');
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const size = parseInt(text(offset + 124, 12).trim() || '0', 8);
    const type = String.fromCharCode(header[156] || 48);
    const prefix = text(offset + 345, 155);
    const name = longName ?? (prefix ? `${prefix}/${text(offset, 100)}` : text(offset, 100));
    const data = tar.subarray(offset + 512, offset + 512 + size);
    longName = null;
    if (type === 'x') {
      const path = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
      longName = path ? path[1] : null;
    } else if (type === 'L') {
      longName = data.toString('utf8').replace(/\0.*$/s, '');
    } else if (type === '0' || type === '\0') {
      files.set(name, Buffer.from(data));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

export function tarballManifest(bytes) {
  const files = readTarball(bytes);
  const entry = [...files.keys()].find((f) => /^[^/]+\/package\.json$/.test(f));
  if (!entry) throw new ReleaseError('bad-tarball', 'the tarball has no package.json');
  return JSON.parse(files.get(entry).toString('utf8'));
}

/** Identifies a tarball's content independently of its compression and timestamps. */
export function contentDigest(bytes) {
  const lines = [...readTarball(bytes)].map(([path, data]) => `${path.replace(/^[^/]+\//, '')}\t${sha256Of(data)}`).sort();
  return sha256Of(lines.join('\n'));
}

// ---------------------------------------------------------------------------------------------------
// Registry access

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Network failures, timeouts, 408, 429 and 5xx may succeed on a retry; anything else is final. */
export class RegistryError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
    this.transient = status === 0 || status === 408 || status === 429 || status >= 500;
  }
}

export function httpRegistry(registry, { fetch = globalThis.fetch, timeoutMs = 30_000 } = {}) {
  const base = registry.endsWith('/') ? registry : `${registry}/`;
  const get = async (url, accept) => {
    let res;
    try {
      res = await fetch(url, { headers: { accept }, signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      throw new RegistryError(0, `GET ${url}: ${e.message}`);
    }
    return res;
  };
  return {
    base,
    /** The full packument, or null if the package does not exist. */
    async packument(name) {
      const url = `${base}${name.replace('/', '%2f')}`;
      const res = await get(url, 'application/json');
      if (res.status === 404) return null;
      if (!res.ok) throw new RegistryError(res.status, `GET ${url}: ${res.status}`);
      try {
        return await res.json();
      } catch (e) {
        throw new RegistryError(0, `GET ${url}: unreadable response (${e.message})`);
      }
    },
    async tarball(url) {
      if (!url.startsWith(base)) throw new ReleaseError('foreign-tarball', `tarball ${url} is not on ${base}`);
      const res = await get(url, 'application/octet-stream');
      if (!res.ok) throw new RegistryError(res.status, `GET ${url}: ${res.status}`);
      return Buffer.from(await res.arrayBuffer());
    },
  };
}

async function withRetry(fn, { attempts, delayMs, wait }) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (!(e instanceof RegistryError) || !e.transient || i >= attempts) throw e;
      await wait(delayMs * 2 ** (i - 1));
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// The release itself

/**
 * Publishes `items` ({ name, tarball, bytes }) in the given order. For each package:
 * - **already on the registry** with the same content: skipped, so an interrupted release can be
 *   rerun; with different content: the release stops (versions are immutable);
 * - **not there:** published, then read back until the version and its dist-tag are visible;
 * - **a failed publish** is retried only if it failed transiently and the registry does not have the
 *   version; a publish whose response was lost is recognized by reading the registry;
 * - **after a failure** no later package is attempted, so no package is published before its
 *   dependencies.
 *
 * `latest` is never set by this code. On a package's first publication npm may point it at the new
 * version (reported as a warning); otherwise a changed `latest`, or any other tag change, stops the
 * release. Dist-tags are only checked, never changed: fixing one is a manual, reviewed step.
 */
export async function runRelease({
  items,
  version,
  tag,
  registry,
  publisher = null,
  dryRun = publisher === null,
  wait = sleep,
  readAttempts = 4,
  publishAttempts = 2,
  visibilityPolls = 10,
  delayMs = 2_000,
  log = () => {},
}) {
  const problems = releaseProblems({ version, tag });
  if (problems.length) throw new ReleaseError('invalid-release', problems.join('; '));
  const read = (name) => withRetry(() => registry.packument(name), { attempts: readAttempts, delayMs, wait });
  const results = [];
  let stoppedAt = null;

  const sameContent = async (name, published, bytes) => {
    if (published.dist?.integrity === integrityOf(bytes)) return 'identical tarball';
    if (!published.dist?.tarball) throw new ReleaseError('immutable-conflict', `${name}@${version} exists with a different tarball`);
    const remote = await withRetry(() => registry.tarball(published.dist.tarball), { attempts: readAttempts, delayMs, wait });
    if (contentDigest(remote) === contentDigest(bytes)) return 'same content';
    throw new ReleaseError('immutable-conflict', `${name}@${version} is already published with different content; release the next version instead`);
  };

  const checkTags = (name, before, after) => {
    const warnings = [];
    if (after[tag] !== version) throw new ReleaseError('tag-mismatch', `${name}: dist-tag ${tag} is ${after[tag] ?? 'unset'}, not ${version}`);
    for (const t of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (t === tag || before[t] === after[t]) continue;
      if (t === 'latest' && before.latest === undefined && after.latest === version) {
        warnings.push(`${name}: npm pointed latest at ${version} on the package's first publication`);
        continue;
      }
      throw new ReleaseError(t === 'latest' ? 'unexpected-latest' : 'unexpected-tag-change', `${name}: dist-tag ${t} changed from ${before[t] ?? 'unset'} to ${after[t] ?? 'unset'}`);
    }
    return warnings;
  };

  const releaseOne = async ({ name, tarball, bytes }) => {
    const manifest = tarballManifest(bytes);
    if (manifest.name !== name || manifest.version !== version) throw new ReleaseError('bad-tarball', `${tarball} contains ${manifest.name}@${manifest.version}, expected ${name}@${version}`);
    if (manifest.private === true) throw new ReleaseError('private-package', `${name} is marked private`);

    const before = await read(name);
    const existing = before?.versions?.[version];
    if (existing) {
      const how = await sameContent(name, existing, bytes);
      const tags = before['dist-tags'] ?? {};
      if (tags[tag] !== version) throw new ReleaseError('tag-mismatch', `${name}@${version} is published but dist-tag ${tag} is ${tags[tag] ?? 'unset'}`);
      return { name, status: 'already-published', detail: how };
    }
    if (dryRun) return { name, status: 'would-publish' };

    const tagsBefore = before?.['dist-tags'] ?? {};
    for (let attempt = 1; ; attempt++) {
      let failure = null;
      try {
        await publisher.publish(tarball, tag);
      } catch (e) {
        failure = e;
      }
      // Whatever npm answered, the registry decides what happened.
      let after = null;
      for (let poll = 0; poll < visibilityPolls; poll++) {
        after = await read(name);
        if (after?.versions?.[version] && (after['dist-tags'] ?? {})[tag] === version) break;
        await wait(delayMs);
      }
      if (after?.versions?.[version]) {
        const how = await sameContent(name, after.versions[version], bytes);
        const warnings = checkTags(name, tagsBefore, after['dist-tags'] ?? {});
        return { name, status: 'published', attempts: attempt, detail: failure ? `npm reported "${failure.message}", but the registry has it (${how})` : how, warnings };
      }
      if (!failure) throw new ReleaseError('not-visible', `${name}@${version} was published but is not visible after ${visibilityPolls} reads`);
      if (!failure.transient || attempt >= publishAttempts) throw new ReleaseError('publish-failed', `${name}: ${failure.message}`);
      log(`${name}: transient publish failure (${failure.message}); retrying`);
      await wait(delayMs * attempt);
    }
  };

  for (const item of items) {
    if (stoppedAt) {
      results.push({ name: item.name, status: 'not-attempted' });
      continue;
    }
    try {
      const result = await releaseOne(item);
      results.push(result);
      log(`${item.name}: ${result.status}${result.detail ? ` (${result.detail})` : ''}`);
    } catch (e) {
      results.push({ name: item.name, status: e.code ?? 'error', detail: e.message });
      log(`${item.name}: ${e.code ?? 'error'}: ${e.message}`);
      stoppedAt = item.name;
    }
  }
  const done = results.filter((r) => r.status === 'published' || r.status === 'already-published').length;
  return {
    version,
    tag,
    registry: registry.base,
    dryRun,
    complete: !stoppedAt && done === items.length,
    stoppedAt,
    results,
    warnings: results.flatMap((r) => r.warnings ?? []),
  };
}
