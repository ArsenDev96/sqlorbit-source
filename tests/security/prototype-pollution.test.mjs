/**
 * Security assessment SA-05: a polluted Object.prototype must not switch SQLOrbit on in production,
 * supply dashboard credentials or loosen any security option. The scenario runs in a child process
 * (fixtures/polluted-prototype.mjs) so the pollution cannot affect other tests.
 *
 * Run: npm run test:unit (after npm run build)
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const fixture = fileURLToPath(new URL('./fixtures/polluted-prototype.mjs', import.meta.url));

describe('SA-05: options are read as own properties only', () => {
  const out = JSON.parse(execFileSync(process.execPath, [fixture], { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'production' } }).trim().split('\n').pop());

  it('the production guard ignores inherited switches and an inherited NODE_ENV', () => {
    assert.equal(out.defaultProcessEnv, false);
    assert.equal(out.explicitEmptyEnv, false);
    assert.equal(out.inheritedSwitches, false);
    assert.equal(out.nestInheritedOptions, false);
  });

  it('collector options fall back to their defaults, not to inherited values', () => {
    assert.equal(out.inheritedIgnoreQueries, 0);
    assert.equal(out.inheritedMaxInputLength, 50_000);
  });

  it('every dashboard entry point refuses to start without its own authentication', () => {
    assert.deepEqual(out.handlerWithoutOwnAuth, { ok: false, error: 'SQLOrbitConfigError' });
    assert.deepEqual(out.httpWithoutOwnAuth, { ok: false, error: 'SQLOrbitConfigError' });
    assert.deepEqual(out.nestWithoutOwnAuth, { ok: false, error: 'SQLOrbitConfigError' });
  });

  it('inherited token, hosts, cookie, session and limiter settings have no effect', () => {
    assert.equal(out.attackerBearer, 401);
    assert.equal(out.attackerHost, 403);
    assert.match(out.cookie, /; Secure/);
    assert.match(out.cookie, /Max-Age=28800\b/);
    assert.equal(out.lockedAfterDefaultLimit, 429);
  });

  it('listen() stays on loopback', () => {
    assert.equal(out.listenAddress, '127.0.0.1');
    assert.equal(out.listenAllInterfaces, 'SQLOrbitConfigError');
  });

  it('remote access stays disabled: no inherited allowRemote or peerAddress (SA-02)', () => {
    assert.equal(out.remotePeer, 403);
    assert.equal(out.inheritedPeer, 403);
  });
});
