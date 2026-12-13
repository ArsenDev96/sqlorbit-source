/**
 * The public source repository (D-2): scripts/release/public-repository.json and scripts/release/public-repository.mjs.
 * The committed destination is a CANDIDATE; these tests check that every package manifest names it consistently, that
 * release mode refuses it until the owner verifies it, and that absent, malformed and placeholder destinations are
 * refused. All other URLs here are synthetic (fixture-owner, example names); none names a real repository.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DESTINATION_PATH, DESTINATION_SCHEMA, destinationReferences, expectedMetadata, metadataProblems, parseDestination, publicationFiles,
  releaseDestinationProblems, rewriteText,
} from '../../scripts/release/public-repository.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = join(repo, 'scripts', 'release', 'public-repository.mjs');
const json = (v) => Buffer.from(`${JSON.stringify(v, null, 2)}\n`);
const URL_ = 'https://github.com/fixture-owner/fixture-public';
const valid = (over = {}) => ({ schema: DESTINATION_SCHEMA, status: 'CANDIDATE', url: URL_, verifiedOn: null, note: 'test fixture', ...over });

describe('the committed destination', () => {
  const committed = parseDestination(readFileSync(join(repo, ...DESTINATION_PATH.split('/'))));

  it('is a well-formed CANDIDATE that release mode refuses, or VERIFIED by the owner with the date of the verification', () => {
    if (committed.status === 'VERIFIED') {
      assert.match(committed.verifiedOn, /^\d{4}-\d{2}-\d{2}$/);
      assert.deepEqual(releaseDestinationProblems(committed), []);
      return;
    }
    assert.equal(committed.status, 'CANDIDATE');
    assert.equal(committed.verifiedOn, null);
    assert.match(releaseDestinationProblems(committed).join('\n'), /is a CANDIDATE: the owner has not verified that it exists and is public/);
  });

  it('every package manifest names it: repository with its own directory, homepage and issues', () => {
    const manifests = publicationFiles(repo).filter((f) => f.endsWith('package.json'));
    assert.equal(manifests.length, 13);
    const read = manifests.map((path) => ({ path, manifest: JSON.parse(readFileSync(join(repo, ...path.split('/')), 'utf8')) }));
    assert.deepEqual(metadataProblems(committed, read), []);
    for (const { path, manifest } of read) assert.equal(manifest.repository.directory, dirname(path));
  });

  it('the command reports the manifests consistent, and refuses the candidate with --release', () => {
    const plain = spawnSync(process.execPath, [SCRIPT, 'check'], { encoding: 'utf8' });
    assert.equal(plain.status, 0, `${plain.stdout}${plain.stderr}`);
    assert.match(plain.stdout, /manifests: 13; references that depend on the repository existing: \{.*"git-url":14.*"issues":14/);
    assert.match(plain.stdout, /check: consistent/);
    const release = spawnSync(process.execPath, [SCRIPT, 'check', '--release'], { encoding: 'utf8' });
    if (committed.status === 'VERIFIED') {
      assert.equal(release.status, 0, `${release.stdout}${release.stderr}`);
      assert.doesNotMatch(release.stdout, /problem: /);
    } else {
      assert.equal(release.status, 1);
      assert.match(release.stdout, /problem: the public destination .* is a CANDIDATE/);
    }
    const usage = spawnSync(process.execPath, [SCRIPT, 'rewrite'], { encoding: 'utf8' });
    assert.equal(usage.status, 2);
    assert.match(usage.stderr, /rewrite needs --from URL .* there is no default/);
  });
});

describe('destination validation', () => {
  it('accepts a CANDIDATE and a VERIFIED destination with its date', () => {
    const c = parseDestination(json(valid()));
    assert.deepEqual([c.owner, c.name, c.slug], ['fixture-owner', 'fixture-public', 'fixture-owner/fixture-public']);
    const v = parseDestination(json(valid({ status: 'VERIFIED', verifiedOn: '2026-11-20' })));
    assert.deepEqual(releaseDestinationProblems(v), []);
  });

  it('refuses an absent, malformed, placeholder or unverified destination', () => {
    const cases = [
      [Buffer.from('{"schema": '), /is not valid JSON/],
      [Buffer.from('[]'), /must be a JSON object/],
      [json({ ...valid(), extra: 1 }), /must have exactly the fields schema, status, url, verifiedOn, note/],
      [json({ url: URL_, schema: DESTINATION_SCHEMA, status: 'CANDIDATE', verifiedOn: null, note: '' }), /in that order/],
      [json(valid({ schema: 'other/1' })), /schema must be/],
      [json(valid({ url: '' })), /url must be https:\/\/github\.com\/OWNER\/NAME/],
      [json(valid({ url: 'http://github.com/fixture-owner/fixture-public' })), /url must be/],
      [json(valid({ url: `${URL_}.git` })), /url must name the repository without "\.git"/],
      [json(valid({ url: `${URL_}/` })), /url must be/],
      [json(valid({ url: `${URL_}/tree/main` })), /url must be/],
      [json(valid({ url: 'https://gitlab.com/fixture-owner/fixture-public' })), /url must be/],
      [json(valid({ url: 'https://github.com/fixture-owner/pending-public' })), /placeholder/],
      [json(valid({ url: 'https://github.com/your-name/repo' })), /placeholder/],
      [json(valid({ url: 'https://github.com/OWNER/REPO' })), /placeholder/],
      [json(valid({ status: 'APPROVED' })), /status must be one of CANDIDATE, VERIFIED/],
      [json(valid({ verifiedOn: '2026-11-20' })), /a CANDIDATE has verifiedOn null/],
      [json(valid({ status: 'VERIFIED' })), /a VERIFIED destination needs verifiedOn/],
      [json(valid({ status: 'VERIFIED', verifiedOn: '2026-02-30' })), /a VERIFIED destination needs verifiedOn/],
      [json(valid({ note: null })), /note must be a string/],
    ];
    for (const [bytes, pattern] of cases) assert.throws(() => parseDestination(bytes), pattern, bytes.toString());
  });

  it('release mode refuses the private development repository as the destination', () => {
    const v = parseDestination(json(valid({ status: 'VERIFIED', verifiedOn: '2026-11-20' })));
    assert.match(releaseDestinationProblems(v, { privateRepositories: ['Fixture-Owner/Fixture-Public'] }).join('\n'), /is the private development repository/);
  });

  it('metadata must be exactly the destination\'s, per manifest', () => {
    const d = parseDestination(json(valid()));
    const ok = { name: '@sqlorbit/core', ...expectedMetadata(d, 'packages/core/package.json') };
    assert.deepEqual(ok.repository, { type: 'git', url: `git+${URL_}.git`, directory: 'packages/core' });
    assert.deepEqual(metadataProblems(d, [{ path: 'packages/core/package.json', manifest: ok }]), []);
    const wrong = [
      { ...ok, repository: { ...ok.repository, directory: 'packages/http' } },
      { ...ok, homepage: 'https://github.com/fixture-owner/other#readme' },
      { ...ok, bugs: undefined },
      { ...ok, repository: { type: 'git', url: `${URL_}.git`, directory: 'packages/core' } },
    ];
    for (const manifest of wrong) assert.equal(metadataProblems(d, [{ path: 'packages/core/package.json', manifest }]).length, 1, JSON.stringify(manifest));
    assert.deepEqual(metadataProblems(d, []), ['no package manifest']);
  });
});

describe('the rewrite (a source edit, not a snapshot transformation)', () => {
  const d = parseDestination(json(valid()));
  const old = 'https://github.com/fixture-owner/fixture-dev';

  it('replaces every form of the old URL, the clone directory and the private-for-now note, and nothing longer', () => {
    const text = [
      `"url": "git+${old}.git"`, `"homepage": "${old}#readme"`, `"bugs": { "url": "${old}/issues" }`,
      `[guide](${old}/blob/main/packages/core/README.md#options)`, `git clone ${old}.git && cd fixture-dev   # private repository for now`,
      `${old}-tools stays`, `${old.toUpperCase()}`,
    ].join('\n');
    const { text: out, count } = rewriteText(text, `git+${old}.git`, d);
    assert.equal(count, 6);
    assert.ok(!out.toLowerCase().includes(`${old.toLowerCase()}/`) && !out.includes(`${old}.git`) && !out.includes(`${old}#`));
    assert.match(out, new RegExp(`git clone ${URL_}\\.git && cd fixture-public\\n`));
    assert.ok(out.includes(`${old}-tools stays`), 'a longer repository name is not rewritten');
    assert.deepEqual(destinationReferences(d, out), { 'git-url': 1, homepage: 1, issues: 1, 'file-link': 1, 'clone-url': 1, repository: 1 });
  });

  it('refuses a source that is not a GitHub repository, or is already the destination', () => {
    assert.throws(() => rewriteText('x', 'https://example.org/x', d), /--from must be a GitHub repository URL/);
    assert.throws(() => rewriteText('x', `${URL_}.git`, d), /--from is already the destination/);
  });
});
