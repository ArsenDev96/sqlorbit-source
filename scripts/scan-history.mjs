#!/usr/bin/env node
/**
 * Scans the complete reachable Git history before the repository is made public: every blob reachable
 * from any ref (branches, remote-tracking branches, tags, stash), every path ever committed, and the
 * commit metadata. Dependency-free; it is not a replacement for a dedicated scanner (gitleaks,
 * trufflehog), which an independent reviewer should also run.
 *
 *   node scripts/scan-history.mjs [--json report.json]
 *
 * Matched values are never printed: a finding shows its kind, where it is, its length and the first 8
 * hex characters of its SHA-256, so equal values can be recognized without exposing them.
 */
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';

const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024 });
const fingerprint = (v) => `${v.length} chars, sha256 ${createHash('sha256').update(v).digest('hex').slice(0, 8)}`;

/** Credential formats: any match is a finding. */
const CREDENTIALS = [
  ['private key', /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/g],
  ['AWS access key id', /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{50,})\b/g],
  ['npm token', /\bnpm_[A-Za-z0-9]{36}\b|_authToken\s*=\s*[^\s$]{8,}/g],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/g],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/g],
  ['Stripe key', /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}/g],
  ['OpenAI / Anthropic key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}/g],
  ['JSON Web Token', /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g],
];
/** Values that need a look: connection strings with a password, secret-named assignments. */
const PLACEHOLDER = /^(?:\$\{?[A-Za-z_]+\}?|<[^>]+>|\*+|x+|\.{3}|…|password|pass|pwd|secret|user|changeme|example|test|token|redacted|your[-_a-z]*|[a-z]+-password)$/i;
const CANDIDATES = [
  ['connection string with password', /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@'"`]+:([^\s@/'"`]+)@/g],
  ['secret-named assignment', /\b(?:password|passwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret|auth[_-]?token)\b\s*[:=]\s*['"`]([^'"`\s]{8,})['"`]/gi],
  ['env file secret', /^[A-Z0-9_]*(?:PASSWORD|SECRET|TOKEN|API_KEY|PRIVATE_KEY)=([^\s#]{8,})$/gm],
];
/** Publication hygiene: local paths, user names, private addresses, e-mail addresses. */
const HYGIENE = [
  ['Windows user path', /\b[A-Za-z]:\\+Users\\+[^\\\s"'`]+/g],
  ['Unix home path', /(?:\/home|\/Users)\/[a-z][a-z0-9._-]+\//g],
  ['private IPv4 address', /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/g],
  ['e-mail address', /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g],
];
const SENSITIVE_PATH = /(?:^|\/)(?:\.env(?:\.[^/]*)?|[^/]*\.(?:pem|key|p12|pfx|jks|keystore|sqlite3?|db|dump|log|bak)|id_(?:rsa|dsa|ecdsa|ed25519)|\.npmrc|\.pypirc|\.netrc|credentials[^/]*|secrets?[^/]*\.(?:json|ya?ml|txt))$/i;
const ALLOWED_ENV = /(?:^|\/)\.env\.example$/;

function entropy(s) {
  const counts = new Map();
  for (const c of s) counts.set(c, (counts.get(c) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) h -= (n / s.length) * Math.log2(n / s.length);
  return h;
}

// Every blob reachable from any ref, with the first path it was seen under.
const refs = git('for-each-ref', '--format=%(refname)').trim().split('\n').filter(Boolean);
const objects = git('rev-list', '--all', '--objects').trim().split('\n');
const paths = new Map();
for (const line of objects) {
  const i = line.indexOf(' ');
  if (i > 0) {
    const sha = line.slice(0, i);
    if (!paths.has(sha)) paths.set(sha, []);
    paths.get(sha).push(line.slice(i + 1));
  }
}
const sizes = new Map(git('cat-file', '--batch-check=%(objectname) %(objecttype) %(objectsize)', '--batch-all-objects').trim().split('\n').map((l) => l.split(' ')).filter((p) => p[1] === 'blob').map((p) => [p[0], Number(p[2])]));
const blobs = [...paths.keys()].filter((sha) => sizes.has(sha));

const findings = [];
const add = (severity, kind, where, value) => findings.push({ severity, kind, where, value: value === undefined ? undefined : fingerprint(value) });

// Blob contents through one `git cat-file --batch` process.
const contents = await new Promise((resolve, reject) => {
  const child = spawn('git', ['cat-file', '--batch'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const chunks = [];
  child.stdout.on('data', (d) => chunks.push(d));
  child.on('error', reject);
  child.on('close', () => resolve(Buffer.concat(chunks)));
  child.stdin.end(blobs.join('\n') + '\n');
});
let offset = 0;
const hygieneCounts = new Map();
let scannedText = 0;
let binary = 0;
for (const sha of blobs) {
  const header = contents.toString('utf8', offset, contents.indexOf(10, offset));
  const size = Number(header.split(' ')[2]);
  const start = contents.indexOf(10, offset) + 1;
  const data = contents.subarray(start, start + size);
  offset = start + size + 1;
  const where = paths.get(sha)[0];
  if (data.includes(0)) {
    binary++;
    continue;
  }
  scannedText++;
  const text = data.toString('utf8');
  for (const [kind, re] of CREDENTIALS) for (const m of text.matchAll(re)) add('credential format', kind, where, m[0]);
  for (const [kind, re] of CANDIDATES) {
    for (const m of text.matchAll(re)) {
      const value = m[1];
      if (PLACEHOLDER.test(value) || value.includes('${') || value.includes('process.env')) continue;
      add(entropy(value) >= 3.5 && value.length >= 16 ? 'needs review (high entropy)' : 'needs review', kind, where, value);
    }
  }
  for (const [kind, re] of HYGIENE) {
    for (const m of text.matchAll(re)) {
      const key = `${kind}\u0000${m[0]}`;
      const entry = hygieneCounts.get(key) ?? { kind, value: m[0], files: new Set() };
      entry.files.add(where);
      hygieneCounts.set(key, entry);
    }
  }
}

// Paths ever committed, large objects, commit metadata.
const everPaths = new Set([...paths.values()].flat());
const sensitivePaths = [...everPaths].filter((p) => SENSITIVE_PATH.test(p) && !ALLOWED_ENV.test(p));
const large = blobs.map((sha) => ({ path: paths.get(sha)[0], size: sizes.get(sha) })).sort((a, b) => b.size - a.size).slice(0, 10);
const people = git('log', '--all', '--format=%an%x00%ae%x00%cn%x00%ce').trim().split('\n').map((l) => l.split('\0'));
const identities = new Map();
for (const [an, ae, cn, ce] of people) for (const id of [`${an} <${ae}>`, `${cn} <${ce}>`]) identities.set(id, (identities.get(id) ?? 0) + 1);
const messages = git('log', '--all', '--format=%B');
for (const [kind, re] of CREDENTIALS) for (const m of messages.matchAll(re)) add('credential format', kind, 'commit message', m[0]);

const report = {
  refs: refs.length,
  commits: Number(git('rev-list', '--all', '--count').trim()),
  blobs: blobs.length,
  scannedText,
  binary,
  pathsEverCommitted: everPaths.size,
  findings,
  sensitivePaths,
  large,
  hygiene: [...hygieneCounts.values()].map((e) => ({ kind: e.kind, value: e.kind === 'e-mail address' || e.kind.endsWith('path') ? e.value : fingerprint(e.value), files: [...e.files].sort() })),
  identities: [...identities.entries()].map(([id, n]) => ({ identity: id, uses: n })),
};

console.log(`Scanned ${report.refs} refs, ${report.commits} commits, ${report.blobs} blobs (${scannedText} text, ${binary} binary), ${report.pathsEverCommitted} paths.\n`);
console.log(`Credential formats: ${findings.filter((f) => f.severity === 'credential format').length}`);
console.log(`Values that need review: ${findings.filter((f) => f.severity !== 'credential format').length}`);
for (const f of findings) console.log(`  [${f.severity}] ${f.kind} in ${f.where}${f.value ? ` (${f.value})` : ''}`);
console.log(`\nSensitive file names ever committed: ${sensitivePaths.length ? sensitivePaths.join(', ') : 'none'}`);
console.log('\nLargest blobs:');
for (const b of large) console.log(`  ${(b.size / 1024).toFixed(1)} kB  ${b.path}`);
console.log('\nPublication hygiene (local paths, private addresses, e-mail addresses):');
for (const h of report.hygiene) console.log(`  ${h.kind}: ${h.value} in ${h.files.length} file(s): ${h.files.slice(0, 4).join(', ')}${h.files.length > 4 ? ', …' : ''}`);
console.log(`\nCommit identities (author and committer): ${report.identities.length}`);
const json = process.argv.indexOf('--json');
if (json > 0) writeFileSync(process.argv[json + 1], JSON.stringify(report, null, 2));
