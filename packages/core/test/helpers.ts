import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DashboardHandler, SQLOrbit, type DashboardRequest, type DashboardRoute, type SQLOrbitOptions, type RequestContext } from '@sqlorbit/core';
import { pagingClause } from '../src/analysis/paging';
import { isLiteral, parameterSet } from '../src/params';
import { normalizeForRecording } from '../src/sql/normalize';

/** The statement and parameters without the paging clause, as copies: what the assertions compare. The product makes no copies (see pagingClause). */
export function withoutPaging(sql: string, parameters: unknown): { sql: string; parameters: unknown } | undefined {
  const clause = pagingClause(sql, parameterSet(parameters), normalizeForRecording(sql, { dialect: 'sqlite' }).bindings);
  if (!clause) return undefined;
  if (Array.isArray(parameters)) {
    // Numbers written in the clause: its entries go only if they equal them.
    const goes = !clause.literals || [...clause.held].every((i, n) => isLiteral(parameters[i as number], clause.literals![n]!));
    return { sql: clause.sql, parameters: parameters.filter((_, i) => !goes || !clause.held.has(i)) };
  }
  if (parameters === null || typeof parameters !== 'object') return { sql: clause.sql, parameters };
  return { sql: clause.sql, parameters: Object.fromEntries(Object.entries(parameters).filter(([k]) => !clause.held.has(k))) };
}

export const silentLogger = { warn: () => undefined, error: () => undefined };

