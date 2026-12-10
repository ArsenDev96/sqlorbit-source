/**
 * The release state of a checkout, for the tests that guard the release-commit edits (RELEASING.md section 2), so
 * that they describe the legitimate states instead of pinning today's:
 *
 *  - preparation: no EBSA-001 approval manifest and no release binding. All 13 packages are private, at
 *    0.1.0-alpha.0, with exact pins.
 *  - release: a release marker is present, and all 13 packages are at its release version, none is private, and
 *    every internal pin is exactly that version. The marker is the approval manifest in the private release commit
 *    (the release commit adds it), or the release binding in the public snapshot commit of a split release
 *    (EBSA-001 section 7a), which never carries the approval manifest and always carries the binding.
 *
 * Anything in between, such as one manifest made public, a version set without a marker, a marker naming another
 * version, or both markers in one checkout, is a problem, so CI still fails on an accidental or partial change.
 *
 * This never authorizes anything. A file's presence proves nothing about the owner: the release preflight and the
 * publish step verify the signed approval (scripts/release/ebsa.mjs) or the signed binding (scripts/release/snapshot.mjs,
 * B1), and refuse without it. This only keeps CI from failing on the release commit and the public snapshot commit
 * themselves, whose CI runs G13 and A2 rule 5 require.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPROVAL_PATH } from '../../scripts/release/lib.mjs';
import { describe, loadWorkspace, lockstepProblems } from '../../scripts/release/lib.mjs';
import { BINDING_PATH } from '../../scripts/release/snapshot.mjs';

export const PREPARATION_VERSION = '0.1.0-alpha.0';
/** The publish job's `if:`, disabled or enabled on main only: the two forms the release-commit scope check accepts. */
export const PUBLISH_CONDITIONS = ['${{ false }}', "github.ref == 'refs/heads/main'"];
const ALPHA = /^\d+\.\d+\.\d+-alpha\.\d+$/;

/** The release markers, each with where its release version is: the approval manifest's, or the binding's. */
const MARKERS = [
  { path: APPROVAL_PATH, versionOf: (m) => m?.release?.version },
  { path: BINDING_PATH, versionOf: (m) => m?.version },
];

/** `{ phase: 'preparation' | 'release', version, problems }`; `problems` is empty for a consistent checkout. */
export function releaseState(repo, manifests = loadWorkspace(repo)) {
  const problems = [];
  const present = MARKERS.filter((k) => existsSync(join(repo, ...k.path.split('/'))));
  let phase = 'preparation';
  let version = PREPARATION_VERSION;
  if (present.length > 1) problems.push(`both ${APPROVAL_PATH} and ${BINDING_PATH} are present: the private release commit never carries the binding, and the public snapshot never carries the approval manifest`);
  const marker = present[0];
  if (marker) {
    phase = 'release';
    let parsed = null;
    try {
      parsed = JSON.parse(readFileSync(join(repo, ...marker.path.split('/')), 'utf8'));
    } catch {
      problems.push(`${marker.path} is not valid JSON`);
    }
    version = marker.versionOf(parsed);
    if (typeof version !== 'string' || !ALPHA.test(version)) {
      if (parsed) problems.push(`${marker.path} names no X.Y.Z-alpha.N release version`);
      version = null;
    }
  }
  for (const m of manifests) {
    if (phase === 'preparation' && m.private !== true) problems.push(`${m.name} is not private, but there is no release approval manifest (${APPROVAL_PATH})`);
    if (phase === 'release' && 'private' in m && m.private !== false) problems.push(`${m.name} is still "private" although ${marker.path} is present`);
  }
  if (version) problems.push(...lockstepProblems(describe(manifests), version));
  return { phase, version, problems };
}
