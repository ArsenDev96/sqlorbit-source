import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { DashboardHandler, type DashboardRequest, type DashboardRoute } from '@sqlorbit/core';
import { makeLens } from './helpers';

/**
 * SRC-01: a SQLite statement whose double-quoted token is a string value on DQS builds
 * (`SELECT key("…")`) must leave no trace of the value at any boundary an operator can reach:
 * the stored event, the analysis snapshot, fingerprint details and the dashboard API responses.
 * Both outcomes are recorded as a better-sqlite3-style adapter would: rejected at prepare (the
 * driver error carries the value in its message) and executed.
 */
const MARK = 'LEAKMARK';
const TOKEN = randomBytes(32).toString('base64url');
const assets = { get: () => undefined };

function req(route: DashboardRoute, extra: Partial<DashboardRequest> = {}): DashboardRequest {
  return {
    route,
    basePath: '/__sqlorbit',
    secure: false,
    remoteAddress: '127.0.0.1',
    peerAddress: '127.0.0.1',
    raw: {},
    ...extra,
    headers: { host: 'localhost:3000', authorization: `Bearer ${TOKEN}`, ...extra.headers },
  };
}

describe('SQLite double-quoted function arguments reach no boundary (SRC-01)', () => {
  for (const [sql, shape] of [
    [`SELECT key("${MARK}") AS v FROM t`, 'SELECT KEY(?) AS v FROM t'],
    [`SELECT using("${MARK}") AS v FROM t`, 'SELECT USING(?) AS v FROM t'],
    [`SELECT a FROM t WHERE key("${MARK}") = 1`, 'SELECT a FROM t WHERE KEY(?) = ?'],
  ] as const) {
    it(sql, async () => {
      const lens = makeLens();
      const rejected = Object.assign(new Error(`no such column: "${MARK}" - should this be a string literal in single-quotes?`), { code: 'SQLITE_ERROR' });
      const base = { parameters: [], durationMs: 1, engine: 'sqlite', source: 'better-sqlite3' };
      lens.record({ ...base, sql, startedAt: 1_700_000_000_001, error: rejected });
      lens.record({ ...base, sql, startedAt: 1_700_000_000_002 });

      // Stored events: the executed statement keeps its shape, the value is not kept (nor the driver's message);
      // the rejected one's SQL is withheld.
      const events = lens.store.getEvents();
      assert.equal(events.length, 2);
      assert.deepEqual(events.map((e) => e.info.sql), ['/* failed statements: SQL withheld */', shape]);
      for (const event of events) assert.ok(!JSON.stringify(event).includes(MARK), JSON.stringify(event));

      // Analysis: snapshot and fingerprint details. Failed and executed statements never share a fingerprint.
      const snapshot = lens.snapshot();
      assert.ok(!JSON.stringify(snapshot).includes(MARK));
      assert.equal(snapshot.fingerprints.length, 2);
      assert.deepEqual(snapshot.fingerprints.map((f) => f.sql).sort(), ['/* failed statements: SQL withheld */', shape].sort());
      for (const fp of snapshot.fingerprints) {
        const details = lens.fingerprint(fp.fingerprint);
        assert.ok(details && !JSON.stringify(details).includes(MARK));
      }

      // Dashboard API, authenticated.
      const handler = new DashboardHandler(lens, { auth: { token: TOKEN }, assets });
      const snap = await handler.handle(req('api-snapshot'));
      assert.equal(snap.status, 200);
      assert.ok(!snap.body.toString().includes(MARK));
      for (const fp of snapshot.fingerprints) {
        const res = await handler.handle(req('api-fingerprint', { param: fp.fingerprint }));
        assert.equal(res.status, 200);
        assert.ok(res.body.toString().includes(fp.sql) && !res.body.toString().includes(MARK));
      }
      lens.close();
    });
  }
});
