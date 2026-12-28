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
// Release-authorization names shared by the public and the private side (RELEASE_POLICY.md, an internal document). The
// authorization check itself (authorization.private.mjs) is private-only; the public side needs only these names: where the
// private release commit keeps the policy and the owner's approval, which variable carries the owner's allowed signers (its
// name is kept from 0.1.0-alpha.1, because the repository setting has it), and the checks a release binding states as passed.

export const POLICY_PATH = 'RELEASE_POLICY.md';
export const EVIDENCE_ROOT = 'docs/release/';
export const APPROVAL_PATH = `${EVIDENCE_ROOT}approval.json`;
export const SIGNERS_ENV = 'SQLORBIT_EBSA_OWNER_SIGNERS';
export const GATES = Object.freeze(['owner-signature', 'policy', 'change-class', 'security-properties', 'findings', 'statements']);
/** The function whose result on the private release commit a release binding carries. */
export const AUTHORIZATION_FUNCTION = 'releaseAuthorizationProblems';

const SHA1_HEX = /^[0-9a-f]{40}$/;

/** The commits whose files are read in one step: at most this many bytes, so a large repository is not loaded whole. */
const BATCH_LIMIT = 8 * 1024 * 1024;
/** A path Git resolves to exactly the tree entry of that name ("./x", "a//b" and the like are left to Git). */
const PLAIN_PATH = /^(?!.*(?:^|\/)\.{0,2}(?:\/|$))[^\\\0]+$/;
const gitBlobId = (content) => createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');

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
  /**
   * An answer about commits named by their full ids, kept for the life of this object: such an answer cannot change (a
   * signature is judged for one text of allowed signers). An error, a plain "no" and an answer about any other name (a branch,
   * HEAD, an abbreviated id) are asked again every time.
   */
  const answers = new Map();
  const settled = (names, key, ask) => {
    if (!names.every((name) => SHA1_HEX.test(name))) return ask();
    const id = JSON.stringify([...names, ...key]);
    if (answers.has(id)) return answers.get(id);
    const answer = ask();
    if (answer) answers.set(id, answer);
    return answer;
  };
  const readBlob = (sha, path) => {
    try {
      return run(['cat-file', 'blob', `${sha}:${path}`], 'buffer');
    } catch {
      return null;
    }
  };
  /**
   * The files of a commit named by its full id, read with two Git processes instead of one per file: a process start
   * costs about 20 to 30 ms on Windows, and an authorization check reads some sixty files. Such a commit cannot change, so
   * the answers are those of `readBlob`. Every content is checked against its Git object id. Null (the files are then
   * read one by one) when the commit is too large, or when anything about the listing or a content is not as expected.
   */
  const commits = new Map();
  const readCommit = (sha) => {
    try {
      const entries = run(['ls-tree', '-r', '-l', '-z', sha]).split('\0').filter(Boolean).map((line) => /^\d{6} (\w+) ([0-9a-f]{40}) +(\d+|-)\t([\s\S]+)$/.exec(line));
      if (entries.some((e) => e === null)) return null;
      const blobs = entries.filter((e) => e[1] === 'blob');
      if (blobs.reduce((sum, e) => sum + Number(e[3]), 0) > BATCH_LIMIT) return null;
      const ids = [...new Set(blobs.map((e) => e[2]))];
      const out = ids.length === 0 ? Buffer.alloc(0) : execFileSync(program, ['-C', repo, 'cat-file', '--batch'], { input: `${ids.join('\n')}\n`, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
      const contents = new Map();
      let at = 0;
      for (const id of ids) {
        const end = out.indexOf(10, at);
        const header = /^([0-9a-f]{40}) blob (\d+)$/.exec(out.toString('latin1', at, end));
        if (end < 0 || header?.[1] !== id) return null;
        const content = Buffer.from(out.subarray(end + 1, end + 1 + Number(header[2])));
        if (gitBlobId(content) !== id) return null;
        contents.set(id, content);
        at = end + 1 + content.length + 1;
      }
      return at === out.length ? new Map(blobs.map((e) => [e[4], contents.get(e[2])])) : null;
    } catch {
      return null;
    }
  };
  return {
    isCommit: (sha) => SHA1_HEX.test(sha) && settled([sha], ['commit'], () => ok(['cat-file', '-e', `${sha}^{commit}`])),
    isAncestor: (a, b) => settled([a, b], ['ancestor'], () => ok(['merge-base', '--is-ancestor', a, b])),
    changedFiles: (a, b) => [...settled([a, b], ['changed'], () => run(['diff', '--name-only', '--no-renames', '-z', a, b]).split('\0').filter(Boolean))],
    blob(sha, path) {
      if (!SHA1_HEX.test(sha) || !PLAIN_PATH.test(path)) return readBlob(sha, path);
      if (!commits.has(sha)) commits.set(sha, readCommit(sha));
      const files = commits.get(sha);
      if (files === null) return readBlob(sha, path);
      const content = files.get(path);
      return content === undefined ? null : Buffer.from(content);
    },
    commitDate: (sha) => settled([sha], ['date'], () => run(['log', '-1', '--format=%cs', sha]).trim()),
    tree(sha) {
      try {
        return run(['rev-parse', '--verify', `${sha}^{tree}`]).trim();
      } catch {
        return null;
      }
    },
    lastChange: (sha, path) => settled([sha], ['last-change', path], () => run(['log', '-1', '--format=%H', sha, '--', path]).trim()),
    signature: (sha, signers) => ({ ...settled([sha], ['signature', signers], () => readSignature(sha, signers)) }),
  };
  function readSignature(sha, signers) {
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
  }
}

export const NPM_REGISTRY = 'https://registry.npmjs.org/';
/** The versions a release may have: X.Y.Z-alpha.N, X.Y.Z-beta.N and X.Y.Z. */
export const RELEASE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(alpha|beta)\.(?:0|[1-9]\d*))?$/;
/** The one npm dist-tag of a version: alpha, beta, or latest for a stable version. Null for any other text. */
export function releaseTag(version) {
  const m = RELEASE_VERSION.exec(version ?? '');
  return m ? m[1] ?? 'latest' : null;
}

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

