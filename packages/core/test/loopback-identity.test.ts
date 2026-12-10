import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { clientKey, networkKey } from '@sqlorbit/core';
import { req, setup, TOKEN } from './dashboard-helpers';

/**
 * G1 verification finding G1-02: every address in 127.0.0.0/8 was its own limiter key (and each
 * 127.x.y.0/24 its own network), so one local process could create 16.7 M identities, saturate
 * the limiter and make 50 970 guesses per window. Every loopback form is now one identity.
 */
const LOOPBACK = ['127.0.0.1', '127.0.0.2', '127.1.2.3', '127.255.255.254', '::1', '0:0:0:0:0:0:0:1', '::ffff:127.0.0.1', '::ffff:127.9.8.7', '::ffff:7f00:1'];

describe('G1-02: all loopback addresses are one limiter identity', () => {
  it('every loopback spelling has the same address key and network key', () => {
    const keys = new Set(LOOPBACK.map(clientKey));
    assert.equal(keys.size, 1, [...keys].join(', '));
    assert.equal(new Set(LOOPBACK.map((a) => networkKey(clientKey(a)))).size, 1);
    for (const other of ['10.0.0.1', '128.0.0.1', '::2', '::ffff:10.0.0.1', '::127.0.0.1', '64:ff9b::7f00:1']) {
      assert.notEqual(clientKey(other), clientKey('127.0.0.1'), other);
    }
  });

  it('failures from any loopback address share one budget', async () => {
    const { login } = setup({ maxFailedLogins: 3 });
    for (const a of ['127.0.0.2', '::1', '127.44.0.9']) assert.equal((await login(a)).status, 401, a);
    for (const a of LOOPBACK) assert.equal((await login(a, TOKEN)).status, 429, a);
  });

  it('5 200 loopback /24 networks give one local process 10 guesses, and do not fill the limiter', async () => {
    const { login } = setup({}, { allowRemote: true });
    let guesses = 0;
    for (let i = 0; i < 5200; i++) {
      if ((await login(`127.${(i >> 8) & 255}.${i & 255}.1`)).status === 401) guesses++;
    }
    assert.equal(guesses, 10, 'only the shared loopback budget was spent');
    // The tables were not saturated: a new client in another network logs in (with allowRemote).
    assert.equal((await login('203.0.113.50', TOKEN)).status, 200);
    assert.equal((await login('2001:db8:77::5', TOKEN)).status, 200);
  });

  it('a session opened before the attempts keeps working', async () => {
    const { handler, login, session } = setup();
    const cookie = await session();
    for (let i = 0; i < 50; i++) await login(`127.0.${i}.1`);
    assert.equal((await handler.handle(req('api-snapshot', { headers: { cookie } }))).status, 200);
  });
});
