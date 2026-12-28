/**
 * The release state of a checkout, for the tests that guard the release-commit edits (RELEASING.md section 2), so
 * that they describe the legitimate states instead of pinning today's. Two concepts are kept apart, because they are
 * not the same thing:
 *
 *  - `attestation`: the signed release marker, a cryptographic statement about a specific released snapshot.
 *    'approval' is the owner's approval manifest the private release commit adds; 'binding' is the release binding
 *    the public snapshot commit adds; 'none' is neither. A public snapshot
 *    never carries the approval manifest (docs/ is stripped), and the private release commit never carries the
 *    binding, so the two are never both present.
 *  - `phase`: the publication and development state of the 13 packages, read from the manifests themselves, never
 *    from a marker. 'preparation' is all private at 0.1.0-alpha.0 with exact pins; otherwise the packages are public
 *    at one released version with exact pins, which is 'release' when an attestation is present and 'development'
 *    when none is.
 *
 * The three legitimate combinations are: preparation with no attestation (the private development tree before a
 * release); release with an attestation (the private release commit's approval, or a public snapshot's binding); and
 * development with no attestation (either repository continuing after a release, all 13 packages at one released
 * version). Anything else, such as one manifest made public or private, a version set with no consistent state, or both
 * markers at once, is a problem, so CI still fails on an accidental or partial change.
 *
 * This never authorizes anything, and a missing binding does not become a release here: 'development' is explicitly
 * unattested, and publication still verifies the signed approval or the signed binding
 * (scripts/release/snapshot.mjs, B1) and refuses without it. This only keeps CI from failing on the release commit,
 * the public snapshot commit, and ordinary public development commits.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPROVAL_PATH, describe, loadWorkspace, lockstepProblems, releaseTag } from '../../scripts/release/lib.mjs';
import { BINDING_PATH } from '../../scripts/release/snapshot.mjs';

export const PREPARATION_VERSION = '0.1.0-alpha.0';
/** The publish job's `if:`, disabled or enabled on main only: the two forms the release-commit scope check accepts. */
export const PUBLISH_CONDITIONS = ['${{ false }}', "github.ref == 'refs/heads/main'"];

/** The signed release attestations, each with its kind and where its release version is. */
const ATTESTATIONS = [
  { kind: 'approval', path: APPROVAL_PATH, versionOf: (m) => m?.release?.version },
  { kind: 'binding', path: BINDING_PATH, versionOf: (m) => m?.version },
];

/**
 * `{ phase: 'preparation' | 'release' | 'development', version, attestation: 'none' | 'approval' | 'binding',
 * problems }`; `problems` is empty for a consistent checkout.
 */
export function releaseState(repo, manifests = loadWorkspace(repo)) {
  const problems = [];
  const described = describe(manifests);

  // Attestation axis: the signed release marker. It is read here but never trusted as authorization; the preflight
  // and the publish step verify its signature. Both markers present is never legitimate.
  const present = ATTESTATIONS.filter((a) => existsSync(join(repo, ...a.path.split('/'))));
  if (present.length > 1) problems.push(`both ${APPROVAL_PATH} and ${BINDING_PATH} are present: the private release commit never carries the binding, and the public snapshot never carries the approval manifest`);
  const marker = present[0];
  let attestation = 'none';
  let attestedVersion = null;
  if (marker) {
    attestation = marker.kind;
    let parsed = null;
    try {
      parsed = JSON.parse(readFileSync(join(repo, ...marker.path.split('/')), 'utf8'));
    } catch {
      problems.push(`${marker.path} is not valid JSON`);
    }
    attestedVersion = marker.versionOf(parsed);
    if (releaseTag(attestedVersion) === null) {
      if (parsed) problems.push(`${marker.path} names no release version`);
      attestedVersion = null;
    }
  }

  // Publication/development axis: read from the manifests, never from the marker (a release is never inferred from a version).
  const allPublic = manifests.every((m) => m.private !== true);
  const versions = new Set(manifests.map((m) => m.version));
  const singleVersion = versions.size === 1 ? [...versions][0] : null;
  const releasedVersion = releaseTag(singleVersion) !== null && singleVersion !== PREPARATION_VERSION;

  let phase;
  let version;
  if (marker) {
    phase = 'release';
    version = attestedVersion;
    for (const m of manifests) if ('private' in m && m.private !== false) problems.push(`${m.name} is still "private" although ${marker.path} is present`);
  } else if (allPublic && releasedVersion) {
    phase = 'development';
    version = singleVersion;
  } else {
    phase = 'preparation';
    version = PREPARATION_VERSION;
    for (const m of manifests) if (m.private !== true) problems.push(`${m.name} is not private, but there is no release approval manifest (${APPROVAL_PATH})`);
  }
  if (version) problems.push(...lockstepProblems(described, version));
  return { phase, version, attestation, problems };
}
