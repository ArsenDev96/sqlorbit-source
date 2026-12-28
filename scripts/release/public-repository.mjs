#!/usr/bin/env node
/**
 * The public source repository that the published packages and documents name (decision D-2). One committed file,
 * scripts/release/public-repository.json, names it; every package manifest and README follows it, and release mode
 * refuses it until the owner has verified it.
 *
 *   node scripts/release/public-repository.mjs check   [--release] [--repo DIR]
 *   node scripts/release/public-repository.mjs rewrite --from URL [--repo DIR]
 *   node scripts/release/public-repository.mjs history --version V --public DIR --tip SHA --date YYYY-MM-DD [--repo DIR]
 *
 * - The file (schema sqlorbit-public-repository/1) has exactly the fields schema, status, url, verifiedOn and note.
 *   `url` is https://github.com/OWNER/NAME, without ".git" or a trailing slash, and no placeholder. `status` is
 *   CANDIDATE (verifiedOn null): the destination is proposed and may be in source files, but nothing may be released
 *   with it. VERIFIED (verifiedOn a date) is the owner's statement that the repository exists, is public, has issues
 *   and private vulnerability reporting enabled; it is signed with the release binding, not checked here.
 * - Schema sqlorbit-public-repository/2 adds `history`, the public history a release is made on:
 *   { release, status, parent, ancestors, verifiedOn }. PENDING names no commit and nothing may be released with it.
 *   VERIFIED names the one parent of that release's snapshot commit and every ancestor, from that parent to the root.
 *   snapshot.mjs verify compares it with the commit objects (B15).
 * - `history` writes that record from a fresh full clone of the public repository (DIR), whose origin/main and --tip (the
 *   tip read from the remote itself, `git ls-remote`) must be the same commit. It contacts nothing: the reading is the
 *   owner's, made before, and the record says so by its date.
 * - `check` compares repository, homepage and bugs of every packages/<name>/package.json with the destination, and
 *   counts the references that depend on the repository existing. With --release it also refuses a CANDIDATE.
 * - `rewrite` replaces the repository URL FROM (the previous destination, or the development repository) with the
 *   destination in the files that name it for publication. It is a source edit to be committed, never a snapshot-time
 *   transformation: published files stay byte-identical to the release commit. It prints counts only, never FROM.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReleaseError, releaseTag } from './lib.mjs';

export const DESTINATION_PATH = 'scripts/release/public-repository.json';
export const DESTINATION_SCHEMA = 'sqlorbit-public-repository/1';
export const DESTINATION_STATUSES = Object.freeze(['CANDIDATE', 'VERIFIED']);
/** The schema with `history`. A record without it names no parent. */
export const DESTINATION_HISTORY_SCHEMA = 'sqlorbit-public-repository/2';
const KEYS = ['schema', 'status', 'url', 'verifiedOn', 'note'];
const HISTORY_KEYS = ['release', 'status', 'parent', 'ancestors', 'verifiedOn'];
export const HISTORY_STATUSES = Object.freeze(['PENDING', 'VERIFIED']);
const SHA1 = /^[0-9a-f]{40}$/;
const GITHUB_URL = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)\/([A-Za-z0-9._-]{1,100})$/;
/** Words a proposed but unchosen destination tends to carry. A real repository named like this is refused too. */
const PLACEHOLDER = /pending|todo|tbd|placeholder|example|changeme|your-|xxx|owner\/repo|\.invalid/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Files that name the repository for publication: the root README and PACKAGING.md, and each package's manifest and README. */
export function publicationFiles(repo) {
  const out = ['PACKAGING.md', 'README.md'];
  const root = join(repo, 'packages');
  for (const d of readdirSync(root, { withFileTypes: true }).filter((x) => x.isDirectory()).map((x) => x.name).sort()) {
    for (const f of ['README.md', 'package.json']) if (existsSync(join(root, d, f))) out.push(`packages/${d}/${f}`);
  }
  return out;
}

