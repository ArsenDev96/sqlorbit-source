/**
 * Guards the GitHub Actions configuration (release gate G3): actions pinned to verified commit SHAs,
 * no persisted checkout token, no trigger that hands repository permissions to untrusted pull
 * requests, and a release workflow whose publish job is disabled (or enabled on main only, RELEASING.md
 * section 7) and is the only job with an OIDC token. The self-hosted workflows run on the owner's
 * Linux runner on a push to the trusted branches of this repository only, read-only and never in
 * parallel. The workflows follow one layout, so they are checked as text (no YAML parser is installed).
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { PUBLISH_CONDITIONS } from '../support/release-state.mjs';
import { CI_CONDITIONAL_STEPS, CI_JOBS } from '../../scripts/release/lib.mjs';
import { usesSelfHostedRunner } from '../../scripts/release/snapshot.mjs';
import { SELF_HOSTED, jobs, permissionsOf, steps, workflows } from './workflow-text.mjs';

const release = workflows['release.yml'];

/**
 * The only actions allowed, each at a commit verified on 2026-11-01: the tag resolves to this commit
 * (`git ls-remote`) and GitHub reports the commit's signature as valid. Update both together.
 */
const PINS = {
  'actions/checkout': ['3d3c42e5aac5ba805825da76410c181273ba90b1', 'v7.0.1'],
  'actions/setup-node': ['949feb2413d6458794dcd2491c4babbbce0c15c1', 'v7.1.0'],
  'actions/upload-artifact': ['cf430e030ddbb5b0abf93d22962f4752f3646cd9', 'v7.0.2'],
  'actions/download-artifact': ['9000827ccba6bdab643e8b6fd33ac0654aef8333', 'v8.0.2'],
};