/** The version decides the dist-tag: a pre-release is never published under `latest`, nor a stable version under another tag. */
export function releaseProblems({ version, tag }) {
  const expected = releaseTag(version);
  if (expected === null) return [`version ${version} is not X.Y.Z-alpha.N, X.Y.Z-beta.N or X.Y.Z`];
  return tag === expected ? [] : [`dist-tag ${tag} is not "${expected}", the tag of ${version}`];
}

// ---------------------------------------------------------------------------------------------------
// CI

const LINUX_STEPS = Object.freeze([
  'Typecheck and build', 'Pinned privacy scanners (by digest)', 'Unit, security and CI-coverage tests', 'Integration tests (PostgreSQL + MariaDB + SQLite; all nine database integrations)',
  'Chromium end-to-end tests', 'Clean installation test (NestJS app)', 'Dependency security gate',
]);
const STANDALONE_STEPS = Object.freeze([
  ...['pg', 'Knex', 'Sequelize', 'MikroORM', 'Prisma', 'Drizzle', 'Kysely'].map((x) => `Plain Node.js + ${x}`), 'Packed packages, README examples (PostgreSQL + MariaDB)',
]);
const MYSQL_STEPS = Object.freeze(['Integration tests (PostgreSQL + MySQL + SQLite; coverage profile integration-mysql)']);
const compat = (node, suites, ...more) => Object.freeze(['Build', `Node.js ${node} for the tests`, ...more, `Library versions (${suites})`]);
/**
 * Every job of .github/workflows/ci.yml on a release candidate, with the steps that must have succeeded in it. A run can
 * end in success although a job or a step in it was skipped, so the run's own conclusion is not enough.
 * tests/ci/release-workflow.test.mjs compares this list with the workflow: neither can change alone.
 */