const isDay = (v) => typeof v === 'string' && DATE.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`)) && new Date(`${v}T00:00:00Z`).toISOString().slice(0, 10) === v;

/** Every problem of the record's `history` (schema 2). */
function historyRecordProblems(h) {
  if (h === null || typeof h !== 'object' || Array.isArray(h)) return ['history must be an object'];
  const p = [];
  if (Object.keys(h).join() !== HISTORY_KEYS.join()) p.push(`history must have exactly the fields ${HISTORY_KEYS.join(', ')}, in that order`);
  if (releaseTag(h.release) === null) p.push('history.release must be the version it is made for');
  if (!HISTORY_STATUSES.includes(h.status)) p.push(`history.status must be one of ${HISTORY_STATUSES.join(', ')}`);
  const list = Array.isArray(h.ancestors) ? h.ancestors : null;
  if (list === null) p.push('history.ancestors must be a list');
  if (h.status === 'PENDING' && (h.parent !== null || list?.length !== 0 || h.verifiedOn !== null)) p.push('a PENDING history names no commit and no date (parent null, ancestors [], verifiedOn null)');
  if (h.status === 'VERIFIED') {
    if (typeof h.parent !== 'string' || !SHA1.test(h.parent)) p.push('history.parent must be a full 40-character lowercase SHA');
    if (!list?.length || list.some((c) => typeof c !== 'string' || !SHA1.test(c)) || new Set(list).size !== list.length) p.push('history.ancestors must list full, distinct 40-character lowercase SHAs');
    else if (list[0] !== h.parent) p.push('history.ancestors must start with history.parent');
    if (!isDay(h.verifiedOn)) p.push('a VERIFIED history needs verifiedOn, the date of the reading of the public repository (YYYY-MM-DD)');
  }
  return p;
}

/**
 * The parents a commit object itself names. Read from the raw object, so that a replacement ref or a graft in the
 * checkout cannot answer for it. A commit the checkout does not hold (a shallow clone) throws.
 */
export function rawParents(repo, commit) {
  const text = execFileSync('git', ['-C', repo, '--no-replace-objects', 'cat-file', 'commit', commit], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1 << 26 });
  return text.slice(0, text.indexOf('\n\n')).split('\n').filter((l) => l.startsWith('parent ')).map((l) => l.slice(7));
}

/** The linear ancestry of `tip` (included) down to its root, or a ReleaseError when it is not linear or incomplete. */
export function linearHistory(repo, tip) {
  const list = [];
  for (let c = tip; c !== undefined; ) {
    if (list.length > 10_000) throw new ReleaseError('history', 'more than 10000 commits');
    list.push(c);
    let parents;
    try {
      parents = rawParents(repo, c);
    } catch {
      throw new ReleaseError('history', `${c} is not in ${repo}: a full clone is needed, not a shallow one`);
    }
    if (parents.length > 1) throw new ReleaseError('history', `${c} has ${parents.length} parents: the public history must be linear`);
    c = parents[0];
  }
  return list;
}

/** Why the record names no verified public history for `version`; empty when it does. */
export function verifiedHistoryProblems(destination, version) {
  const h = destination.history;
  if (!h) return [`${DESTINATION_PATH} records no public history for ${version}`];
  if (h.release !== version) return [`the public history in ${DESTINATION_PATH} is recorded for ${h.release}, not ${version}`];
  if (h.status !== 'VERIFIED') return [`the public history in ${DESTINATION_PATH} is ${h.status}: the tip of the public repository has not been read and recorded for ${version}`];
  return [];
}

/** The destination file, validated. Throws a ReleaseError naming every problem; never returns a partial destination. */
export function parseDestination(bytes) {
  let d;
  try {
    d = JSON.parse(Buffer.from(bytes).toString('utf8'));
  } catch {
    throw new ReleaseError('destination', `${DESTINATION_PATH} is not valid JSON`);
  }
  if (d === null || typeof d !== 'object' || Array.isArray(d)) throw new ReleaseError('destination', `${DESTINATION_PATH} must be a JSON object`);
  const p = [];
  const withHistory = d.schema === DESTINATION_HISTORY_SCHEMA;
  const fields = withHistory ? [...KEYS, 'history'] : KEYS;
  if (Object.keys(d).join() !== fields.join()) p.push(`it must have exactly the fields ${fields.join(', ')}, in that order`);
  if (d.schema !== DESTINATION_SCHEMA && !withHistory) p.push(`schema must be "${DESTINATION_SCHEMA}", or "${DESTINATION_HISTORY_SCHEMA}" with a history`);
  if (withHistory) p.push(...historyRecordProblems(d.history));
  const m = typeof d.url === 'string' ? GITHUB_URL.exec(d.url) : null;
  if (!m) p.push('url must be https://github.com/OWNER/NAME, without ".git", a trailing slash or anything after the name');
  else {
    if (/\.git$/i.test(m[2]) || /^\.+$/.test(m[2])) p.push('url must name the repository without ".git"');
    if (PLACEHOLDER.test(d.url)) p.push('url is a placeholder, not a destination');
  }
  if (!DESTINATION_STATUSES.includes(d.status)) p.push(`status must be one of ${DESTINATION_STATUSES.join(', ')}`);
  if (d.status === 'CANDIDATE' && d.verifiedOn !== null) p.push('a CANDIDATE has verifiedOn null');
  if (d.status === 'VERIFIED') {
    if (!isDay(d.verifiedOn)) p.push('a VERIFIED destination needs verifiedOn, the date of the verification (YYYY-MM-DD)');
  }
  if (typeof d.note !== 'string') p.push('note must be a string');
  if (p.length) throw new ReleaseError('destination', `${DESTINATION_PATH}: ${p.join('; ')}`);
  return Object.freeze({ ...d, owner: m[1], name: m[2], slug: `${m[1]}/${m[2]}` });
}

/**
 * Release mode: every reason the destination cannot be released with. `privateRepositories` are OWNER/NAME of the
 * development repository's remotes; a destination equal to one of them is the private repository.
 */
export function releaseDestinationProblems(destination, { privateRepositories = [] } = {}) {
  const p = [];
  if (privateRepositories.some((r) => r.toLowerCase() === destination.slug.toLowerCase())) p.push(`the public destination in ${DESTINATION_PATH} is the private development repository`);
  if (destination.status !== 'VERIFIED') {
    p.push(`the public destination in ${DESTINATION_PATH} is a ${destination.status}: the owner has not verified that it exists and is public, with issues and private vulnerability reporting enabled (D-2, D-9); nothing may be released that names it`);
  }
  return p;
}

/** repository, homepage and bugs of a package manifest at packages/<name>/package.json, for this destination. */
export function expectedMetadata(destination, manifestPath) {
  return {
    repository: { type: 'git', url: `git+${destination.url}.git`, directory: dirname(manifestPath).split('\\').join('/') },
    homepage: `${destination.url}#readme`,
    bugs: { url: `${destination.url}/issues` },
  };
}