export const STATEMENT_WITHHELD = '/* statement withheld: not a recognized form */';
// The forms that must keep their structure in MariaDB, MySQL and PostgreSQL, written independently of statement-policy.ts.
const MUST_KEEP = /^\s*\(*\s*(select|insert|update|delete|replace|with|values|set|show|explain|load\s+(data|xml)\b)/i;

const OBJECT_LABELS = 'AGGREGATE,CAST,COLLATION,CONVERSION,DATABASE,DOMAIN,EVENT,EXTENSION,FUNCTION,GROUP,INDEX,LANGUAGE,OPERATOR,POLICY,PROCEDURE,PUBLICATION,ROLE,ROUTINE,RULE,SCHEMA,SEQUENCE,SERVER,STATISTICS,SUBSCRIPTION,TABLE,TABLESPACE,TRANSFORM,TRIGGER,TYPE,USER,VIEW,FOREIGN OBJECT,TEXT SEARCH OBJECT,VIRTUAL TABLE,ACCESS METHOD,MATERIALIZED VIEW,RESOURCE GROUP,SPATIAL REFERENCE SYSTEM'.split(',');
const HEAD_LABELS = 'ANALYZE,ATTACH,BACKUP,BEGIN,BINLOG,CALL,CHANGE,CHECK,CHECKPOINT,CLONE,CLOSE,CLUSTER,COMMENT,COPY,DEALLOCATE,DECLARE,DESCRIBE,DESC,DETACH,DISCARD,DO,EXECUTE,EXEC,EXPLAIN,FETCH,FLUSH,GET,GRANT,HANDLER,HELP,IMPORT,INSTALL,KILL,LISTEN,LOAD,LOCK,MOVE,NOTIFY,OPTIMIZE,PRAGMA,PREPARE,PURGE,REINDEX,REFRESH,RENAME,REPAIR,RESET,RESIGNAL,REVOKE,SET,SHOW,SHUTDOWN,SIGNAL,START,STOP,TRUNCATE,UNINSTALL,UNLISTEN,UNLOCK,USE,VACUUM,XA'.split(',');
const FIXED_LABELS = new Set([
  STATEMENT_WITHHELD,
  ...HEAD_LABELS.map((h) => `${h} ${STATEMENT_WITHHELD}`),
  ...['CREATE', 'ALTER', 'DROP'].flatMap((h) => [`${h} ${STATEMENT_WITHHELD}`, ...OBJECT_LABELS.map((o) => `${h} ${o} ${STATEMENT_WITHHELD}`)]),
]);

/**
 * For expectations written before the statement policy: a form that must keep its structure gives exactly `expected`. Any other either
 * does too, or gives nothing but a fixed label, so it shows none of what `expected` showed.
 */
export function assertKeptOrWithheld(actual: string, expected: string, sql: string): void {
  if (actual === expected) return;
  const visible = sql.replace(/\/\*[\s\S]*?\*\//g, ' ');
  // A statement with an executable comment before more text is not known to be the one it looks like (N-1).
  // Outside quotes: "/*!" in a literal is no comment, and exempts nothing.
  const executable = /\/\*M?!/.test(sql.replace(/'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*"/g, "''"));
  assert.ok(executable || !MUST_KEEP.test(visible), `${sql}: must keep its structure, expected ${expected}, got ${actual}`);
  // One of the labels the policy can write, named here and not read from it. Any run of uppercase words would pass text of the input (R-6).
  assert.ok(FIXED_LABELS.has(actual), `${sql}: expected a fixed label, got ${actual}`);
}

/**
 * Fails when `large` takes at least `Math.max(fastest small * factor, floor)` ms. By default for 4 times the input: linear work takes about 4 times, quadratic about 16.
 *
 * Timing one size after the other fails on linear code. V8 can run the first in optimized code and the second in a slower tier, about 16 times apart, and on a busy machine it
 * stays there for all its repetitions. So the two alternate, and both see the same load. Noise fades as the fastest of each settles, while quadratic work stays over the limit in
 * every round, so it retries only while over the limit.
 */
export function assertTimeInProportion<T>(run: (input: T) => unknown, small: T, large: T, label: string, factor = 9, floor = 15): void {
  const timed = (input: T) => {
    const t = performance.now();
    run(input);
    return performance.now() - t;
  };
  const within = (a: number, b: number) => b < Math.max(a * factor, floor);
  let fastestSmall = Infinity;
  let fastestLarge = Infinity;
  // A time limit, not a count of rounds: under load the slower tier lasted up to 175 rounds (12 s). A real regression fails here at the limit, not at the job's timeout.
  const deadline = performance.now() + 30_000;
  for (let round = 0; performance.now() < deadline; round++) {
    fastestSmall = Math.min(fastestSmall, timed(small));
    fastestLarge = Math.min(fastestLarge, timed(large));
    if (round >= 4 && within(fastestSmall, fastestLarge)) break;
  }
  assert.ok(within(fastestSmall, fastestLarge), `${label}: ${fastestSmall.toFixed(2)} ms -> ${fastestLarge.toFixed(2)} ms`);
}

export function makeLens(options: SQLOrbitOptions = {}): SQLOrbit {
  return new SQLOrbit({ enabled: true, ...options }, silentLogger, { NODE_ENV: 'test' });
}

let clock = 1_700_000_000_000;

export function record(
  lens: SQLOrbit,
  sql: string,
  opts: { params?: unknown; durationMs?: number; error?: unknown; ctx?: RequestContext | null } = {},
) {
  clock += 1;
  return lens.record({
    sql,
    parameters: opts.params,
    durationMs: opts.durationMs ?? 1,
    startedAt: clock,
    error: opts.error,
    engine: 'mariadb',
    source: 'test',
    context: opts.ctx,
  });
}

/** Creates a request context, runs `fn`, then finishes the request. */
export function request(lens: SQLOrbit, method: string, path: string, route: string, fn: (ctx: RequestContext) => void): RequestContext {
  const ctx = lens.beginRequest(method, path);
  lens.context.run(ctx, () => fn(ctx));
  lens.endRequest(ctx, 200, route);
  return ctx;
}

export function mysqlError(code: string, errno: number, message: string, sqlState = 'HY000') {
  return Object.assign(new Error(message), { code, errno, sqlState, sqlMessage: message });
}

/**
 * Records `statements` as successes inside one request and returns everything an operator or the embedding application
 * can read, as text: stored event infos, snapshot, request and fingerprint details, and the authenticated API responses.
 */
export async function allOutputsOf(engine: string, statements: string[]): Promise<string> {
  const token = randomBytes(32).toString('base64url');
  const req = (route: DashboardRoute, param?: string): DashboardRequest => ({
    route,
    basePath: '/__sqlorbit',
    secure: false,
    remoteAddress: '127.0.0.1',
    peerAddress: '127.0.0.1',
    raw: {},
    headers: { host: 'localhost:3000', authorization: `Bearer ${token}` },
    ...(param === undefined ? {} : { param }),
  });
  const lens = makeLens();
  const handler = new DashboardHandler(lens, { auth: { token }, assets: { get: () => undefined }, apiRateLimit: { burst: 1000, perSecond: 1000 } });
  const ctx = lens.beginRequest('GET', '/migrate');
  lens.context.run(ctx, () => {
    statements.forEach((sql, i) => lens.record({ sql, parameters: [], durationMs: 1, startedAt: Date.now() + i, engine, source: 'test', context: ctx }));
  });
  lens.endRequest(ctx, 200, '/migrate');
  const snapshot = lens.snapshot();
  const parts = [JSON.stringify(lens.store.getEvents().map((e) => e.info)), JSON.stringify(snapshot), JSON.stringify(lens.request(ctx.id))];
  const responses = [await handler.handle(req('api-snapshot')), await handler.handle(req('api-request', ctx.id))];
  for (const fp of snapshot.fingerprints) {
    parts.push(JSON.stringify(lens.fingerprint(fp.fingerprint)));
    responses.push(await handler.handle(req('api-fingerprint', fp.fingerprint)));
  }
  for (const res of responses) {
    if (res.status !== 200) throw new Error(`dashboard answered ${res.status}`);
    parts.push(res.body.toString());
  }
  lens.close();
  return parts.join('\n');
}
