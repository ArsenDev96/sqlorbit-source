import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getHeapSnapshot } from 'node:v8';
import { makeLens } from './helpers';

/**
 * Raw statement text, parameter values and request URLs must not stay reachable from retained
 * SQLOrbit state once the application has dropped them (phase 4 security audit, SEC4-04).
 *
 * Inputs are flat strings built at runtime (a heap snapshot only shows the text of flat strings),
 * and the test keeps only reversed copies of the markers, so a marker found in the snapshot is
 * held by SQLOrbit. Taking a snapshot runs a full garbage collection first.
 */
const flat = (s: string): string => Buffer.from(s, 'utf8').toString('utf8');
const reverse = (s: string): string => [...s].reverse().join('');

async function heapText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of getHeapSnapshot()) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

describe('retained state does not keep raw input alive', () => {
  it('holds no raw SQL text, parameter value or raw URL after the application dropped them', async () => {
    const lens = makeLens();
    const reversed: Record<string, string> = {};
    const mark = (name: string): string => {
      const m = `ZQ${name}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
      reversed[name] = flat(reverse(m));
      return m;
    };
    ((): void => {
      const base = { durationMs: 1, startedAt: Date.now(), engine: 'postgres', source: 'test', context: null };
      // Normalizes to a single token of 13+ characters: used to be stored as a slice of the raw SQL.
      lens.record({ ...base, sql: flat(`refresh_materialized_reporting_views /* user=${mark('single')} */`), parameters: [] });
      lens.record({ ...base, sql: flat(`SELECT customer_identifier FROM customer_accounts WHERE password_hash = '${mark('literal')}'`), parameters: [] });
      lens.record({ ...base, sql: flat('SELECT * FROM users WHERE email = $1'), parameters: [flat(mark('param'))] });
      const ctx = lens.beginRequest('GET', flat(`/notifications?api_key=${mark('url')}`));
      lens.endRequest(ctx, 200, undefined);
    })();
    assert.equal(lens.store.eventCount, 3);

    const text = await heapText();
    const retained = Object.keys(reversed).filter((name) => text.includes(reverse(reversed[name] as string)));
    assert.deepEqual(retained, []);
  });
});
