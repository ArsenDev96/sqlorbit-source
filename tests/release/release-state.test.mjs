/**
 * tests/support/release-state.mjs: the two legitimate states of the release-commit edits (preparation and release)
 * pass, every partial or inconsistent state fails. Synthetic manifests in the system temporary directory; nothing is
 * published, and the presence of a synthetic approval file authorizes nothing (the preflight verifies signatures).
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { APPROVAL_PATH } from '../../scripts/release/lib.mjs';
import { PREPARATION_VERSION, releaseState } from '../support/release-state.mjs';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const work = mkdtempSync(join(tmpdir(), 'sqlorbit-release-state-'));
after(() => rmSync(work, { recursive: true, force: true }));
const RELEASE = '0.1.0-alpha.1';

let n = 0;
/** A checkout with an optional approval file; returns its directory. */
function checkout(approval) {
  const dir = join(work, `c${++n}`);
  mkdirSync(dir, { recursive: true });
  if (approval !== undefined) {
    const file = join(dir, ...APPROVAL_PATH.split('/'));
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof approval === 'string' ? approval : JSON.stringify(approval));
  }
  return dir;
}
/** 13 manifests in lockstep at `version`; `mutate(m, i)` may change each. */
const workspace = (version, { isPrivate = true, mutate = () => {} } = {}) =>
  Array.from({ length: 13 }, (_, i) => {
    const m = { name: `@sqlorbit/p${i}`, version, ...(isPrivate ? { private: true } : {}), dependencies: i ? { '@sqlorbit/p0': version } : {} };
    mutate(m, i);
    return m;
  });
const approval = (version = RELEASE) => ({ schema: 'sqlorbit-ebsa-approval/1', release: { version, tag: 'alpha' } });

describe('release state: the legitimate states', () => {
  it('preparation: no approval manifest, 13 private packages at 0.1.0-alpha.0', () => {
    assert.deepEqual(releaseState(checkout(), workspace(PREPARATION_VERSION)), { phase: 'preparation', version: PREPARATION_VERSION, problems: [] });
  });

  it('release: the approval manifest, 13 public packages at its version, "private" dropped or false', () => {
    assert.deepEqual(releaseState(checkout(approval()), workspace(RELEASE, { isPrivate: false })), { phase: 'release', version: RELEASE, problems: [] });
    assert.deepEqual(releaseState(checkout(approval()), workspace(RELEASE, { isPrivate: false, mutate: (m) => (m.private = false) })).problems, []);
  });

  it('the real repository is in one of them, consistently', () => {
    const state = releaseState(repo);
    assert.deepEqual(state.problems, []);
    assert.ok(['preparation', 'release'].includes(state.phase));
  });
});

describe('release state: partial or accidental transitions fail', () => {
  it('one package made public without the approval manifest', () => {
    const r = releaseState(checkout(), workspace(PREPARATION_VERSION, { mutate: (m, i) => i === 4 && delete m.private }));
    assert.deepEqual(r.problems, [`@sqlorbit/p4 is not private, but there is no release approval manifest (${APPROVAL_PATH})`]);
  });

  it('all 13 made public without the approval manifest', () => {
    assert.equal(releaseState(checkout(), workspace(PREPARATION_VERSION, { isPrivate: false })).problems.length, 13);
  });

  it('the release version set without the approval manifest', () => {
    const r = releaseState(checkout(), workspace(RELEASE));
    assert.ok(r.problems.some((p) => p === `@sqlorbit/p0 is at ${RELEASE}, not ${PREPARATION_VERSION}`));
  });

  it('the approval manifest present, but a package still private', () => {
    const r = releaseState(checkout(approval()), workspace(RELEASE, { isPrivate: false, mutate: (m, i) => i === 7 && (m.private = true) }));
    assert.deepEqual(r.problems, [`@sqlorbit/p7 is still "private" although ${APPROVAL_PATH} is present`]);
  });

  it('the approval manifest naming another version than the packages, or one package or pin left behind', () => {
    assert.ok(releaseState(checkout(approval('0.1.0-alpha.2')), workspace(RELEASE, { isPrivate: false })).problems.length >= 13);
    const behind = releaseState(checkout(approval()), workspace(RELEASE, { isPrivate: false, mutate: (m, i) => i === 3 && (m.version = PREPARATION_VERSION) }));
    assert.deepEqual(behind.problems, [`@sqlorbit/p3 is at ${PREPARATION_VERSION}, not ${RELEASE}`]);
    const pin = releaseState(checkout(approval()), workspace(RELEASE, { isPrivate: false, mutate: (m, i) => i === 5 && (m.dependencies['@sqlorbit/p0'] = `^${RELEASE}`) }));
    assert.deepEqual(pin.problems, [`@sqlorbit/p5 depends on @sqlorbit/p0@^${RELEASE}, not exactly ${RELEASE}`]);
  });

  it('a malformed approval manifest, or one without an alpha release version', () => {
    assert.ok(releaseState(checkout('{ not json'), workspace(RELEASE, { isPrivate: false })).problems.includes(`${APPROVAL_PATH} is not valid JSON`));
    for (const bad of [{}, { release: { version: '0.1.0' } }, { release: { version: 1 } }]) {
      assert.ok(releaseState(checkout(bad), workspace(RELEASE, { isPrivate: false })).problems.includes(`${APPROVAL_PATH} names no X.Y.Z-alpha.N release version`), JSON.stringify(bad));
    }
  });
});
