/**
 * The release scripts against a disposable registry on 127.0.0.1: publish order, partial failures,
 * restarts, retries, immutable versions, dist-tags and registry errors. Nothing here can publish to
 * npm: the registry is the mock, and the packages are fixtures under `@sqlorbit-fixture`.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CI_CONDITIONAL_STEPS, CI_JOBS, ReleaseError, ciProblems, contentDigest, describe as describePackages, gitRepository, httpRegistry, loadWorkspace, lockstepProblems,
  publishOrder, readTarball, releaseProblems, releaseTag, runRelease, tarballManifest,
} from '../../scripts/release/lib.mjs';
import { npmCli } from '../../scripts/release/release.mjs';
import { fetchPublisher, fixtureRelease, makeTarball, startMockRegistry } from './helpers.mjs';
import { releaseState } from '../support/release-state.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERSION = '0.1.0-alpha.1';
const TOKEN = `fixture-${process.pid}`;
const noWait = async () => {};
const workDir = mkdtempSync(join(tmpdir(), 'sqlorbit-release-'));
after(() => rmSync(workDir, { recursive: true, force: true }));

let n = 0;
async function setup(options = {}) {
  const mock = await startMockRegistry({ token: TOKEN, ...options });
  const fixture = fixtureRelease(repo, join(workDir, `r${++n}`), { version: VERSION });
  const release = (extra = {}) =>
    runRelease({ items: fixture.items, version: VERSION, tag: 'alpha', registry: httpRegistry(mock.base), publisher: fetchPublisher(mock.base, TOKEN), wait: noWait, ...extra });
  return { mock, fixture, release };
}
const statuses = (report) => report.results.map((r) => r.status);
const index = (order, name) => order.findIndex((x) => x.endsWith(`/${name}`));

describe('publish order', () => {
  const packages = describePackages(loadWorkspace(repo));
  const order = publishOrder(packages);

  it('covers the 13 workspace packages once, each after everything it depends on', () => {
    assert.equal(order.length, 13);
    assert.equal(new Set(order).size, 13);
    for (const p of packages) for (const dep of Object.keys(p.internal)) assert.ok(order.indexOf(dep) < order.indexOf(p.name), `${dep} before ${p.name}`);
    assert.equal(order[0], '@sqlorbit/core');
    assert.ok(index(order, 'drizzle') > index(order, 'pg') && index(order, 'drizzle') > index(order, 'mysql2'));
    assert.ok(index(order, 'nestjs') > index(order, 'http'));
  });

  it('is deterministic and refuses a dependency cycle', () => {
    assert.deepEqual(publishOrder([...packages].reverse()), order);
    const cyclic = [
      { name: 'a', version: '1', internal: { b: '1' } },
      { name: 'b', version: '1', internal: { a: '1' } },
    ];
    assert.throws(() => publishOrder(cyclic), (e) => e.code === 'dependency-cycle');
  });

  it('requires one version and exact internal pins', () => {
    // The workspace's version is 0.1.0-alpha.0 in preparation and the approved version in the release commit.
    const state = releaseState(repo);
    assert.deepEqual(state.problems, []);
    assert.deepEqual(lockstepProblems(packages, state.version), []);
    assert.ok(lockstepProblems(packages, '9.9.9-alpha.9').length > 13, 'every package and pin at another version is reported');
    const ranged = describePackages([{ name: 'a', version: VERSION }, { name: 'b', version: VERSION, dependencies: { a: `^${VERSION}` } }]);
    assert.deepEqual(lockstepProblems(ranged, VERSION), [`b depends on a@^${VERSION}, not exactly ${VERSION}`]);
  });

  it('the version decides the dist-tag: alpha, beta, or latest for a stable version, and nothing else', () => {
    assert.deepEqual(releaseProblems({ version: VERSION, tag: 'alpha' }), []);
    assert.equal(releaseProblems({ version: VERSION, tag: 'latest' }).length, 1);
    assert.equal(releaseProblems({ version: '0.1.0', tag: 'alpha' }).length, 1);
    assert.equal(releaseProblems({ version: '0.1.0-beta.1', tag: 'alpha' }).length, 1);
    assert.equal(releaseProblems({ version: '0.1.0-beta.1', tag: 'latest' }).length, 1);
    assert.deepEqual(releaseProblems({ version: '0.1.0-beta.1', tag: 'beta' }), []);
    assert.deepEqual(releaseProblems({ version: '1.2.3', tag: 'latest' }), []);
    for (const version of ['0.1.0-rc.1', '0.1.0-alpha', '0.1', 'v0.1.0', '0.1.0-alpha.01', '0.1.0-alpha.1+x', '', undefined]) {
      assert.equal(releaseTag(version), null, String(version));
      assert.equal(releaseProblems({ version, tag: undefined }).length, 1, String(version));
    }
  });
});

describe('CI status', () => {
  // Local fixtures in the form of GitHub's answers. No test here asks GitHub.
  const sha = 'a'.repeat(40);
  const branch = 'candidate/0.1.0-alpha.2';
  const step = (name, conclusion = 'success') => ({ name, status: 'completed', conclusion });
  const jobsOf = () => Object.entries(CI_JOBS).map(([name, required], i) => ({
    id: 100 + i, run_id: 7, head_sha: sha, name, status: 'completed', conclusion: 'success',
    steps: [step('Set up job'), ...required.map((s) => step(s)), ...Object.keys(CI_CONDITIONAL_STEPS).filter((s) => name.startsWith('Compat') && !required.includes(s)).map((s) => step(s, 'skipped')), step('Post Run actions/checkout'), step('Complete job')],
  }));
  const run = (over = {}) => ({ id: 7, run_number: 70, head_sha: sha, head_branch: branch, event: 'push', path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success', repository: { full_name: 'o/r' }, head_repository: { full_name: 'o/r' }, ...over });
  const page = (key, items) => ({ total_count: items.length, [key]: items });
  const check = ({ runs = [run()], jobs = jobsOf(), runBody = page('workflow_runs', runs), jobBody = page('jobs', jobs), status = [200, 200], asked = [] } = {}) => ciProblems({
    repository: 'o/r', sha, branch, token: 't',
    fetch: async (url) => {
      asked.push(url);
      const [code, body] = /\/jobs\?/.test(url) ? [status[1], jobBody] : [status[0], runBody];
      return { ok: code === 200, status: code, json: async () => body };
    },
  });
  const job = (jobs, name) => jobs.find((j) => j.name === name);
  const refused = async (over, pattern) => {
    const problems = await check(over);
    assert.ok(problems.length && problems.every((p) => pattern.test(p)), `${pattern}\n${problems.join('\n') || 'nothing was refused'}`);
  };

  it('passes when the push of exactly this commit ran every required job, and the TypeORM step is skipped only where it belongs', async () => {
    const asked = [];
    assert.deepEqual(await check({ asked }), []);
    assert.deepEqual(asked, [
      `https://api.github.com/repos/o/r/actions/workflows/ci.yml/runs?head_sha=${sha}&event=push&branch=candidate%2F0.1.0-alpha.2&per_page=100`,
      'https://api.github.com/repos/o/r/actions/runs/7/jobs?filter=latest&per_page=100',
    ]);
    assert.ok(jobsOf().some((j) => j.steps.some((s) => s.conclusion === 'skipped')), 'the fixture has the conditional step');
    const [step_, [where]] = Object.entries(CI_CONDITIONAL_STEPS)[0];
    const jobs = jobsOf();
    job(jobs, where).steps.find((s) => s.name === step_).conclusion = 'skipped';
    await refused({ jobs }, /Node 22\.0\.0": step "TypeORM 0\.3\.31" skipped/);
  });

  it('refuses a run of another commit, event, branch, workflow or repository', async () => {
    for (const over of [
      { head_sha: 'b'.repeat(40) }, { event: 'workflow_dispatch' }, { event: 'pull_request' }, { head_branch: 'main' }, { head_branch: 'candidate/0.1.0-alpha.3' },
      { path: '.github/workflows/other.yml' }, { repository: { full_name: 'x/r' } }, { head_repository: { full_name: 'fork/r' } }, { head_repository: null },
    ]) await refused({ runs: [run(over)] }, /^no CI run of ci\.yml for the push of a{40} to candidate/);
    await refused({ runs: [] }, /^no CI run/);
  });

  it('refuses a run that failed, was cancelled, was skipped or has not ended, also after an earlier success', async () => {
    for (const conclusion of ['failure', 'cancelled', 'skipped', 'timed_out', 'neutral', 'action_required']) {
      await refused({ runs: [run({ conclusion })] }, /^the latest CI run 7 /);
      await refused({ runs: [run({ id: 6, run_number: 60 }), run({ conclusion })] }, /^the latest CI run 7 /);
    }
    await refused({ runs: [run({ status: 'in_progress', conclusion: null })] }, /is in_progress, without a conclusion/);
    assert.deepEqual(await check({ runs: [run({ id: 6, run_number: 60, conclusion: 'failure' }), run()] }), [], 'a later full success counts');
  });

  it('refuses a successful run in which any required job is missing, skipped, cancelled or failed', async () => {
    for (const name of Object.keys(CI_JOBS)) {
      await refused({ jobs: jobsOf().filter((j) => j.name !== name) }, /: missing$/);
      for (const conclusion of ['skipped', 'cancelled', 'failure', 'neutral', null]) {
        const jobs = jobsOf();
        Object.assign(job(jobs, name), { conclusion, steps: [] });
        await refused({ jobs }, /: (?:skipped|cancelled|failure|neutral|completed)$/);
      }
    }
    await refused({ jobs: [] }, /: missing$/);
    await refused({ jobs: [...jobsOf(), jobsOf()[0]] }, /found more than once/);
    for (const over of [{ head_sha: 'b'.repeat(40) }, { run_id: 8 }]) {
      const jobs = jobsOf();
      Object.assign(jobs[0], over);
      await refused({ jobs }, /belongs to another run or commit/);
    }
  });

  it('refuses a successful job in which any required step, the dependency and privacy gates included, is missing or did not succeed', async () => {
    for (const [name, required] of Object.entries(CI_JOBS)) {
      assert.ok(required.length, name);
      for (const s of required) {
        const without = jobsOf();
        job(without, name).steps = job(without, name).steps.filter((x) => x.name !== s);
        await refused({ jobs: without }, /step ".*" missing$/);
        for (const conclusion of ['skipped', 'cancelled', 'failure', null]) {
          const jobs = jobsOf();
          job(jobs, name).steps.find((x) => x.name === s).conclusion = conclusion;
          await refused({ jobs }, /step ".*" (?:skipped|cancelled|failure|without a conclusion)$/);
        }
      }
    }
    for (const s of ['Dependency security gate', 'Pinned privacy scanners (by digest)']) for (const n of ['22', '24']) assert.ok(CI_JOBS[`Linux · Node ${n}`].includes(s));
    const jobs = jobsOf();
    jobs[0].steps.push(step('A step nobody declared', 'skipped'));
    await refused({ jobs }, /step "A step nobody declared" skipped/);
    delete jobs[1].steps;
    assert.ok((await check({ jobs })).length > 1);
  });

  it('refuses an answer that is an error, incomplete or no list', async () => {
    for (const over of [{ status: [403, 200] }, { status: [200, 500] }, { runBody: {} }, { jobBody: { total_count: 0 } }, { jobBody: { jobs: jobsOf() } }, { jobBody: { total_count: 101, jobs: jobsOf() } }]) {
      await assert.rejects(check(over), (e) => e.code === 'ci-status');
    }
  });
});

describe('tarballs', () => {
  it('reads an npm-packed tarball of a workspace package, including its manifest', () => {
    const dir = join(workDir, 'pack');
    mkdirSync(dir, { recursive: true });
    const out = execFileSync(process.execPath, [npmCli(), 'pack', join(repo, 'packages', 'pg'), '--pack-destination', dir, '--json', '--ignore-scripts'], { encoding: 'utf8', env: { ...process.env, npm_config_loglevel: 'silent' } });
    const listed = JSON.parse(out.slice(out.indexOf('['))).at(-1);
    const bytes = readFileSync(join(dir, listed.filename.replace(/^@/, '').replace('/', '-')));
    assert.deepEqual([...readTarball(bytes).keys()].map((p) => p.replace(/^package\//, '')).sort(), listed.files.map((f) => f.path).sort());
    const manifest = tarballManifest(bytes);
    assert.equal(manifest.name, '@sqlorbit/pg');
    const state = releaseState(repo);
    assert.equal(manifest.private === true, state.phase === 'preparation', 'the real packages are private until the release commit');
    assert.equal(manifest.version, state.version);
  });

  it('identifies equal content in differently compressed tarballs', () => {
    const files = { 'package/package.json': '{"name":"x","version":"1.0.0"}', 'package/index.js': 'module.exports = 1;\n' };
    assert.equal(contentDigest(makeTarball(files, { level: 1 })), contentDigest(makeTarball(files, { level: 9 })));
    assert.notEqual(contentDigest(makeTarball(files)), contentDigest(makeTarball({ ...files, 'package/index.js': 'module.exports = 2;\n' })));
  });
});

describe('a release against the mock registry', () => {
  it('publishes all 13 in dependency order under alpha, each exactly once', async () => {
    const { mock, fixture, release } = await setup();
    try {
      const report = await release();
      assert.equal(report.complete, true);
      assert.deepEqual(statuses(report), Array(13).fill('published'));
      assert.deepEqual(mock.requests.filter((r) => r.method === 'PUT').map((r) => r.name), fixture.order);
      for (const name of fixture.order) assert.equal(mock.tags(name).alpha, VERSION);
      assert.equal(report.warnings.length, 13, 'npm pointing latest at a first publication is reported');
      assert.match(report.warnings[0], /latest/);
    } finally {
      await mock.close();
    }
  });

  it('reports nothing about latest when the registry leaves it unset', async () => {
    const { mock, release } = await setup({ latestOnFirstPublish: false });
    try {
      const report = await release();
      assert.equal(report.complete, true);
      assert.deepEqual(report.warnings, []);
    } finally {
      await mock.close();
    }
  });

  it('a dry run reads the registry and publishes nothing', async () => {
    const { mock, release } = await setup();
    try {
      const report = await release({ publisher: null });
      assert.deepEqual(statuses(report), Array(13).fill('would-publish'));
      assert.equal(mock.puts(), 0);
    } finally {
      await mock.close();
    }
  });

  it('stops at a package that keeps failing, and never publishes the packages after it', async () => {
    const { mock, fixture, release } = await setup();
    const drizzle = fixture.order.find((n) => n.endsWith('/drizzle'));
    mock.inject('PUT', drizzle, 'status', { times: 99, status: 503 });
    try {
      const report = await release();
      const at = fixture.order.indexOf(drizzle);
      assert.equal(report.complete, false);
      assert.equal(report.stoppedAt, drizzle);
      assert.deepEqual(statuses(report), [...Array(at).fill('published'), 'publish-failed', ...Array(12 - at).fill('not-attempted')]);
      assert.equal(mock.puts(drizzle), 2, 'one retry of a transient failure');
      for (const name of fixture.order.slice(at)) assert.equal(mock.has(name, VERSION), false, `${name} must not be published`);
    } finally {
      await mock.close();
    }
  });

  it('a rerun completes an interrupted release without republishing anything', async () => {
    const { mock, fixture, release } = await setup();
    const prisma = fixture.order.find((n) => n.endsWith('/prisma'));
    mock.inject('PUT', prisma, 'status', { times: 99, status: 500 });
    try {
      assert.equal((await release()).stoppedAt, prisma);
      const putsBefore = new Map(fixture.order.map((name) => [name, mock.puts(name)]));
      mock.clearFaults();
      const report = await release();
      const at = fixture.order.indexOf(prisma);
      assert.equal(report.complete, true);
      assert.deepEqual(statuses(report), [...Array(at).fill('already-published'), ...Array(13 - at).fill('published')]);
      for (const name of fixture.order.slice(0, at)) assert.equal(mock.puts(name), putsBefore.get(name), `${name} was published again`);
    } finally {
      await mock.close();
    }
  });

  it('retries transient registry reads and a transient publish failure', async () => {
    const { mock, fixture, release } = await setup();
    const [core, dashboard, http] = fixture.order;
    mock.inject('GET', core, 'status', { times: 2, status: 503 });
    mock.inject('GET', dashboard, 'drop');
    mock.inject('PUT', http, 'status', { times: 1, status: 502 });
    mock.inject('GET', fixture.order[3], 'status', { times: 1, status: 429 });
    try {
      const report = await release();
      assert.equal(report.complete, true);
      assert.equal(report.results.find((r) => r.name === http).attempts, 2);
      assert.equal(mock.has(http, VERSION), true);
    } finally {
      await mock.close();
    }
  });

  it('recognizes a publish whose response was lost, without publishing twice', async () => {
    const { mock, fixture, release } = await setup();
    const [, , , fourth, fifth] = fixture.order;
    mock.inject('PUT', fourth, 'accept-then-fail');
    mock.inject('PUT', fifth, 'accept-then-drop');
    try {
      const report = await release();
      assert.equal(report.complete, true);
      for (const name of [fourth, fifth]) {
        const r = report.results.find((x) => x.name === name);
        assert.equal(r.status, 'published');
        assert.match(r.detail, /npm reported/);
        assert.equal(mock.puts(name), 1);
      }
    } finally {
      await mock.close();
    }
  });

  it('waits for a version to become visible after publishing', async () => {
    const { mock, fixture, release } = await setup();
    mock.hideAfterPublish(fixture.order[2], 3);
    try {
      const report = await release();
      assert.equal(report.complete, true);
      assert.equal(mock.puts(fixture.order[2]), 1);
    } finally {
      await mock.close();
    }
  });

  it('a version that never appears stops the release', async () => {
    const { mock, fixture, release } = await setup();
    mock.hideAfterPublish(fixture.order[0], 1_000);
    try {
      const report = await release({ visibilityPolls: 3 });
      assert.equal(report.results[0].status, 'not-visible');
      assert.equal(report.stoppedAt, fixture.order[0]);
    } finally {
      await mock.close();
    }
  });

  it('refuses to continue when the version exists with different content', async () => {
    const { mock, fixture, release } = await setup();
    const core = fixture.order[0];
    mock.seed(core, VERSION, makeTarball({ 'package/package.json': JSON.stringify({ name: core, version: VERSION }), 'package/index.js': 'tampered\n' }), { alpha: VERSION });
    try {
      const report = await release();
      assert.equal(report.results[0].status, 'immutable-conflict');
      assert.match(report.results[0].detail, /next version/);
      assert.equal(mock.puts(), 0);
    } finally {
      await mock.close();
    }
  });

  it('accepts an existing version with the same files in a different tarball', async () => {
    const { mock, fixture, release } = await setup();
    const core = fixture.items[0];
    mock.seed(core.name, VERSION, makeTarball(Object.fromEntries(readTarball(core.bytes)), { level: 1 }), { alpha: VERSION });
    try {
      const report = await release();
      assert.equal(report.results[0].status, 'already-published');
      assert.equal(report.results[0].detail, 'same content');
      assert.equal(report.complete, true);
      assert.equal(mock.puts(core.name), 0);
    } finally {
      await mock.close();
    }
  });

  it('stops when an existing version does not carry the alpha tag', async () => {
    const { mock, fixture, release } = await setup();
    mock.seed(fixture.items[0].name, VERSION, fixture.items[0].bytes, { alpha: '0.1.0-alpha.0' });
    try {
      const report = await release();
      assert.equal(report.results[0].status, 'tag-mismatch');
      assert.equal(mock.puts(), 0);
    } finally {
      await mock.close();
    }
  });

  it('stops when a publish moves an existing latest tag', async () => {
    const { mock, fixture, release } = await setup({ forceLatest: true });
    const core = fixture.items[0].name;
    mock.seed(core, '0.0.1', makeTarball({ 'package/package.json': JSON.stringify({ name: core, version: '0.0.1' }) }), { latest: '0.0.1' });
    try {
      const report = await release();
      assert.equal(report.results[0].status, 'unexpected-latest');
      assert.match(report.results[0].detail, /latest changed from 0\.0\.1/);
      assert.equal(report.results[1].status, 'not-attempted');
    } finally {
      await mock.close();
    }
  });

  it('does not retry a registry refusal (401) and stops at once', async () => {
    const { mock, fixture, release } = await setup();
    mock.inject('GET', fixture.order[0], 'status', { times: 99, status: 401 });
    try {
      const report = await release();
      assert.equal(report.results[0].status, 'error');
      assert.equal(mock.requests.filter((r) => r.method === 'GET').length, 1);
      assert.equal(mock.puts(), 0);
    } finally {
      await mock.close();
    }
  });

  it('gives up on a registry that stays unavailable', async () => {
    const { mock, fixture, release } = await setup();
    mock.inject('GET', fixture.order[0], 'status', { times: 99, status: 503 });
    try {
      const report = await release({ readAttempts: 3 });
      assert.equal(report.stoppedAt, fixture.order[0]);
      assert.equal(mock.requests.filter((r) => r.method === 'GET').length, 3);
      assert.equal(mock.puts(), 0);
    } finally {
      await mock.close();
    }
  });

  it('refuses a private package and an invalid release before any request', async () => {
    const mock = await startMockRegistry({ token: TOKEN });
    const fixture = fixtureRelease(repo, join(workDir, 'private'), { version: VERSION, mutate: (m) => (m.private = true) });
    try {
      const report = await runRelease({ items: fixture.items, version: VERSION, tag: 'alpha', registry: httpRegistry(mock.base), publisher: fetchPublisher(mock.base, TOKEN), wait: noWait });
      assert.equal(report.results[0].status, 'private-package');
      await assert.rejects(runRelease({ items: fixture.items, version: VERSION, tag: 'latest', registry: httpRegistry(mock.base), wait: noWait }), (e) => e instanceof ReleaseError && e.code === 'invalid-release');
      assert.equal(mock.requests.length, 0);
    } finally {
      await mock.close();
    }
  });

  it('refuses a publish token the registry does not accept', async () => {
    const { mock, fixture } = await setup();
    try {
      const report = await runRelease({ items: fixture.items, version: VERSION, tag: 'alpha', registry: httpRegistry(mock.base), publisher: fetchPublisher(mock.base, 'wrong-token'), wait: noWait });
      assert.equal(report.results[0].status, 'publish-failed');
      assert.equal(mock.puts(fixture.order[0]), 1, 'a 401 is not retried');
      assert.equal(mock.has(fixture.order[0], VERSION), false);
    } finally {
      await mock.close();
    }
  });
});

// A test of its own, not a file-level before(): as a hook, its failure cancelled every test of this file (E3-05, R2-05).
describe('the real workspace', () => {
  it('is in a consistent release state', () => {
    // The real packages are in lockstep, all public or all private; a partial change fails here (tests/support/release-state.mjs).
    assert.deepEqual(releaseState(repo).problems, []);
  });
});

describe('gitRepository(): files read in one step are the files Git gives one by one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sqlorbit-git-reader-'));
  after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.autocrlf=false', '-c', 'commit.gpgsign=false', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const one = (sha, path) => {
    const r = spawnSync('git', ['-C', dir, 'cat-file', 'blob', `${sha}:${path}`], { maxBuffer: 1024 * 1024 * 32 });
    return r.status === 0 ? r.stdout : null;
  };
  const write = (path, content) => {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), content);
  };

  it('the same bytes, and null for the same names, in every commit; a changed file is never answered from an earlier commit', () => {
    git('init', '-q');
    for (const [path, content] of [['a/b/x.txt', 'hi'], ['empty', ''], ['bin', Buffer.from([0, 10, 13, 255, 10])], ['same', 'hi'], ['sp ace é.txt', 'u'], ['..odd', 'o'], ['.env.example', 'e']]) write(path, content);
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
    const first = git('rev-parse', 'HEAD');
    write('same', 'changed');
    git('commit', '-q', '-a', '-m', 'two');
    const second = git('rev-parse', 'HEAD');
    const g = gitRepository(dir);
    const paths = ['a/b/x.txt', 'empty', 'bin', 'same', 'sp ace é.txt', '..odd', '.env.example', 'a', 'a/', '', './same', 'a//b/x.txt', 'a/./b/x.txt', 'a/../same', '../same', '/same', 'SAME', 'missing', 'same/x', '.', '..'];
    for (const sha of [first, second, first.slice(0, 10), 'HEAD', '0'.repeat(40)]) {
      for (const path of paths) assert.deepEqual(g.blob(sha, path), one(sha, path), `${sha}:${path}`);
    }
    assert.equal(g.blob(first, 'same').toString(), 'hi');
    assert.equal(g.blob(second, 'same').toString(), 'changed');
  });

  it('a caller cannot change what the next caller reads', () => {
    const head = git('rev-parse', 'HEAD');
    const g = gitRepository(dir);
    g.blob(head, 'same').fill(0);
    assert.equal(g.blob(head, 'same').toString(), 'changed');
  });

  it('a commit larger than the limit is read file by file, with the same answers', () => {
    write('large', Buffer.alloc(9 * 1024 * 1024, 'x'));
    git('add', '-A');
    git('commit', '-q', '-m', 'large');
    const head = git('rev-parse', 'HEAD');
    const g = gitRepository(dir);
    assert.equal(g.blob(head, 'large').length, 9 * 1024 * 1024);
    assert.equal(g.blob(head, 'same').toString(), 'changed');
    assert.equal(g.blob(head, 'missing'), null);
  });

  it('ancestors are told apart, and a moved branch is followed', () => {
    const g = gitRepository(dir);
    const [head, parent] = [git('rev-parse', 'HEAD'), git('rev-parse', 'HEAD~1')];
    assert.equal(g.isAncestor(head, parent), false);
    assert.equal(g.isAncestor(parent, head), true);
    const branch = git('symbolic-ref', '--short', 'HEAD');
    assert.equal(g.lastChange(branch, 'same'), parent);
    write('same', 'again');
    git('commit', '-q', '-a', '-m', 'three');
    assert.equal(g.lastChange(branch, 'same'), git('rev-parse', 'HEAD'));
  });
});
