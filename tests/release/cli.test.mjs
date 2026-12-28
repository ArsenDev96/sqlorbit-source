/**
 * scripts/release/release.mjs as the workflow runs it: its refusals, the real workspace packages
 * (packed, and refused while they are private), and the npm CLI publishing fixture packages to the
 * disposable registry on 127.0.0.1 with an isolated npm configuration. No request reaches npmjs.org.
 *
 * The script's own checkout decides its path. A commit that carries release-binding/binding.json is the public
 * release repository of a split release (scripts/release/snapshot.mjs): there `publish --execute` verifies that owner-signed
 * binding before anything else, in every mode, test mode included (release.mjs; A2 rules 7 and 10). The refusals and
 * fixture publications below test the single-repository path, so in such a checkout they run the same committed
 * scripts from a disposable clone of HEAD with the binding removed, and the real checkout's binding refusal is asserted
 * on its own. The private repository's commits carry no binding: there both are the real checkout, as before.
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe as describePackages, loadWorkspace, publishOrder } from '../../scripts/release/lib.mjs';
import { FIXTURE_SCOPE, fixtureRelease, isolatedNpmEnv, startMockRegistry } from './helpers.mjs';
import { releaseState } from '../support/release-state.mjs';
import { BINDING_DIR, BINDING_PATH } from '../../scripts/release/snapshot.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const VERSION = '0.1.0-alpha.1';
const TOKEN = `fixture-${process.pid}`;
const workDir = mkdtempSync(join(tmpdir(), 'sqlorbit-release-cli-'));
after(() => rmSync(workDir, { recursive: true, force: true }));

/** A checkout the release script runs from: its directory, its script and its HEAD. */
const checkoutOf = (dir) => ({ dir, script: join(dir, 'scripts', 'release', 'release.mjs'), head: execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() });
/**
 * Git is read on first use, never while this file loads: a checkout without Git metadata then fails the test that names
 * it and every test that needs a commit, instead of aborting the file and hiding all of them (E3-05, R2-05).
 */
