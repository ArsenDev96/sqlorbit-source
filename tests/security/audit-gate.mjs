#!/usr/bin/env node
/**
 * Dependency security gate (CI).
 *
 * Runs `npm audit --json` and fails on any High or Critical advisory, except
 * advisories listed in ACCEPTED below. An exception applies only while the
 * vulnerable package is installed exactly where and as it was assessed: the
 * same advisory data, the same version at the same single path, the same
 * dependency chain, only the assessed dependents, and no code in this
 * repository using the affected feature. Anything else — including an audit
 * that cannot run, output that cannot be interpreted, or an audit that does not
 * report the assessed advisory while its vulnerable version is installed — fails.
 *
 * Moderate and lower advisories are reported but do not fail the gate (the
 * same threshold as the previous `npm audit --audit-level=high`).
 *
 * Run: npm run audit:gate     Tests: tests/security/audit-gate.test.mjs
 */
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const SEVERITIES = ['info', 'low', 'moderate', 'high', 'critical'];
const BLOCKING = new Set(['high', 'critical']);

/**
 * Assessed advisories. Every field is checked; a change to any of them means
 * the assessment no longer applies and the gate fails until it is redone.
 */
export const ACCEPTED = [
  // SUPERSEDED, PENDING OWNER REVIEW (2026-11-11). The lockfile now resolves @nestjs/platform-express 11.2.9 and
  // multer 2.5.0 (patched), so npm audit no longer reports GHSA-q7qp-rjg7-q26m and this exception is not applied.
  // It is kept unchanged as the record of the assessed chain and for its tests; it would match only the exact old
  // chain (11.2.8 + 2.4.0), which tests/security/multer-advisory-regression.test.mjs refuses. Retiring it is for the
  // owner, with G12's release-date re-assessment (the internal remediation record, not published).
  {
    id: 'GHSA-q7qp-rjg7-q26m',
    assessment: 'SECURITY_AUDIT.md (DEP-01), SECURITY.md "Dependency advisories"',
    advisory: {
      url: 'https://github.com/advisories/GHSA-q7qp-rjg7-q26m',
      name: 'multer',
      severity: 'high',
      range: '>=2.0.0 <2.5.0',
    },
    // The vulnerable package as installed (package-lock.json).
    installed: { path: 'node_modules/multer', version: '2.4.0' },
    // npm audit entries this advisory may produce, and nothing else.
    auditEntries: {
      multer: { nodes: ['node_modules/multer'], via: 'advisory', effects: ['@nestjs/platform-express'] },
      '@nestjs/platform-express': { nodes: ['node_modules/@nestjs/platform-express'], via: ['multer'], effects: [] },
    },
    // Lockfile entries that may depend on each package in the chain, and how.
    dependents: {
      multer: [{ from: 'node_modules/@nestjs/platform-express', version: '11.2.8', kinds: ['dependencies'], spec: '2.4.0' }],
      '@nestjs/platform-express': [
        { from: 'examples/nestjs-typeorm-mariadb', kinds: ['dependencies'], privateWorkspace: true },
        { from: 'packages/nestjs', kinds: ['devDependencies', 'peerDependencies'] },
        { from: 'node_modules/@nestjs/core', kinds: ['peerDependencies'], optionalPeer: true },
      ],
    },
    // The affected feature: multer's fileFilter, reached through NestJS upload interceptors.
    affectedUsage: /\b(?:FileInterceptor|FilesInterceptor|FileFieldsInterceptor|AnyFilesInterceptor|NoFilesInterceptor|MulterModule|UploadedFiles?|fileFilter)\b|['"`]multer(?:\/[^'"`\s]*)?['"`]|@nestjs\/platform-express\/multer/,
  },
];

const DEP_KINDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];

// Every dependency type, whatever NODE_ENV or npm configuration would otherwise omit from the audit.
const AUDIT_ARGS = ['audit', '--json', '--include=dev', '--include=optional', '--include=peer'];

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isStringArray = (v) => Array.isArray(v) && v.every((x) => typeof x === 'string');
const sameSet = (a, b) => a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

/** Validates the shape of an `npm audit --json` (auditReportVersion 2) report. Returns a list of problems. */
export function validateReport(report) {
  const problems = [];
  if (!isObject(report)) return ['audit output is not a JSON object'];
  if ('error' in report) return [`npm audit reported an error: ${JSON.stringify(report.error).slice(0, 300)}`];
  if (report.auditReportVersion !== 2) problems.push(`unsupported auditReportVersion ${JSON.stringify(report.auditReportVersion)}`);
  if (!isObject(report.vulnerabilities)) problems.push('missing "vulnerabilities" object');
  const counts = report.metadata?.vulnerabilities;
  if (!isObject(counts) || ![...SEVERITIES, 'total'].every((s) => Number.isInteger(counts[s]) && counts[s] >= 0)) {
    problems.push('missing or invalid "metadata.vulnerabilities" counts');
  }
  if (problems.length) return problems;

  const tally = Object.fromEntries(SEVERITIES.map((s) => [s, 0]));
  for (const [key, v] of Object.entries(report.vulnerabilities)) {
    const where = `vulnerabilities["${key}"]`;
    if (!isObject(v) || v.name !== key) {
      problems.push(`${where}: missing or mismatched name`);
      continue;
    }
    if (!SEVERITIES.includes(v.severity)) problems.push(`${where}: unknown severity ${JSON.stringify(v.severity)}`);
    else tally[v.severity]++;
    if (!isStringArray(v.nodes) || v.nodes.length === 0) problems.push(`${where}: missing "nodes"`);
    if (!isStringArray(v.effects)) problems.push(`${where}: missing "effects"`);
    if (!Array.isArray(v.via) || v.via.length === 0) {
      problems.push(`${where}: missing "via"`);
      continue;
    }
    for (const via of v.via) {
      if (typeof via === 'string') {
        if (!(via in report.vulnerabilities)) problems.push(`${where}: via "${via}" has no entry of its own`);
      } else if (!isObject(via) || typeof via.url !== 'string' || typeof via.name !== 'string' || !SEVERITIES.includes(via.severity) || typeof via.range !== 'string') {
        problems.push(`${where}: malformed advisory in "via"`);
      }
    }
  }
  // An entry's severity is the highest of its own advisories and of the entries it comes via.
  for (const [key, v] of Object.entries(report.vulnerabilities)) {
    if (!isObject(v) || !SEVERITIES.includes(v.severity) || !Array.isArray(v.via) || v.via.length === 0) continue;
    const sources = v.via.map((via) => (typeof via === 'string' ? report.vulnerabilities[via]?.severity : via?.severity));
    if (!sources.every((s) => SEVERITIES.includes(s))) continue; // Reported above.
    const highest = SEVERITIES[Math.max(...sources.map((s) => SEVERITIES.indexOf(s)))];
    if (highest !== v.severity) problems.push(`vulnerabilities["${key}"]: severity ${v.severity} does not match its sources (highest: ${highest})`);
  }
  for (const s of SEVERITIES) {
    if (tally[s] !== counts[s]) problems.push(`metadata reports ${counts[s]} ${s}, entries contain ${tally[s]}`);
  }
  if (Object.keys(report.vulnerabilities).length !== counts.total) problems.push('metadata total does not match the number of entries');
  return problems;
}

/** Checks that an accepted advisory's installed context in package-lock.json is still the assessed one. */
export function checkInstalledContext(policy, lock, manifests) {
  const problems = [];
  const packages = lock?.packages;
  if (!isObject(packages)) return ['package-lock.json has no "packages" map (lockfileVersion 2 or 3 required)'];

  const installedName = policy.advisory.name;
  const copies = Object.keys(packages).filter((p) => p === `node_modules/${installedName}` || p.endsWith(`/node_modules/${installedName}`));
  if (!sameSet(copies, [policy.installed.path])) problems.push(`${installedName} is installed at ${JSON.stringify(copies)}, assessed: ["${policy.installed.path}"]`);
  const version = packages[policy.installed.path]?.version;
  if (version !== policy.installed.version) problems.push(`${installedName} version is ${version ?? 'missing'}, assessed: ${policy.installed.version}`);

  for (const [name, expected] of Object.entries(policy.dependents)) {
    const actual = [];
    for (const [from, entry] of Object.entries(packages)) {
      const kinds = DEP_KINDS.filter((k) => isObject(entry[k]) && name in entry[k]);
      if (kinds.length) actual.push({ from: from || '<root>', entry, kinds });
    }
    const expectedFrom = expected.map((e) => e.from);
    const actualFrom = actual.map((a) => a.from);
    for (const extra of actualFrom.filter((f) => !expectedFrom.includes(f))) problems.push(`new dependent of ${name}: ${extra}`);
    for (const gone of expectedFrom.filter((f) => !actualFrom.includes(f))) problems.push(`assessed dependent of ${name} no longer present: ${gone}`);
    for (const e of expected) {
      const a = actual.find((x) => x.from === e.from);
      if (!a) continue;
      if (!sameSet(a.kinds, e.kinds)) problems.push(`${e.from} depends on ${name} through ${a.kinds.join(', ')}, assessed: ${e.kinds.join(', ')}`);
      if (e.version !== undefined && a.entry.version !== e.version) problems.push(`${e.from} version is ${a.entry.version}, assessed: ${e.version}`);
      if (e.spec !== undefined && a.entry.dependencies?.[name] !== e.spec) problems.push(`${e.from} requires ${name} "${a.entry.dependencies?.[name]}", assessed: "${e.spec}"`);
      if (e.optionalPeer && a.entry.peerDependenciesMeta?.[name]?.optional !== true) problems.push(`${e.from}: peer dependency on ${name} is no longer optional`);
      if (e.privateWorkspace && manifests?.[e.from]?.private !== true) problems.push(`${e.from} is not a private workspace`);
    }
  }
  return problems;
}

/**
 * Evaluates an audit run. Pure: all inputs are passed in.
 * @param {{ exitCode: number|null, stdout: string, spawnError?: string, lock: unknown, manifests: Record<string, unknown>, usage: Record<string, string[]>, accepted?: typeof ACCEPTED }} input
 *   `usage[id]` lists source files that use the affected feature of accepted advisory `id`.
 * @returns {{ ok: boolean, errors: string[], warnings: string[], notices: string[] }}
 */
export function evaluate(input) {
  const accepted = input.accepted ?? ACCEPTED;
  const errors = [];
  const warnings = [];
  const notices = [];
  const fail = (msg) => ({ ok: false, errors: [...errors, msg], warnings, notices });

  if (input.spawnError) return fail(`npm audit could not run: ${input.spawnError}`);
  if (input.exitCode !== 0 && input.exitCode !== 1) return fail(`npm audit exited with code ${input.exitCode}`);
  let report;
  try {
    report = JSON.parse(input.stdout);
  } catch {
    return fail('npm audit output is not valid JSON');
  }
  const shape = validateReport(report);
  if (shape.length) return { ok: false, errors: shape.map((p) => `cannot interpret npm audit output: ${p}`), warnings, notices };
  const vulns = report.vulnerabilities;
  const total = report.metadata.vulnerabilities.total;
  if (input.exitCode === 1 && total === 0) return fail('npm audit exited with code 1 but reported no vulnerabilities');
  if (input.exitCode === 0 && SEVERITIES.some((s) => BLOCKING.has(s) && report.metadata.vulnerabilities[s] > 0)) {
    return fail('npm audit exited with code 0 but reported High/Critical vulnerabilities');
  }

  // 1. Advisories (objects in "via"): accepted only on an exact match.
  const advisoryIssues = new Map(); // package -> [{ advisory, acceptedBy }]
  for (const v of Object.values(vulns)) {
    for (const via of v.via) {
      if (typeof via === 'string') continue;
      const id = via.url.split('/').pop();
      const rule = accepted.find((a) => a.advisory.url === via.url);
      if (rule) {
        const a = rule.advisory;
        const changed = ['name', 'severity', 'range'].filter((f) => via[f] !== a[f]);
        if (changed.length || v.name !== a.name) {
          errors.push(`${id} on ${v.name} no longer matches its assessment (${changed.map((f) => `${f}: ${JSON.stringify(via[f])}, assessed ${JSON.stringify(a[f])}`).join('; ') || `package ${v.name}`}): reassess`);
          continue;
        }
      }
      const list = advisoryIssues.get(v.name) ?? [];
      list.push({ id, via, acceptedBy: rule });
      advisoryIssues.set(v.name, list);
    }
  }

  // 2. Every entry must be explained: by its own advisories and by the entries it comes "via".
  const usedRules = new Set();
  for (const v of Object.values(vulns)) {
    const own = advisoryIssues.get(v.name) ?? [];
    for (const issue of own) {
      if (issue.acceptedBy) {
        usedRules.add(issue.acceptedBy);
      } else if (BLOCKING.has(issue.via.severity)) {
        errors.push(`${issue.via.severity.toUpperCase()} ${issue.id} in ${v.name} (${issue.via.title ?? 'no title'}): not accepted`);
      } else {
        notices.push(`${issue.via.severity} ${issue.id} in ${v.name} (${issue.via.title ?? 'no title'}): below the gate threshold`);
      }
    }
  }

  // 3. Accepted advisories: the audit entries, chain and installed context must be the assessed ones.
  for (const rule of usedRules) {
    const allowed = rule.auditEntries;
    const related = Object.values(vulns).filter(
      (v) => v.name in allowed || v.via.some((x) => (typeof x === 'string' ? x in allowed : x.url === rule.advisory.url)),
    );
    for (const v of related) {
      const expected = allowed[v.name];
      if (!expected) {
        errors.push(`${rule.id}: unexpected audit entry ${v.name} (the dependency path has changed): reassess`);
        continue;
      }
      if (!sameSet(v.nodes, expected.nodes)) errors.push(`${rule.id}: ${v.name} found at ${JSON.stringify(v.nodes)}, assessed ${JSON.stringify(expected.nodes)}`);
      if (!sameSet(v.effects, expected.effects)) errors.push(`${rule.id}: ${v.name} affects ${JSON.stringify(v.effects)}, assessed ${JSON.stringify(expected.effects)}`);
      if (expected.via === 'advisory') {
        if (!v.via.every((x) => typeof x !== 'string')) errors.push(`${rule.id}: ${v.name} now also inherits vulnerabilities from other packages`);
      } else {
        const viaNames = v.via.map((x) => (typeof x === 'string' ? x : `advisory ${x.url}`));
        if (!sameSet(viaNames, expected.via)) errors.push(`${rule.id}: ${v.name} is vulnerable via ${JSON.stringify(viaNames)}, assessed ${JSON.stringify(expected.via)}`);
      }
    }
    for (const name of Object.keys(allowed)) {
      if (!(name in vulns)) errors.push(`${rule.id}: assessed audit entry ${name} is missing (the dependency path has changed): reassess`);
    }
    for (const p of checkInstalledContext(rule, input.lock, input.manifests)) errors.push(`${rule.id}: ${p}: reassess`);
    const users = input.usage?.[rule.id];
    if (!Array.isArray(users)) errors.push(`${rule.id}: source scan for the affected feature did not run`);
    else if (users.length) errors.push(`${rule.id}: the affected feature is now used in ${users.join(', ')}: reassess`);
  }

  // An assessed advisory that is not reported while its vulnerable version is installed: the audit was
  // narrowed (another scope, a registry without advisory data) or the advisory itself changed.
  const reported = new Set(Object.values(vulns).flatMap((v) => v.via.filter((x) => typeof x !== 'string').map((x) => x.url)));
  for (const rule of accepted) {
    if (reported.has(rule.advisory.url)) continue;
    const packages = input.lock?.packages;
    if (!isObject(packages)) errors.push(`${rule.id}: package-lock.json has no "packages" map, so the audit cannot be checked against what is installed`);
    else if (packages[rule.installed.path]?.version === rule.installed.version) {
      errors.push(`${rule.id}: npm audit did not report this advisory although ${rule.advisory.name} ${rule.installed.version} is installed (incomplete audit data or a changed advisory): reassess`);
    }
  }

  // 4. Transitive entries (only package names in "via") must lead to an accepted advisory or a below-threshold one.
  const covered = new Set();
  for (const rule of usedRules) for (const name of Object.keys(rule.auditEntries)) covered.add(name);
  for (const v of Object.values(vulns)) {
    if (covered.has(v.name) || (advisoryIssues.get(v.name) ?? []).length) continue;
    if (BLOCKING.has(v.severity)) errors.push(`${v.severity.toUpperCase()} vulnerability in ${v.name} via ${JSON.stringify(v.via)}: not accepted`);
    else notices.push(`${v.severity} vulnerability in ${v.name} via ${JSON.stringify(v.via)}: below the gate threshold`);
  }

  // The known advisory stays visible either way; a warning means its exception was applied.
  for (const rule of usedRules) {
    if (errors.length === 0) {
      warnings.push(
        `Accepted advisory ${rule.id} (${rule.advisory.name} ${rule.installed.version}, ${rule.advisory.severity}) via ` +
          `${Object.keys(rule.auditEntries).join(' <- ')}: assessed in ${rule.assessment}. Still present; not fixed.`,
      );
    } else {
      notices.push(`${rule.id} (${rule.advisory.name}, ${rule.advisory.severity}) is also reported by npm audit; its exception is not applied because the gate failed`);
    }
  }
  return { ok: errors.length === 0, errors, warnings, notices };
}

/**
 * Files under the given roots whose text matches `pattern`, skipping node_modules, build output, dot
 * directories and `exclude` (paths relative to `root`, e.g. this gate's own directory). A directory
 * that cannot be read throws: an unscanned tree must not count as "no usage".
 */
export function findUsage(root, dirs, pattern, exclude = []) {
  const hits = [];
  const skip = new Set(['node_modules', 'dist', '.test-build', '.work', 'test-results', 'playwright-report']);
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      if (skip.has(name) || name.startsWith('.')) continue;
      const full = join(dir, name);
      if (exclude.includes(relative(root, full).replaceAll('\\', '/'))) continue;
      if (statSync(full).isDirectory()) walk(full);
      else if (/\.(?:[cm]?[jt]s|tsx|jsx)$/.test(name) && pattern.test(readFileSync(full, 'utf8'))) hits.push(relative(root, full).replaceAll('\\', '/'));
    }
  };
  for (const d of dirs) walk(join(root, d));
  return hits;
}

function runNpmAudit(cwd) {
  // Under `npm run`, npm_execpath is npm's own CLI script; otherwise use npm from PATH.
  const viaNpm = process.env.npm_execpath && /\.c?js$/.test(process.env.npm_execpath);
  const [cmd, args] = viaNpm ? [process.execPath, [process.env.npm_execpath, ...AUDIT_ARGS]] : ['npm', AUDIT_ARGS];
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, shell: !viaNpm && process.platform === 'win32' });
  return { exitCode: r.status, stdout: r.stdout ?? '', spawnError: r.error ? String(r.error.message) : r.status === null ? `terminated by ${r.signal}` : undefined };
}

function main() {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
  const audit = runNpmAudit(repo);
  let lock;
  let usage;
  const manifests = {};
  try {
    lock = JSON.parse(readFileSync(join(repo, 'package-lock.json'), 'utf8'));
    for (const rule of ACCEPTED) {
      for (const list of Object.values(rule.dependents)) {
        for (const d of list) if (!d.from.startsWith('node_modules/')) manifests[d.from] = JSON.parse(readFileSync(join(repo, d.from, 'package.json'), 'utf8'));
      }
    }
    usage = Object.fromEntries(ACCEPTED.map((r) => [r.id, findUsage(repo, ['packages', 'examples', 'tests'], r.affectedUsage, ['tests/security'])]));
  } catch (err) {
    console.log(`::error title=Dependency security gate::cannot read package-lock.json, workspace manifests or the source tree: ${err.message}`);
    process.exit(1);
  }
  const result = evaluate({ ...audit, lock, manifests, usage });

  console.log(`npm audit exit code ${audit.exitCode}; ${result.errors.length} blocking, ${result.warnings.length} accepted, ${result.notices.length} below threshold`);
  for (const n of result.notices) console.log(`::notice title=npm audit::${n}`);
  for (const w of result.warnings) console.log(`::warning title=Accepted dependency advisory::${w}`);
  for (const e of result.errors) console.log(`::error title=Dependency security gate::${e}`);
  console.log(result.ok ? 'Dependency security gate: PASSED' : 'Dependency security gate: FAILED');
  process.exit(result.ok ? 0 : 1);
}

// By file name, not full path: through a symlink the two paths differ, and a gate that silently does not run would pass.
if (process.argv[1] && basename(process.argv[1]) === basename(fileURLToPath(import.meta.url))) main();
