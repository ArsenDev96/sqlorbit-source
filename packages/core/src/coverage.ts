import type { ResolvedOptions, SQLOrbitCapture, SQLOrbitProfile } from './options';
import type { CollectionStatus } from './overload';
import type { StoreCounters } from './store/event-store';

/**
 * Why the diagnostic data is not a complete record of the application's queries (M4). Fixed labels only; each is
 * derived from the configuration, a counter since start or the last reset, or the collection state:
 *
 * - `sampling`: `sampleRate` is below 1, so only a sample of requests (and of queries outside requests) is recorded.
 * - `events-evicted`, `requests-evicted`: older events or request records were removed by `maxEvents`, `maxRequests` or
 *   `maxRetainedBytes` (the retained window is shorter than the time since start or reset).
 * - `oversized`: a query was not retained because its record alone exceeded `maxRetainedBytes`.
 * - `pending-evicted`, `pending-expired`: an adapter released its entry for a query in flight (`maxPendingQueries`,
 *   `maxPendingAgeMs`); that query is recorded without its request, or not at all.
 * - `exceptional-skipped`: a slow or failed query of a sampled-out request was not kept (`exceptionalCapture` budget).
 * - `suspended`: collection is suspended by overload protection now.
 * - `dropped-while-suspended`: queries were not recorded during a suspension.
 * - `internal-errors`: queries could not be recorded because of an internal SQLOrbit error.
 * - `analysis-partial`: this analysis covers only the newest part of the retained data (`maxAnalysisBytes`); snapshots only.
 */
export type CoverageGap =
  | 'sampling'
  | 'events-evicted'
  | 'requests-evicted'
  | 'oversized'
  | 'pending-evicted'
  | 'pending-expired'
  | 'exceptional-skipped'
  | 'suspended'
  | 'dropped-while-suspended'
  | 'internal-errors'
  | 'analysis-partial';

/** What the diagnostic data covers (M4): in `sqlOrbit.resources()` and in every snapshot. */
export interface DiagnosticCoverage {
  /** True only when no gap below applies: every query offered since start or reset is in the analyzed data. */
  complete: boolean;
  /** Reasons the data is incomplete, in a fixed order; empty when complete. */
  gaps: CoverageGap[];
  profile: SQLOrbitProfile;
  capture: SQLOrbitCapture;
  sampleRate: number;
}

export function coverageOf(o: ResolvedOptions, c: StoreCounters, collection: CollectionStatus | null, analysisComplete?: boolean): DiagnosticCoverage {
  const gaps: CoverageGap[] = [];
  if (o.sampleRate < 1) gaps.push('sampling');
  if (c.evicted > 0) gaps.push('events-evicted');
  if (c.requestsEvicted > 0) gaps.push('requests-evicted');
  if (c.oversized > 0) gaps.push('oversized');
  if (c.pendingEvicted > 0) gaps.push('pending-evicted');
  if (c.pendingExpired > 0) gaps.push('pending-expired');
  if (c.exceptionalSkipped > 0) gaps.push('exceptional-skipped');
  if (collection?.state === 'suspended') gaps.push('suspended');
  if (c.droppedWhileSuspended > 0) gaps.push('dropped-while-suspended');
  if (c.internalErrors > 0) gaps.push('internal-errors');
  if (analysisComplete === false) gaps.push('analysis-partial');
  return { complete: gaps.length === 0, gaps, profile: o.profile, capture: o.capture, sampleRate: o.sampleRate };
}