const once = (read) => {
  let value;
  return () => (value ??= read());
};
const real = once(() => checkoutOf(repo));
/** Whether HEAD carries the release binding, as release.mjs decides it: from the commit, not the working tree. */
const carriesBinding = once(() => {
  real(); // missing Git metadata is a failure here, never read as "no binding"
  try {
    execFileSync('git', ['-C', repo, 'cat-file', '-e', `HEAD:${BINDING_PATH}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
});
/** A disposable clone of HEAD whose one new commit removes the binding; Git isolated from the user's configuration. */
function bindingFreeClone() {
  const dir = join(workDir, 'single-repository');
  const config = join(workDir, 'gitconfig');
  writeFileSync(config, '');
  const env = {
    ...process.env, GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@example.invalid',
    GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@example.invalid',
  };
  const git = (...a) => execFileSync('git', a, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  git('clone', '-q', '--no-hardlinks', repo, dir);
  git('-C', dir, 'rm', '-r', '-q', BINDING_DIR);
  git('-C', dir, 'commit', '-q', '-m', 'test fixture: HEAD without the release binding');
  return dir;
}
/** Where the single-repository path is tested: the real checkout, or a binding-free clone of it. */
const single = once(() => (carriesBinding() ? checkoutOf(bindingFreeClone()) : real()));

/** The environment of a run outside GitHub Actions, without any npm or OIDC credentials. */
const plainEnv = () => {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(npm_|NPM_|NODE_AUTH_TOKEN$|ACTIONS_|GITHUB_|SQLORBIT_)/i.test(k)) env[k] = v;
  return env;
};
/** Asynchronous, so the mock registry in this process keeps answering while the script runs. */
const run = (checkout, args, env) =>
  new Promise((done) => {
    const child = spawn(process.execPath, [checkout.script, ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('close', (status) => done({ status, out }));
  });
const publishArgs = (checkout, fixture, extra = []) => ['publish', '--manifest', fixture.manifestPath, '--manifest-sha256', fixture.manifestSha256, '--version', VERSION, '--tag', 'alpha', '--commit', checkout.head, ...extra];

describe('the checkout under test', () => {
  it('has Git metadata: HEAD names a commit', () => {
    assert.match(real().head, /^[0-9a-f]{40}$/);
  });
});

describe('refusals', () => {
  const refusals = once(() => fixtureRelease(repo, join(workDir, 'refusals'), { version: VERSION, commit: single().head }));

  // Step 284: the test '--execute outside GitHub Actions, without OIDC, from a private repository: refused' asserts the
  // full authorization check's own refusal, so it runs where that check is: tests/release/cli.private.test.mjs. This one runs
  // in every checkout and names the refusal each one must give.
  it('--execute outside GitHub Actions, without OIDC: refused, and the authorization check refuses whether or not the checkout holds it', async () => {
    const r = await run(single(), publishArgs(single(), refusals(), ['--execute']), plainEnv());
    assert.equal(r.status, 1);
    assert.match(r.out, /not-authorized: publishing refused: GitHub Actions; an OIDC token \(id-token: write\); a public repository/);
    // The private repository: the check runs and refuses without the owner's keys (plainEnv drops SQLORBIT_*). The public
    // snapshot: the check is not there (Step 283, O-4), and its absence refuses; nothing passes by default.
    if (existsSync(join(single().dir, 'scripts', 'release', 'authorization.private.mjs'))) assert.match(r.out, /release policy: the owner's signing keys are not configured/);
    else assert.match(r.out, /release policy: the full authorization check is not available in this checkout \(ERR_MODULE_NOT_FOUND\); nothing can be authorized here/);
  });

  // The public release repository: from this checkout, the same command is refused first by the verification of the
  // owner-signed binding it carries (B1: plainEnv drops SQLORBIT_EBSA_OWNER_SIGNERS), test mode included, before any
  // registry is chosen or contacted. In the private repository no commit carries a binding, and the test above ran here.
  it('--execute in a checkout that carries a release binding: refused by the binding verification first, in every mode', async () => {
    if (!carriesBinding()) return assert.equal(single(), real());
    const own = fixtureRelease(repo, join(workDir, 'own'), { version: VERSION, commit: real().head });
    for (const env of [plainEnv(), { ...plainEnv(), SQLORBIT_RELEASE_TEST: '1' }]) {
      const r = await run(real(), publishArgs(real(), own, ['--execute', '--registry', 'https://registry.npmjs.org/']), env);
      assert.equal(r.status, 1);
      assert.match(r.out, /release publish: not-authorized: publishing refused: [^\n]*release binding B1: [^\n]*no allowed signers configured/);
      assert.doesNotMatch(r.out, /release publish: registry:/);
    }
  });

  it('only npm\'s registry, or a loopback registry in test mode', async () => {
    let r = await run(single(), publishArgs(single(), refusals(), ['--registry', 'http://127.0.0.1:9/']), plainEnv());
    assert.match(r.out, /registry: only https:\/\/registry\.npmjs\.org\/ is allowed/);
    r = await run(single(), publishArgs(single(), refusals(), ['--registry', 'https://registry.npmjs.org/', '--execute']), { ...plainEnv(), SQLORBIT_RELEASE_TEST: '1' });
    assert.match(r.out, /registry: test mode only allows a loopback registry/);
    r = await run(single(), publishArgs(single(), refusals(), ['--registry', 'https://registry.example.com/']), { ...plainEnv(), SQLORBIT_RELEASE_TEST: '1' });
    assert.equal(r.status, 1);
  });

  it('a release manifest that differs from the build job\'s digest: refused', async () => {
    const args = publishArgs(single(), refusals(), ['--registry', 'http://127.0.0.1:9/']);
    args[args.indexOf('--manifest-sha256') + 1] = '0'.repeat(64);
    const r = await run(single(), args, { ...plainEnv(), SQLORBIT_RELEASE_TEST: '1' });
    assert.match(r.out, /does not match the digest the build job reported/);
  });

  it('a tarball changed after the build: refused', async () => {
    const copy = fixtureRelease(repo, join(workDir, 'changed'), { version: VERSION, commit: single().head });
    const manifest = JSON.parse(readFileSync(copy.manifestPath, 'utf8'));
    writeFileSync(join(dirname(copy.manifestPath), manifest.packages[3].file), 'not the built tarball');
    const r = await run(single(), ['publish', '--manifest', copy.manifestPath, '--version', VERSION, '--tag', 'alpha', '--commit', single().head, '--registry', 'http://127.0.0.1:9/'], { ...plainEnv(), SQLORBIT_RELEASE_TEST: '1' });
    assert.match(r.out, /does not match its recorded sha256/);
  });

  it('latest, a release version or another commit: refused', async () => {
    for (const [flag, value, message] of [['--tag', 'latest', /dist-tag latest is not "alpha"/], ['--version', '0.1.0', /dist-tag alpha is not "latest"/], ['--commit', 'f'.repeat(40), /built from/]]) {
      const args = publishArgs(single(), refusals(), ['--registry', 'http://127.0.0.1:9/']);
      args[args.indexOf(flag) + 1] = value;
      assert.match((await run(single(), args, { ...plainEnv(), SQLORBIT_RELEASE_TEST: '1' })).out, message);
    }
  });
});

describe('the real workspace packages', () => {
  it('pack in dependency order with a verifiable manifest; a dry run refuses them while they are private and never publishes', async () => {
    const state = releaseState(repo);
    assert.deepEqual(state.problems, []);
    const out = join(workDir, 'real');
    const packed = await run(real(), ['pack', '--out', out, '--commit', real().head], plainEnv());
    assert.equal(packed.status, 0, packed.out);
    const manifest = JSON.parse(readFileSync(join(out, 'release-manifest.json'), 'utf8'));
    assert.deepEqual(manifest.packages.map((p) => p.name), publishOrder(describePackages(loadWorkspace(repo))));
    assert.equal(manifest.version, state.version);
    const digest = /release-manifest\.json sha256 ([0-9a-f]{64})/.exec(packed.out)[1];

    // A dry run (no --execute) against the loopback mock: in preparation the first package is refused as private;
    // in the release commit the dry run completes. Either way nothing is sent.
    const mock = await startMockRegistry({ token: TOKEN });
    try {
      const r = await run(real(), ['publish', '--manifest', join(out, 'release-manifest.json'), '--manifest-sha256', digest, '--version', state.version, '--tag', 'alpha', '--commit', real().head, '--registry', mock.base], { ...plainEnv(), SQLORBIT_RELEASE_TEST: '1' });
      if (state.phase === 'preparation') {
        assert.equal(r.status, 1);
        assert.match(r.out, /@sqlorbit\/core: private-package/);
        assert.match(r.out, /12 not-attempted/);
      } else {
        assert.equal(r.status, 0, r.out);
        assert.match(r.out, /^dry run: /m);
        assert.doesNotMatch(r.out, /private-package/);
      }
      assert.equal(mock.puts(), 0);
    } finally {
      await mock.close();
    }
  });
});

describe('the npm CLI against the disposable registry', () => {
  const publishWithNpm = (mock, fixture, dir) => run(single(), publishArgs(single(), fixture, ['--registry', mock.base, '--execute', '--report', join(dir, 'report.json')]), isolatedNpmEnv(dir, mock, TOKEN));

  it('publishes 13 fixture packages under alpha in order; a rerun publishes nothing', async () => {
    const dir = join(workDir, 'npm-full');
    const fixture = fixtureRelease(repo, dir, { version: VERSION, commit: single().head });
    const mock = await startMockRegistry({ token: TOKEN });
    try {
      const first = await publishWithNpm(mock, fixture, dir);
      assert.equal(first.status, 0, first.out);
      assert.match(first.out, /release: 13 published; complete/);
      assert.deepEqual(mock.requests.filter((r) => r.method === 'PUT').map((r) => r.name), fixture.order);
      for (const name of fixture.order) {
        assert.ok(name.startsWith(`${FIXTURE_SCOPE}/`));
        assert.equal(mock.tags(name).alpha, VERSION);
      }
      const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
      assert.equal(report.complete, true);
      assert.equal(report.registry, mock.base);

      const again = await publishWithNpm(mock, fixture, dir);
      assert.equal(again.status, 0, again.out);
      assert.match(again.out, /release: 13 already-published; complete/);
      assert.equal(mock.puts(), 13, 'nothing is published twice');
    } finally {
      await mock.close();
    }
  });

  it('an interrupted release stops before the failing package\'s dependents and completes on a rerun', async () => {
    const dir = join(workDir, 'npm-partial');
    const fixture = fixtureRelease(repo, dir, { version: VERSION, commit: single().head });
    const mock = await startMockRegistry({ token: TOKEN });
    const pg = `${FIXTURE_SCOPE}/pg`;
    mock.inject('PUT', pg, 'status', { times: 99, status: 503 });
    try {
      const first = await publishWithNpm(mock, fixture, dir);
      assert.equal(first.status, 1);
      assert.match(first.out, new RegExp(`${pg}: publish-failed`));
      const at = fixture.order.indexOf(pg);
      for (const name of fixture.order.slice(at)) assert.equal(mock.has(name, VERSION), false, `${name} published after the failure`);
      assert.equal(mock.has(`${FIXTURE_SCOPE}/drizzle`, VERSION), false);

      mock.clearFaults();
      const putsBefore = mock.puts();
      const second = await publishWithNpm(mock, fixture, dir);
      assert.equal(second.status, 0, second.out);
      assert.match(second.out, new RegExp(`release: ${at} already-published, ${13 - at} published; complete`));
      assert.equal(mock.puts() - putsBefore, 13 - at);
    } finally {
      await mock.close();
    }
  });
});
