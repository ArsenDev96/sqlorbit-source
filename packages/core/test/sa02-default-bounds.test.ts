import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { setup, TOKEN, WINDOW_MS } from './dashboard-helpers';

/**
 * SA-02, acceptance condition 4 (the internal remediation record, section 4): "The revised limiter, its bounds and its tests are preserved."
 * The documented bounds are those of the dashboard handler's defaults: 10 failures per client per 15-minute window, 1 000 tracked addresses, then
 * 4 096 networks (IPv4 /24, IPv6 /48), then one shared window, so at most (1 000 + 4 096 + 1) × 10 = 50 970 guesses per window in total
 * (the release criteria, section 5; SECURITY.md, "Availability trade-off of that policy (SA-02)").
 *
 * login-saturation.test.ts proves the formula with small tables. Until this file, no test pinned the defaults the handler actually uses, so
 * raising one of them would have raised the documented guess bound without any test failing. This file drives the real handler, with no limiter
 * option set, from addresses each in its own /24 (the worst case for the network table).
 */
const MAX_GUESSES = (1000 + 4096 + 1) * 10;
const address = (i: number) => `${10 + ((i >> 16) & 127)}.${(i >> 8) & 255}.${i & 255}.1`;

describe('SA-02 condition 4: the default limiter bounds of the dashboard handler', () => {
  it(`wrong tokens from new networks are accepted at most ${MAX_GUESSES} times per window; then every new client is refused`, async () => {
    const { clock, login } = setup();
    let accepted = 0;
    let lastAddress = 0;
    for (let i = 0; i < 6_000; i++) {
      lastAddress = i;
      let refused = false;
      for (let k = 0; k < 11; k++) {
        const r = await login(address(i));
        if (r.status === 429) {
          refused = true;
          break;
        }
        assert.equal(r.status, 401, `address ${i}, attempt ${k}`);
        accepted++;
      }
      if (refused && accepted >= MAX_GUESSES) break;
    }
    assert.equal(accepted, MAX_GUESSES, 'the default tables and failure limit give exactly the documented bound');
    assert.ok(lastAddress < 6_000 - 1, 'saturation was reached before the addresses ran out');

    // The documented residual: once both tables and the shared window are spent, a new client in a new network is refused, the right token too.
    assert.equal((await login('203.0.113.9', TOKEN)).status, 429);
    // Everything is reclaimed when the window ends.
    clock.t += WINDOW_MS;
    assert.equal((await login('203.0.113.9', TOKEN)).status, 200);
  });
});
