/**
 * The release state of a checkout, for the tests that guard the release-commit edits (RELEASING.md section 2), so
 * that they describe the two legitimate states instead of pinning today's:
 *
 *  - preparation: no EBSA-001 approval manifest. All 13 packages are private, at 0.1.0-alpha.0, with exact pins.
 *  - release: the approval manifest is present (the release commit adds it). All 13 packages are at its release
 *    version, none is private, and every internal pin is exactly that version.
 *
 * Anything in between, such as one manifest made public, a version set without the manifest, or a manifest naming
 * another version, is a problem, so CI still fails on an accidental or partial change.
 *
 * This never authorizes anything. A file's presence proves nothing about the owner: the release preflight and the
 * publish step verify the signed approval (scripts/release/ebsa.mjs), and refuse without it. This only keeps CI
 * from failing on the release commit itself, whose CI run G13 requires.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPROVAL_PATH } from '../../scripts/release/lib.mjs';
import { describe, loadWorkspace, lockstepProblems } from '../../scripts/release/lib.mjs';

export const PREPARATION_VERSION = '0.1.0-alpha.0';
/** The publish job's `if:`, disabled or enabled on main only: the two forms the release-commit scope check accepts. */
export const PUBLISH_CONDITIONS = ['${{ false }}', "github.ref == 'refs/heads/main'"];
const ALPHA = /^\d+\.\d+\.\d+-alpha\.\d+$/;

/** `{ phase: 'preparation' | 'release', version, problems }`; `problems` is empty for a consistent checkout. */
export function releaseState(repo, manifests = loadWorkspace(repo)) {
  const problems = [];
  const file = join(repo, ...APPROVAL_PATH.split('/'));
  let phase = 'preparation';
  let version = PREPARATION_VERSION;
  if (existsSync(file)) {
    phase = 'release';
    let approval = null;
    try {
      approval = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      problems.push(`${APPROVAL_PATH} is not valid JSON`);
    }
    version = approval?.release?.version;
    if (typeof version !== 'string' || !ALPHA.test(version)) {
      if (approval) problems.push(`${APPROVAL_PATH} names no X.Y.Z-alpha.N release version`);
      version = null;
    }
  }
  for (const m of manifests) {
    if (phase === 'preparation' && m.private !== true) problems.push(`${m.name} is not private, but there is no release approval manifest (${APPROVAL_PATH})`);
    if (phase === 'release' && 'private' in m && m.private !== false) problems.push(`${m.name} is still "private" although ${APPROVAL_PATH} is present`);
  }
  if (version) problems.push(...lockstepProblems(describe(manifests), version));
  return { phase, version, problems };
}