export const CI_JOBS = Object.freeze({
  'Linux · Node 22': LINUX_STEPS,
  'Linux · Node 24': LINUX_STEPS,
  'Standalone installs · Node 22': STANDALONE_STEPS,
  'Standalone installs · Node 24': STANDALONE_STEPS,
  'Compat · TypeORM, pg, mysql2, Knex, Sequelize · Node 22.0.0': compat('22.0.0', 'pg mysql2 knex sequelize', 'TypeORM 0.3.31'),
  'Compat · MikroORM 6 and 7 · Node 22.17.0': compat('22.17.0', 'mikro-orm'),
  'Compat · Prisma 6 and 7 · Node 22.12.0': compat('22.12.0', 'prisma'),
  'Compat · Drizzle, Kysely and NestJS · Node 24.0.0': compat('24.0.0', 'drizzle kysely nestjs'),
  'Encoding · MariaDB and MySQL': Object.freeze(['Run npm run test:encoding']),
  'Integration · MySQL 8.0': MYSQL_STEPS,
  'Integration · MySQL 8.4': MYSQL_STEPS,
  'Windows · Node 22': Object.freeze(['Typecheck and build', 'Unit, security and CI-coverage tests']),
});
/** The steps the workflow skips on purpose, each with the jobs that must run it. */
export const CI_CONDITIONAL_STEPS = Object.freeze({ 'TypeORM 0.3.31': Object.freeze(['Compat · TypeORM, pg, mysql2, Knex, Sequelize · Node 22.0.0']) });

/**
 * Why CI does not cover exactly this commit (needs `actions: read`); an empty list is the only pass. The run is the
 * latest one of the CI workflow that the push of this commit to `branch` started. An earlier success does not outweigh a
 * later failure, and a pull request, a manual start or another branch does not count.
 */
export async function ciProblems({ repository, sha, branch, token, fetch = globalThis.fetch, workflow = 'ci.yml', api = 'https://api.github.com' }) {
  const get = async (path, what) => {
    const res = await fetch(`${api}/repos/${repository}/actions/${path}`, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' } });
    if (!res.ok) throw new ReleaseError('ci-status', `GitHub API answered ${res.status} for the ${what} of ${sha}`);
    return res.json();
  };
  const list = (body, key, what) => {
    if (!Array.isArray(body?.[key]) || !(body.total_count <= body[key].length)) throw new ReleaseError('ci-status', `GitHub API gave no complete list of the ${what} of ${sha}`);
    return body[key];
  };
  const runs = list(await get(`workflows/${workflow}/runs?head_sha=${sha}&event=push&branch=${encodeURIComponent(branch)}&per_page=100`, 'CI runs'), 'workflow_runs', 'CI runs')
    .filter((r) => r?.head_sha === sha && r.event === 'push' && r.head_branch === branch && String(r.path).split('@')[0] === `.github/workflows/${workflow}` && r.repository?.full_name === repository && r.head_repository?.full_name === repository);
  if (!runs.length) return [`no CI run of ${workflow} for the push of ${sha} to ${branch}`];
  const run = runs.reduce((a, b) => (b.run_number > a.run_number ? b : a));
  if (run.status !== 'completed' || run.conclusion !== 'success') return [`the latest CI run ${run.id} for ${sha} is ${run.status}, ${run.conclusion ?? 'without a conclusion'}`];
  // `latest`: the last execution of each job, so a job that was run again counts once.
  const all = list(await get(`runs/${run.id}/jobs?filter=latest&per_page=100`, 'CI jobs'), 'jobs', 'CI jobs');
  const problems = [];
  for (const [name, required] of Object.entries(CI_JOBS)) {
    const found = all.filter((j) => j?.name === name);
    const at = `CI run ${run.id}, job "${name}"`;
    if (found.length !== 1) { problems.push(`${at}: ${found.length ? 'found more than once' : 'missing'}`); continue; }
    const [job] = found;
    if (job.run_id !== run.id || job.head_sha !== sha) { problems.push(`${at}: belongs to another run or commit`); continue; }
    if (job.status !== 'completed' || job.conclusion !== 'success') { problems.push(`${at}: ${job.conclusion ?? job.status}`); continue; }
    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (const s of required) if (!steps.some((x) => x?.name === s)) problems.push(`${at}: step "${s}" missing`);
    for (const s of steps) {
      // What an action does after the job ("Post ...") is not a check, and may have nothing to do.
      const mayBeSkipped = !required.includes(s?.name) && (Object.hasOwn(CI_CONDITIONAL_STEPS, s?.name) || /^Post /.test(s?.name));
      if (s?.conclusion !== 'success' && !(s?.conclusion === 'skipped' && mayBeSkipped)) problems.push(`${at}: step "${s?.name}" ${s?.conclusion ?? 'without a conclusion'}`);
    }
  }
  return problems;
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
 * `latest` is set only by a stable version. On a pre-release package's first publication npm may point it at the new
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
