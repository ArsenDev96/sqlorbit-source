import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { AdapterClaims, MYSQL_CLAIM, SQLOrbit, SQLOrbitConfigError } from '@sqlorbit/core';

describe('AdapterClaims', () => {
  it('refuses a second owner, allows the same owner repeatedly, releases by count', () => {
    const c = new AdapterClaims();
    const a1 = c.claim('scope', 'a');
    const a2 = c.claim('scope', 'a');
    assert.equal(c.holder('scope'), 'a');
    assert.throws(() => c.claim('scope', 'b'), (e: unknown) => e instanceof SQLOrbitConfigError && /b cannot be attached: a already records scope queries/.test(e.message));
    a1();
    a1(); // idempotent
    assert.equal(c.holder('scope'), 'a', 'still held by the second claim');
    assert.throws(() => c.claim('scope', 'b'), SQLOrbitConfigError);
    a2();
    assert.equal(c.holder('scope'), undefined);
    const b = c.claim('scope', 'b');
    assert.equal(c.holder('scope'), 'b');
    a2(); // a stale release of the old owner does not free the new owner's claim
    assert.equal(c.holder('scope'), 'b');
    b();
  });

  it('keeps scopes independent; every SQLOrbit has its own claims', () => {
    const c = new AdapterClaims();
    c.claim('x', 'a');
    c.claim('y', 'b');
    assert.equal(c.holder('x'), 'a');
    assert.equal(c.holder('y'), 'b');
    const l1 = new SQLOrbit({ enabled: true }, undefined, { NODE_ENV: 'test' });
    const l2 = new SQLOrbit({ enabled: true }, undefined, { NODE_ENV: 'test' });
    l1.claims.claim(MYSQL_CLAIM, 'a');
    assert.doesNotThrow(() => l2.claims.claim(MYSQL_CLAIM, 'b'));
  });
});
