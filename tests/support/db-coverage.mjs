/**
 * Database-coverage gate (CI-1).
 *
 * Node's test summary does not count a suite skipped at describe level, so a run whose databases are missing reads "fail 0" with most of
 * its tests gone. This gate does not rely on that summary. It runs the tests with a reporter of its own (db-coverage-reporter.mjs) and fails
 * the run unless, for the profile in tests/ci/db-coverage.json:
 *
 *  - every database setting the profile requires is present;
 *  - every test file run is registered, and every registered file is run (profiles with a `files` list);
 *  - each file executed at least its registered number of tests;
 *  - nothing was skipped or marked todo, except where the file registers that skip reason (version- or engine-specific skips).
 *
 * The tests run even when a setting is missing, so one run reports every violation.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');

/** The profiles in tests/ci/db-coverage.json. */
export function loadPolicy() {
  return JSON.parse(readFileSync(join(repo, 'tests', 'ci', 'db-coverage.json'), 'utf8'));
}

/** `dir/**\/*.test.js` → every matching file under dir; anything without "*" is a file. */
export function expandPattern(pattern) {
  const star = pattern.indexOf('*');
  if (star === -1) return [pattern];
  const base = pattern.slice(0, star).replace(/[\\/]+$/, '');
  const suffix = pattern.slice(pattern.lastIndexOf('*') + 1);
  return readdirSync(base, { recursive: true })
    .map(String)
    .filter((f) => f.endsWith(suffix))
    .map((f) => join(base, f).replace(/\\/g, '/'))
    .sort();
}

// The file's base name, whichever separator the path uses: Node names a file that fails to load by its path with the host's separator
// (tests\integration\x.test.js on Windows, tests/integration/x.test.js on Linux), and path.basename on Linux does not split on "\".
const fileKey = (file) => win32.basename(String(file ?? ''));

/**
 * Checks one run's reported events against a profile. Pure: `events` are the reporter's lines, `files` the files that were run, `env` the
 * environment the tests ran with. Returns the violations (empty when the run covered what it must) and per-file counts.
 */
export function checkCoverage(profile, { events, files, env }) {
  const violations = [];
  for (const key of profile.requireEnv ?? []) {
    if (!env[key]) violations.push(`missing database configuration: ${key} is not set`);
  }
  const registered = profile.files ?? {};
  const ruleFor = (key) => registered[key] ?? profile.anyFile;
  const ran = new Set(files.map(fileKey));
  for (const key of ran) if (!ruleFor(key)) violations.push(`${key}: not registered in tests/ci/db-coverage.json (add it with its minimum test count)`);
  if (profile.files) for (const key of Object.keys(registered)) if (!ran.has(key)) violations.push(`${key}: registered but not run`);

  const counts = {};
  for (const key of ran) counts[key] = { executed: 0, allowedSkips: 0 };
  for (const e of events) {
    const key = fileKey(e.file);
    const c = (counts[key] ??= { executed: 0, allowedSkips: 0 });
    // A file that fails before its tests run (it throws on load) is reported as one "test" named after the file: that is no executed test.
    if (e.kind === 'test' && e.nesting === 0 && fileKey(e.name) === key) {
      if (e.outcome === 'fail') violations.push(`${key}: the file failed before its tests ran`);
      continue;
    }
    const reason = e.skip ?? e.todo;
    if (reason !== null && reason !== undefined) {
      const allowed = (ruleFor(key)?.allowSkip ?? []).some((p) => new RegExp(p).test(reason));
      if (allowed) c.allowedSkips++;
      else violations.push(`${key}: ${e.kind} "${e.name}" was ${e.todo !== null && e.todo !== undefined ? 'marked todo' : 'skipped'} (${reason || 'no reason'}): it did not run`);
      continue;
    }
    if (e.kind === 'test') c.executed++;
  }
  for (const key of ran) {
    const min = ruleFor(key)?.minExecuted;
    if (min === undefined) continue;
    if (counts[key].executed < min) violations.push(`${key}: ${counts[key].executed} tests executed, at least ${min} required`);
  }
  if (!events.length) violations.push('no test reported anything: nothing ran');
  return { violations, counts };
}

/**
 * Runs `files` with node --test (spec output on stdout, as before), then checks the run against `profileName`. Returns 0 only when the
 * tests passed and the coverage check found nothing.
 */
export function runCoveredTests({ profileName, files, cwd = process.cwd(), env = process.env, args = ['--test-concurrency=1'] }) {
  const profile = loadPolicy()[profileName];
  if (!profile) throw new Error(`db-coverage: no profile "${profileName}" in tests/ci/db-coverage.json`);
  const dir = mkdtempSync(join(tmpdir(), 'sqlorbit-coverage-'));
  const out = join(dir, 'events.jsonl');
  try {
    const missing = (profile.requireEnv ?? []).filter((k) => !env[k]);
    if (missing.length) console.error(`[db-coverage] ${profileName}: ${missing.join(', ')} not set; running anyway so that every gap is reported`);
    const reporter = pathToFileURL(join(here, 'db-coverage-reporter.mjs')).href;
    const r = spawnSync(
      process.execPath,
      ['--test', '--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${reporter}`, `--test-reporter-destination=${out}`, ...args, ...files],
      { cwd, env, stdio: 'inherit' },
    );
    let events = [];
    try {
      events = readFileSync(out, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    } catch {
      // no events file: reported as "nothing ran" below
    }
    const { violations, counts } = checkCoverage(profile, { events, files, env });
    const executed = Object.values(counts).reduce((s, c) => s + c.executed, 0);
    const skipped = Object.values(counts).reduce((s, c) => s + c.allowedSkips, 0);
    console.log(`\n[db-coverage] ${profileName}: ${Object.keys(counts).length} files, ${executed} tests executed, ${skipped} registered skips, test run exit ${r.status}`);
    for (const [key, c] of Object.entries(counts).sort()) console.log(`[db-coverage]   ${key}: ${c.executed} executed${c.allowedSkips ? `, ${c.allowedSkips} registered skips` : ''}`);
    if (violations.length) {
      console.error(`[db-coverage] ${profileName}: FAILED, ${violations.length} coverage violation(s):`);
      for (const v of violations) console.error(`[db-coverage]   - ${v}`);
    } else {
      console.log(`[db-coverage] ${profileName}: coverage OK`);
    }
    return r.status === 0 && !violations.length ? 0 : 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// CLI: node tests/support/db-coverage.mjs <profile> <file or dir/**/*.test.js>...
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [profileName, ...patterns] = process.argv.slice(2);
  if (!profileName || !patterns.length) {
    console.error('usage: node tests/support/db-coverage.mjs <profile> <file or pattern>...');
    process.exit(2);
  }
  process.exit(runCoveredTests({ profileName, files: patterns.flatMap(expandPattern) }));
}
