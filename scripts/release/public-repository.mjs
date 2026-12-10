#!/usr/bin/env node
/**
 * The public source repository that the published packages and documents name (decision D-2). One committed file,
 * scripts/release/public-repository.json, names it; every package manifest and README follows it, and release mode
 * refuses it until the owner has verified it.
 *
 *   node scripts/release/public-repository.mjs check   [--release] [--repo DIR]
 *   node scripts/release/public-repository.mjs rewrite --from URL [--repo DIR]
 *
 * - The file (schema sqlorbit-public-repository/1) has exactly the fields schema, status, url, verifiedOn and note.
 *   `url` is https://github.com/OWNER/NAME, without ".git" or a trailing slash, and no placeholder. `status` is
 *   CANDIDATE (verifiedOn null): the destination is proposed and may be in source files, but nothing may be released
 *   with it. VERIFIED (verifiedOn a date) is the owner's statement that the repository exists, is public, has issues
 *   and private vulnerability reporting enabled; it is signed with the release binding, not checked here.
 * - `check` compares repository, homepage and bugs of every packages/<name>/package.json with the destination, and
 *   counts the references that depend on the repository existing. With --release it also refuses a CANDIDATE.
 * - `rewrite` replaces the repository URL FROM (the previous destination, or the development repository) with the
 *   destination in the files that name it for publication. It is a source edit to be committed, never a snapshot-time
 *   transformation: published files stay byte-identical to the release commit. It prints counts only, never FROM.
 */
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReleaseError } from './lib.mjs';

export const DESTINATION_PATH = 'scripts/release/public-repository.json';
export const DESTINATION_SCHEMA = 'sqlorbit-public-repository/1';
export const DESTINATION_STATUSES = Object.freeze(['CANDIDATE', 'VERIFIED']);
const KEYS = ['schema', 'status', 'url', 'verifiedOn', 'note'];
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
  if (Object.keys(d).join() !== KEYS.join()) p.push(`it must have exactly the fields ${KEYS.join(', ')}, in that order`);
  if (d.schema !== DESTINATION_SCHEMA) p.push(`schema must be "${DESTINATION_SCHEMA}"`);
  const m = typeof d.url === 'string' ? GITHUB_URL.exec(d.url) : null;
  if (!m) p.push('url must be https://github.com/OWNER/NAME, without ".git", a trailing slash or anything after the name');
  else {
    if (/\.git$/i.test(m[2]) || /^\.+$/.test(m[2])) p.push('url must name the repository without ".git"');
    if (PLACEHOLDER.test(d.url)) p.push('url is a placeholder, not a destination');
  }
  if (!DESTINATION_STATUSES.includes(d.status)) p.push(`status must be one of ${DESTINATION_STATUSES.join(', ')}`);
  if (d.status === 'CANDIDATE' && d.verifiedOn !== null) p.push('a CANDIDATE has verifiedOn null');
  if (d.status === 'VERIFIED') {
    const ok = typeof d.verifiedOn === 'string' && DATE.test(d.verifiedOn) && !Number.isNaN(Date.parse(`${d.verifiedOn}T00:00:00Z`)) &&
      new Date(`${d.verifiedOn}T00:00:00Z`).toISOString().slice(0, 10) === d.verifiedOn;
    if (!ok) p.push('a VERIFIED destination needs verifiedOn, the date of the verification (YYYY-MM-DD)');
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
    else if (a === '--from' || a === '--repo') o[a.slice(2)] = rest[++i];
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
  if (command !== 'check') throw new ReleaseError('usage', 'commands: check, rewrite');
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
