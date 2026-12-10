import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { get, start, TOKEN, type Started } from './g1-helpers';

/** G1 verification finding G1-05: detecting trust settings that let the client choose the limiter key. */
describe('G1-05: trust settings that trust every address are detected in every form', () => {
  const bearer = (s: Started, xff: string) => get(s.port, '/__sqlorbit/api/snapshot', { authorization: 'Bearer wrong-token-wrong-token-xx', 'x-forwarded-for': xff }).then((r) => r.status);
  const cases: Array<[string, unknown, (i: number) => string]> = [
    ['IPv4 halves, rotating non-IP values', '0.0.0.0/1, 128.0.0.0/1', (i) => `client-${i}`],
    ['IPv4 halves, rotating IPv6 values', '0.0.0.0/1, 128.0.0.0/1', (i) => `2001:db8:${i}::1`],
    ['IPv6 halves, rotating IPv4 values', '::/1, 8000::/1', (i) => `198.51.100.${i}`],
    ['both families, rotating non-IP values', ['0.0.0.0/1', '128.0.0.0/1', '::/1', '8000::/1'], (i) => `client-${i}`],
    ['a function trusting every address', () => true, (i) => `client-${i}`],
  ];
  for (const [label, trustProxy, xff] of cases) {
    it(`${label}: the budget is not reset by rotating X-Forwarded-For`, async () => {
      // allowRemote: forwarded requests are otherwise refused before the limiter (SA-02).
      const s = await start({ auth: { token: TOKEN, maxFailedLogins: 2 }, allowRemote: true }, { trustProxy });
      try {
        const statuses: number[] = [];
        for (let i = 1; i <= 5; i++) statuses.push(await bearer(s, xff(i)));
        assert.deepEqual(statuses, [401, 401, 429, 429, 429]);
      } finally {
        await s.app.close();
      }
    });
  }

  it('a trust setting that names the proxy still limits each forwarded client separately', async () => {
    const s = await start({ auth: { token: TOKEN, maxFailedLogins: 2 }, allowRemote: true }, { trustProxy: '127.0.0.1' });
    try {
      assert.deepEqual([await bearer(s, '198.51.100.1'), await bearer(s, '198.51.100.1'), await bearer(s, '198.51.100.1')], [401, 401, 429]);
      assert.equal(await bearer(s, '198.51.100.2'), 401, 'another client has its own budget');
    } finally {
      await s.app.close();
    }
  });
});