/** Each manifest ({ path, manifest }) whose repository, homepage or bugs is not exactly the destination's. */
export function metadataProblems(destination, manifests) {
  const p = [];
  if (!manifests.length) p.push('no package manifest');
  for (const { path, manifest } of manifests) {
    const want = expectedMetadata(destination, path);
    for (const k of Object.keys(want)) if (JSON.stringify(manifest[k]) !== JSON.stringify(want[k])) p.push(`${path}: ${k} is not the destination's (${JSON.stringify(want[k])})`);
  }
  return p;
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** The references to the destination in `text`, by kind; each depends on the repository existing. */
export function destinationReferences(destination, text) {
  const re = new RegExp(`(git\\+)?${esc(destination.url)}(\\.git|/blob/[^\\s)"'\`>]+|/tree/[^\\s)"'\`>]+|/issues|/security[^\\s)"'\`>]*|#[A-Za-z0-9_-]+)?`, 'g');
  const kinds = {};
  for (const m of text.matchAll(re)) {
    const s = m[2] ?? '';
    const kind = m[1] ? 'git-url' : s === '.git' ? 'clone-url' : s.startsWith('/blob/') ? 'file-link' : s.startsWith('/tree/') ? 'directory-link' : s === '/issues' ? 'issues' : s.startsWith('/security') ? 'security' : s === '#readme' ? 'homepage' : s.startsWith('#') ? 'readme-anchor' : 'repository';
    kinds[kind] = (kinds[kind] ?? 0) + 1;
  }
  return kinds;
}

/**
 * Replaces the repository URL `from` with the destination in `text`. The clone line's directory follows the name, and
 * the root README's note that the repository is private for now goes. Returns { text, count }.
 */
export function rewriteText(text, from, destination) {
  const old = from.replace(/^git\+/, '').replace(/\.git$/, '').replace(/\/$/, '');
  if (!GITHUB_URL.test(old)) throw new ReleaseError('rewrite', '--from must be a GitHub repository URL');
  if (old.toLowerCase() === destination.url.toLowerCase()) throw new ReleaseError('rewrite', '--from is already the destination');
  const oldName = old.split('/').at(-1);
  const re = new RegExp(`${esc(old)}(?![A-Za-z0-9_-])`, 'gi');
  const count = (text.match(re) ?? []).length;
  let out = text.replace(re, destination.url);
  out = out.replace(new RegExp(`(git clone ${esc(destination.url)}(?:\\.git)? && cd )${esc(oldName)}(?![A-Za-z0-9_.-])( *# private repository for now)?`, 'g'), `$1${destination.name}`);
  return { text: out, count };
}

// ---------------------------------------------------------------------------------------------------
// Command line

function main(argv) {
  const [command, ...rest] = argv;
  const o = {};
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--release') o.release = true;
    else if (['--from', '--repo', '--version', '--public', '--tip', '--date'].includes(a)) o[a.slice(2)] = rest[++i];
    else throw new ReleaseError('usage', `unknown argument ${a}`);
  }
  const repo = resolve(o.repo ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..'));
  const file = join(repo, ...DESTINATION_PATH.split('/'));
  if (!existsSync(file)) throw new ReleaseError('destination', `${DESTINATION_PATH} is missing: there is no default destination`);
  const destination = parseDestination(readFileSync(file));
  const files = publicationFiles(repo);
  if (command === 'rewrite') {
    if (!o.from) throw new ReleaseError('usage', 'rewrite needs --from URL (the repository URL to replace); there is no default');
    let n = 0;
    let touched = 0;
    for (const f of files) {
      const path = join(repo, ...f.split('/'));
      const { text, count } = rewriteText(readFileSync(path, 'utf8'), o.from, destination);
      if (!count) continue;
      writeFileSync(path, text);
      n += count;
      touched++;
    }
    console.log(`rewritten: ${n} reference(s) in ${touched} file(s) to the ${destination.status} destination`);
    return 0;
  }
  if (command === 'history') {
    for (const k of ['version', 'public', 'tip', 'date']) if (!o[k]) throw new ReleaseError('usage', `history needs --${k}`);
    const dir = resolve(o.public);
    const at = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const remote = at('config', '--get', 'remote.origin.url').replace(/\.git$/, '').toLowerCase();
    if (remote !== destination.url.toLowerCase()) throw new ReleaseError('history', `the clone's origin is not ${destination.url}`);
    const main = at('rev-parse', '--verify', 'refs/remotes/origin/main');
    if (main !== o.tip) throw new ReleaseError('history', `origin/main of the clone is ${main}, not the tip given (${o.tip}): make a fresh clone and read the remote again`);
    const ancestors = linearHistory(dir, main);
    const { owner, name, slug, ...record } = destination;
    const next = { ...record, schema: DESTINATION_HISTORY_SCHEMA, history: { release: o.version, status: 'VERIFIED', parent: main, ancestors, verifiedOn: o.date } };
    const text = `${JSON.stringify(next, null, 2)}\n`;
    parseDestination(text);
    writeFileSync(file, text);
    console.log(`history: ${o.version} follows ${main}, ${ancestors.length} public commit(s) down to the root ${ancestors.at(-1)}; written to ${DESTINATION_PATH}`);
    return 0;
  }
  if (command !== 'check') throw new ReleaseError('usage', 'commands: check, rewrite, history');
  const manifests = files.filter((f) => f.endsWith('package.json')).map((path) => ({ path, manifest: JSON.parse(readFileSync(join(repo, ...path.split('/')), 'utf8')) }));
  const problems = metadataProblems(destination, manifests);
  if (o.release) problems.push(...releaseDestinationProblems(destination));
  const totals = {};
  for (const f of files) for (const [k, v] of Object.entries(destinationReferences(destination, readFileSync(join(repo, ...f.split('/')), 'utf8')))) totals[k] = (totals[k] ?? 0) + v;
  console.log(`destination: ${destination.slug} (${destination.status}${destination.verifiedOn ? `, verified ${destination.verifiedOn}` : ''})`);
  console.log(`manifests: ${manifests.length}; references that depend on the repository existing: ${JSON.stringify(totals)}`);
  for (const p of problems) console.log(`problem: ${p}`);
  console.log(problems.length ? `check: ${problems.length} problem(s)` : 'check: consistent');
  return problems.length ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.code ?? 'error'}: ${e.message}`);
    process.exitCode = 2;
  }
}