describe('GitHub Actions: every workflow', () => {
  it('pins each action to its verified commit SHA, with the version as a comment', () => {
    for (const [file, text] of Object.entries(workflows)) {
      for (const [, action, ref, comment] of text.matchAll(/uses: ([^@\s]+)@(\S+)(?: # (\S+))?/g)) {
        assert.ok(PINS[action], `${file}: ${action} is not an allowed action`);
        assert.equal(ref, PINS[action][0], `${file}: ${action} must be pinned to ${PINS[action][0]}`);
        assert.equal(comment, PINS[action][1], `${file}: ${action} pin must be commented with ${PINS[action][1]}`);
      }
    }
  });

  it('checks out without persisting the token', () => {
    for (const [file, text] of Object.entries(workflows)) {
      const checkouts = steps(text).filter((s) => s.includes('uses: actions/checkout@'));
      assert.ok(checkouts.length > 0);
      for (const s of checkouts) assert.match(s, /\n +persist-credentials: false\n?/, `${file}: a checkout persists its token`);
    }
  });

  it('has no trigger that runs with the base repository\'s permissions for an untrusted pull request', () => {
    for (const [file, text] of Object.entries(workflows)) {
      assert.doesNotMatch(text, /pull_request_target|workflow_run/, file);
    }
  });

  it('CI runs once per release, on the exact public commit, and costs nothing in a private repository', () => {
    const ci = workflows['ci.yml'];
    assert.match(ci, /\non:\n {2}push:\n {4}branches: \['candidate\/\*\*'\]\n {2}pull_request:\n {2}workflow_dispatch:\n/);
    for (const [id, block] of Object.entries(jobs(ci))) {
      assert.match(block, /\n {4}if: \$\{\{ !github\.event\.repository\.private \|\| github\.event_name == 'workflow_dispatch' \}\}\n {4}runs-on: /, `${id} would use paid minutes in a private repository`);
    }
  });

  it('CI is read-only: no OIDC token, no secrets, no publishing', () => {
    const ci = workflows['ci.yml'];
    assert.match(ci, /\npermissions:\n {2}contents: read\n/);
    assert.doesNotMatch(ci, /id-token|secrets\.|npm publish|release\.mjs publish/);
  });
});

describe('GitHub Actions: release.yml', () => {
  const byId = jobs(release);

  it('starts only by hand, with no default permissions and no parallel release', () => {
    const on = release.slice(release.indexOf('\non:\n'), release.indexOf('\npermissions:'));
    assert.deepEqual([...on.matchAll(/^ {2}([a-z_]+):/gm)].map((m) => m[1]), ['workflow_dispatch']);
    for (const input of ['version', 'commit', 'confirm']) assert.match(on, new RegExp(`\\n {6}${input}:\\n(?: {8}.*\\n)*? {8}required: true`));
    assert.match(release, /\npermissions: \{\}\n/);
    assert.match(release, /\nconcurrency:\n {2}group: npm-release\n {2}cancel-in-progress: false\n/);
  });

  it('has preflight, build, verify and publish jobs with the least permissions each', () => {
    assert.deepEqual(Object.keys(byId), ['preflight', 'build', 'verify', 'publish']);
    assert.deepEqual(permissionsOf(byId.preflight), { contents: 'read', actions: 'read' });
    assert.deepEqual(permissionsOf(byId.build), { contents: 'read' });
    assert.deepEqual(permissionsOf(byId.verify), { contents: 'read' });
    assert.deepEqual(permissionsOf(byId.publish), { contents: 'read', 'id-token': 'write' });
    const yamlLines = release.split('\n').filter((l) => !/^\s*#/.test(l));
    assert.deepEqual(yamlLines.filter((l) => l.includes('id-token')), ['      id-token: write'], 'only the publish job may request an OIDC token');
    assert.ok(byId.publish.includes('id-token: write'));
  });

  it('keeps the publish job disabled, or enabled on main only, and always behind the protected environment', () => {
    // Enabling the job is a legitimate, reviewed step (RELEASING.md section 7), so both forms pass; any other
    // condition, or none, fails. Enabled, the job still cannot publish without the preflight and the signed binding.
    const conditions = [...byId.publish.matchAll(/\n {4}if: (.*)\n/g)].map((m) => m[1]);
    assert.equal(conditions.length, 1, 'the publish job has exactly one job-level condition');
    assert.ok(PUBLISH_CONDITIONS.includes(conditions[0]), `the publish job's condition is ${conditions[0]}; allowed: ${PUBLISH_CONDITIONS.join(' or ')}`);
    assert.match(byId.publish, /\n {4}environment:\n {6}name: npm-release\n/);
    assert.match(byId.publish, /\n {4}needs: \[preflight, build\]\n/);
    assert.match(byId.build, /\n {4}needs: preflight\n/);
  });

  it('publishes without installing, caching or a token, and lets the version alone decide the dist-tag', () => {
    assert.doesNotMatch(byId.publish, /npm (ci|install)|cache:|registry-url|secrets\.|NODE_AUTH_TOKEN|_authToken/);
    assert.doesNotMatch(release, /secrets\./);
    const publishRuns = [...release.matchAll(/run: (node scripts\/release\/release\.mjs publish .*)/g)].map((m) => m[1]);
    assert.equal(publishRuns.length, 2);
    assert.equal(publishRuns.filter((r) => r.includes('--execute')).length, 1);
    assert.ok(byId.publish.includes('--execute') && !byId.build.includes('--execute'));
    assert.doesNotMatch(release, /--(?:expect-)?tag\b|npm dist-tag/, 'no workflow line names a tag');
  });

  it('runs install scripts only in the build job, and pins Node.js 24.22.2 (npm 11.19.1) everywhere', () => {
    assert.doesNotMatch(byId.preflight, /npm (ci|install)/);
    assert.doesNotMatch(byId.verify, /npm (ci|install)/);
    assert.match(byId.build, /\n {6}- run: npm ci\n/);
    for (const block of Object.values(byId)) assert.match(block, /node-version: '24\.22\.2'/);
    assert.doesNotMatch(release, /cache: npm/);
  });

  it('never expands workflow inputs inside a shell command', () => {
    for (const line of release.split('\n').filter((l) => /^\s+(- )?run: /.test(l))) {
      assert.doesNotMatch(line, /\$\{\{/, `inputs must reach run steps through env: ${line.trim()}`);
    }
  });

  it('checks out exactly the approved commit in every job', () => {
    for (const [id, block] of Object.entries(byId)) assert.match(block, /ref: \$\{\{ inputs\.commit \}\}/, id);
  });

  it('runs the preflight with the CI check and the main-branch check', () => {
    assert.match(byId.preflight, /release\.mjs preflight .*--check-ci --require-branch main/);
  });

  it('the CI check knows exactly the jobs and steps of ci.yml, and nothing in that file may fail unseen', () => {
    const ci = workflows['ci.yml'];
    const declared = {};
    const conditional = {};
    for (const block of Object.values(jobs(ci))) {
      assert.match(block, /\n    if: \$\{\{ !github\.event\.repository\.private \|\| github\.event_name == 'workflow_dispatch' \}\}\n/, 'on a push to the public repository every job runs');
      // The matrix: one list of one key, or the entries of `include`.
      const list = /\n {8}(\w+): \[(.*)\]\n/.exec(block);
      const include = /\n {8}include:\n((?: {10,}.*\n)+)/.exec(block);
      const values = list ? list[2].split(',').map((v) => ({ [list[1]]: v.trim().replaceAll("'", '') }))
        : include ? include[1].split(/^ {10}- /m).slice(1).map((e) => Object.fromEntries(e.trim().split('\n').map((l) => /^\s*(\w+): (.*)$/.exec(l).slice(1).map((v) => v.replaceAll("'", ''))))) : [{}];
      assert.equal(/\n {4}strategy:/.test(block), Boolean(list || include), 'a matrix in a form this test reads');
      for (const m of values) {
        const fill = (s) => s.replace(/\$\{\{ matrix\.(\w+) \}\}/g, (_, k) => m[k]);
        const name = fill(/\n {4}name: (.*)\n/.exec(`\n${block}`)[1]);
        declared[name] = [];
        for (const s of steps(block.slice(block.indexOf('\n    steps:\n')))) {
          const title = /^ +- name: (.*)$/m.exec(s)?.[1] ?? /^ +- (run: npm run .*)$/m.exec(s)?.[1].replace('run: ', 'Run ');
          const when = /^ +if: (.*)$/m.exec(s)?.[1];
          if (!title || /\(informational\)$/.test(title)) { assert.equal(when, undefined, s); continue; }
          if (when) {
            const key = /^matrix\.(\w+)$/.exec(when)?.[1];
            assert.ok(key, `a condition this test does not read: ${when}`);
            conditional[title] ??= [];
            if (m[key] !== 'true') continue;
            conditional[title].push(name);
          }
          declared[name].push(fill(title));
        }
      }
    }
    assert.deepEqual(Object.fromEntries(Object.entries(CI_JOBS).map(([k, v]) => [k, [...v]])), declared);
    assert.deepEqual(Object.fromEntries(Object.entries(CI_CONDITIONAL_STEPS).map(([k, v]) => [k, [...v]])), conditional);
    assert.doesNotMatch(ci, /continue-on-error|\|\| true/);
  });

  it('the owner\'s signing keys reach the preflight and the publish step from a repository variable only', () => {
    for (const id of ['preflight', 'verify', 'publish']) {
      assert.match(byId[id], /\n {10}SQLORBIT_EBSA_OWNER_SIGNERS: \$\{\{ vars\.SQLORBIT_EBSA_OWNER_SIGNERS \}\}\n/, `${id} must pass the owner's keys from vars`);
    }
    assert.doesNotMatch(byId.build, /SQLORBIT_EBSA_OWNER_SIGNERS/, 'the build job runs install scripts and needs no keys');
    const assignments = [...release.matchAll(/SQLORBIT_EBSA_OWNER_SIGNERS: (.*)/g)].map((m) => m[1]);
    assert.deepEqual(assignments, Array(3).fill('${{ vars.SQLORBIT_EBSA_OWNER_SIGNERS }}'), 'never from an input, a secret or a literal');
  });

  it('split release: the verify job checks the signed binding and the hosted rebuild without installing anything', () => {
    assert.match(byId.verify, /\n {4}needs: build\n/);
    assert.doesNotMatch(byId.verify, /npm |cache:|registry-url|secrets\.|NODE_AUTH_TOKEN|_authToken|id-token|--execute/);
    // The build job's tarballs land outside the checkout, so the verifier sees an unchanged working tree.
    assert.match(byId.verify, /uses: actions\/download-artifact@[^\n]+\n {8}with:\n {10}name: release-tarballs\n {10}path: \$\{\{ runner\.temp \}\}\/release-tarballs\n/);
    const runs = [...byId.verify.matchAll(/\n {8}run: (.*)/g)].map((m) => m[1]);
    const verifyRun = runs.find((r) => r.startsWith('node scripts/release/snapshot.mjs verify '));
    assert.ok(verifyRun, 'the verify job runs snapshot.mjs verify');
    // D-1 (run 48846061664): without --tarballs, B8 is NOT RUN, the result is VERIFIED-PARTIAL and the job fails even when
    // B9 passes. The build job's artifact is both the tarballs to check against the binding (B8) and the hosted rebuild (B9).
    for (const flag of ['--snapshot .', '--tarballs "$RUNNER_TEMP/release-tarballs"', '--rebuilt "$RUNNER_TEMP/release-tarballs"', '--expect-version "$VERSION"', '--expect-commit "$COMMIT"']) assert.ok(verifyRun.includes(flag), `verify runs with ${flag}`);
    assert.doesNotMatch(verifyRun, /--allow-partial/, 'the hosted rebuild is mandatory here: a partial result fails the job');
    assert.match(byId.verify, /\n {8}if: \$\{\{ hashFiles\('release-binding\/binding\.json'\) != '' \}\}\n {8}env:/);
    assert.match(byId.verify, /\n {8}if: \$\{\{ hashFiles\('release-binding\/binding\.json'\) == '' \}\}\n {8}run: echo /);
  });

  it('every job that verifies the release binding downloads the build artifact outside its checkout (B6; run 48876445241)', () => {
    // B6 refuses any file in the working tree that is not committed; .gitignore covers *.tgz, not release-manifest.json.
    for (const id of ['verify', 'publish']) {
      const paths = [...byId[id].matchAll(/uses: actions\/download-artifact@[^\n]+\n {8}with:\n {10}name: ([^\n]+)\n {10}path: ([^\n]+)\n/g)].map((m) => `${m[1]} -> ${m[2]}`);
      assert.deepEqual(paths, ['release-tarballs -> ${{ runner.temp }}/release-tarballs'], id);
    }
    const publishRun = [...byId.publish.matchAll(/\n {8}run: (.*)/g)].map((m) => m[1]).find((r) => r.startsWith('node scripts/release/release.mjs publish '));
    assert.ok(publishRun?.includes('--manifest "$RUNNER_TEMP/release-tarballs/release-manifest.json" '), publishRun);
  });

  it('split release: publishing from a release binding is a reviewed switch', async () => {
    const { SPLIT_PUBLICATION_ENABLED } = await import('../../scripts/release/release.mjs');
    // Enabled or not, publishing from a binding is refused unless the binding verifies, in every mode: see the
    // split-release tests ("refused in every mode"). Here only its form is pinned; the policy text is not published.
    assert.equal(typeof SPLIT_PUBLICATION_ENABLED, 'boolean');
  });

  it('no input can supply or skip the authorization, and no workflow sets the release test mode', () => {
    const on = release.slice(release.indexOf('\non:\n'), release.indexOf('\npermissions:'));
    assert.deepEqual([...on.matchAll(/^ {6}([a-z_]+):$/gm)].map((m) => m[1]), ['version', 'commit', 'confirm']);
    for (const [file, text] of Object.entries(workflows)) assert.doesNotMatch(text, /SQLORBIT_RELEASE_TEST/, `${file} must never enable the release test mode`);
  });

  it('the publish job checks out full history, so it can verify the candidate before publishing', () => {
    assert.match(byId.publish, /\n {10}ref: \$\{\{ inputs\.commit \}\}\n {10}fetch-depth: 0\n/);
    assert.match(byId.preflight, /\n {10}fetch-depth: 0\n/);
  });

  it('every job that verifies the release binding checks out full history, for the parent and ancestry check (B15)', () => {
    for (const id of ['preflight', 'verify', 'publish']) assert.match(byId[id], /uses: actions\/checkout@[^\n]+\n {8}with:\n(?: {10}ref: [^\n]+\n)? {10}fetch-depth: 0\n/, id);
  });
});

/**
 * The workflows that run on the owner's self-hosted Linux runner (SELF_HOSTED) are private: the public snapshot never
 * contains them (PRIVATE_ONLY in scripts/release/snapshot.mjs), and their contracts are checked by the private
 * tests/ci/self-hosted-workflows.private.test.mjs. This check runs in both repositories.
 */
describe('GitHub Actions: self-hosted workflows', () => {
  it('no other workflow runs on a self-hosted runner, and the snapshot export refuses exactly these', () => {
    for (const [file, text] of Object.entries(workflows)) {
      if (SELF_HOSTED.includes(file)) {
        assert.ok(usesSelfHostedRunner(text), `${file}: the snapshot export must refuse it`);
        continue;
      }
      assert.ok(!usesSelfHostedRunner(text), `${file} names a self-hosted runner`);
      for (const [, label] of text.matchAll(/\n +runs-on: (.*)/g)) assert.match(label, /^(ubuntu-24\.04|windows-2022)$/, `${file}: runs-on ${label} is not a GitHub-hosted runner`);
    }
  });
});
