import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestContext } from './types';

/**
 * Correlates queries with the HTTP request that issued them.
 *
 * A framework adapter calls {@link RequestContextTracker.run} around the
 * request pipeline; every async continuation created inside inherits the
 * context, including query hooks fired by the ORM.
 *
 * Known gap: work scheduled from inside a request but executed later through
 * a shared queue, timer pool or event emitter created outside the request may
 * observe no context (or, for some libraries, the wrong one). See LIMITATIONS.md.
 */
export class RequestContextTracker {
  private readonly als = new AsyncLocalStorage<RequestContext>();
  private seq = 0;
  private readonly prefix = Math.random().toString(36).slice(2, 6);
  /** First segments of route templates the framework reported (see {@link learnRoute}). */
  private readonly routeWords = new Set<string>();

  current(): RequestContext | undefined {
    return this.als.getStore();
  }

  /**
   * The underlying storage, for adapters that must restore a request scope
   * themselves, e.g. with `diagnostics_channel` `bindStore()` where a driver
   * runs callbacks outside the caller's async context (pool wait queues).
   */
  get storage(): AsyncLocalStorage<RequestContext | undefined> {
    return this.als as AsyncLocalStorage<RequestContext | undefined>;
  }

  create(method: string, rawPath: string, sampled: boolean, now = Date.now()): RequestContext {
    this.seq = (this.seq + 1) % Number.MAX_SAFE_INTEGER;
    return {
      id: `${this.prefix}-${this.seq.toString(36)}`,
      method: method.toUpperCase().slice(0, 16),
      path: normalizePath(rawPath, this.routeWords),
      startedAt: now,
      sampled,
      finished: false,
      queryCount: 0,
      dbTimeMs: 0,
      errorCount: 0,
    };
  }

  run<T>(context: RequestContext, fn: () => T): T {
    return this.als.run(context, fn);
  }

  /**
   * Remembers the first segment of a route template the framework matched ("/users/:id" →
   * "users"), so that later unmatched paths under it keep it. Templates come from the
   * application's route definitions, never from request paths. At most {@link MAX_ROUTE_WORDS}.
   */
  learnRoute(template: string): void {
    if (this.routeWords.size >= MAX_ROUTE_WORDS) return;
    const first = template.split('/').find((s) => s !== '');
    if (first !== undefined && ROUTE_WORD.test(first)) this.routeWords.add(first);
  }
}

/** A segment that looks like a fixed route word: lowercase, short, no punctuation beyond . _ - */
const ROUTE_WORD = /^[a-z][a-z0-9_.-]{0,19}$/;

/** Most route words learned per instance. */
const MAX_ROUTE_WORDS = 256;

const NO_WORDS: ReadonlySet<string> = new Set();

/**
 * Grouping key for a request path. Used until the framework reports the
 * matched route template, and kept for requests that never match one (404s,
 * requests rejected by middleware before routing).
 *
 * Such paths can carry tokens in any segment, and no rule can tell a random
 * token from a route word (security assessment SA-09: "/deadbeefcafe"). So the
 * first segment is kept only when it is one of `routeWords`, the first
 * segments of route templates the application declared; otherwise it becomes
 * ":param". Further segments become "/…". The query string is always dropped.
 */
export function normalizePath(rawPath: string, routeWords: ReadonlySet<string> = NO_WORDS): string {
  let path = rawPath;
  // indexOf, not a RegExp: V8 keeps the last RegExp subject (RegExp.input) alive, which would keep
  // the raw URL with its query string reachable until the next match anywhere in the process.
  const q = path.indexOf('?');
  const h = path.indexOf('#');
  const end = q === -1 ? h : h === -1 ? q : Math.min(q, h);
  if (end !== -1) path = path.slice(0, end);
  const segments = path.split('/').filter((s) => s !== '');
  if (segments.length === 0) return '/';
  const first = segments[0] as string;
  // Compared undecoded: route words never contain "%".
  if (!routeWords.has(first)) return segments.length > 1 ? '/:param/…' : '/:param';
  // `first` is a slice of the raw URL: a string built on it would keep the whole URL, query string included, reachable from the stored
  // request record (PRD-07). Concatenating and slicing again flattens it into a string of its own.
  return ` /${first}${segments.length > 1 ? '/…' : ''}`.slice(1);
}
