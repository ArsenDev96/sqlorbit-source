/**
 * The release scripts against a disposable registry on 127.0.0.1: publish order, partial failures,
 * restarts, retries, immutable versions, dist-tags and registry errors. Nothing here can publish to
 * npm: the registry is the mock, and the packages are fixtures under `@sqlorbit-fixture`.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ReleaseError, ciSucceeded, contentDigest, describe as describePackages, gateStatus, httpRegistry, loadWorkspace, lockstepProblems,
  publishOrder, readTarball, releaseProblems, runRelease, tarballManifest,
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

  it('allows only X.Y.Z-alpha.N under the alpha tag', () => {
    assert.deepEqual(releaseProblems({ version: VERSION, tag: 'alpha' }), []);
    assert.equal(releaseProblems({ version: VERSION, tag: 'latest' }).length, 1);
    assert.equal(releaseProblems({ version: '0.1.0', tag: 'alpha' }).length, 1);
    assert.equal(releaseProblems({ version: '0.1.0-beta.1', tag: 'alpha' }).length, 1);
  });
});

describe('release gates', () => {
  it('passes only a complete table with every gate met', () => {
    const row = (g, status) => `| ${g} | **Item** | criterion | ${status} |`;
    const met = Array.from({ length: 13 }, (_, i) => row(`G${i + 1}`, '**Resolved** (date)'));
    assert.deepEqual(gateStatus(met.join('\n')).filter((g) => g.state !== 'met' && g.state !== 'ci'), []);
    assert.deepEqual(gateStatus(met.filter((l) => !l.includes('| G7 |')).join('\n')).filter((g) => g.state === 'missing').map((g) => g.gate), ['G7']);
    assert.deepEqual(gateStatus(met.map((l) => (l.includes('| G5 |') ? row('G5', '**Open**') : l)).join('\n')).filter((g) => g.state === 'open').map((g) => g.gate), ['G5']);
  });

  it('a gate listed twice is open, whichever row comes last: a second row cannot override the first', () => {
    const row = (g, status) => `| ${g} | **Item** | criterion | ${status} |`;
    const met = Array.from({ length: 13 }, (_, i) => row(`G${i + 1}`, '**Resolved** (date)'));
    for (const extra of [row('G1', '**Open**'), row('G1', '**Closed** (again)')]) {
      for (const rows of [[...met, extra], [extra, ...met]]) {
        const g1 = gateStatus(rows.join('\n'))[0];
        assert.deepEqual([g1.state, g1.status], ['open', 'listed 2 times; exactly one row is allowed']);
      }
    }
    assert.equal(gateStatus([...met, row('G13', 'x')].join('\n'))[12].state, 'open', 'G13 too');
  });

  it('the transition from open to met: each gate legitimately closed in turn leaves the table well formed', () => {
    const row = (g, status) => `| ${g} | **Item** | criterion | ${status} |`;
    const open = Array.from({ length: 13 }, (_, i) => row(`G${i + 1}`, '**Open.**'));
    for (let k = 0; k <= 12; k++) {
      const rows = open.map((l, i) => (i < k ? row(`G${i + 1}`, '**Closed** (synthetic)') : l));
      const gates = gateStatus(rows.join('\n'));
      assert.equal(gates.filter((g) => g.state === 'met').length, k);
      assert.equal(gates.filter((g) => g.state === 'open').length, 12 - k);
      assert.equal(gates.filter((g) => g.state === 'missing').length, 0);
    }
  });

  it('G13 needs a successful CI run for exactly the commit', async () => {
    const sha = 'a'.repeat(40);
    const api = (status, runs) => async () => ({ ok: status === 200, status, json: async () => ({ workflow_runs: runs }) });
    assert.equal(await ciSucceeded({ repository: 'o/r', sha, token: 't', fetch: api(200, [{ head_sha: sha, conclusion: 'success' }]) }), true);
    assert.equal(await ciSucceeded({ repository: 'o/r', sha, token: 't', fetch: api(200, [{ head_sha: 'b'.repeat(40), conclusion: 'success' }]) }), false);
    assert.equal(await ciSucceeded({ repository: 'o/r', sha, token: 't', fetch: api(200, []) }), false);
    await assert.rejects(ciSucceeded({ repository: 'o/r', sha, token: 't', fetch: api(403, []) }), (e) => e.code === 'ci-status');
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

before(() => {
  // The real packages stay private until the release commit, which makes all 13 public together with the EBSA-001
  // approval manifest; a partial or unapproved change fails here (tests/support/release-state.mjs).
  assert.deepEqual(releaseState(repo).problems, []);
});
