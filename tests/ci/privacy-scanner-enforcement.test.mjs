/**
 * The CI side of the real-scanner controls (tests/release/privacy-scanners-real.test.mjs). ci.yml sets
 * SQLORBIT_PRIVACY_SCANNERS=required for npm test and pins the scanner images by digest; these checks keep that
 * setting, the code that honours it and the gate's own pins (SCANNER_PINS in scripts/release/privacy.mjs) together, so
 * that a workflow setting nothing reads, or a pin that differs between CI and the gate, fails CI.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SCANNER_IMAGES, SCANNER_PINS } from '../../scripts/release/privacy.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const ci = readFileSync(join(repoRoot, '.github', 'workflows', 'ci.yml'), 'utf8');
const REAL = 'tests/release/privacy-scanners-real.test.mjs';

/** The block of job `id` in ci.yml: from "  id:" to the next job key at the same indentation, or the end. */
const job = (id) => {
  const m = new RegExp(`^  ${id}:\\n([\\s\\S]*?)(?=^  [A-Za-z0-9_-]+:\\n|(?![\\s\\S]))`, 'm').exec(ci);
  assert.ok(m, `ci.yml has a ${id} job`);
  return m[1];
};

describe('privacy scanners in CI', () => {
  it('every SQLORBIT_PRIVACY_SCANNERS value in ci.yml is a mode the real-scanner test reads', () => {
    const values = [...ci.matchAll(/SQLORBIT_PRIVACY_SCANNERS:\s*(\S+)/g)].map((m) => m[1].replace(/^['"]|['"]$/g, ''));
    assert.ok(values.length >= 1, 'ci.yml sets SQLORBIT_PRIVACY_SCANNERS');
    const real = readFileSync(join(repoRoot, ...REAL.split('/')), 'utf8');
    assert.match(real, /process\.env\.SQLORBIT_PRIVACY_SCANNERS/, 'the real-scanner test reads SQLORBIT_PRIVACY_SCANNERS');
    const modes = /const MODES = \[([^\]]*)\]/.exec(real)?.[1].match(/'([^']+)'/g)?.map((s) => s.slice(1, -1)) ?? [];
    assert.deepEqual(modes, ['required', 'optional']);
    for (const v of values) assert.ok(modes.includes(v), `${v} is a mode the real-scanner test knows`);
  });

  it('the linux job pins both images before npm test, and runs npm test with the scanners required', () => {
    const linux = job('linux');
    const pin = linux.indexOf('name: Pinned privacy scanners (by digest)');
    const test = linux.search(/- name: [^\n]*\n\s+run: npm test\n\s+env:\n\s+SQLORBIT_PRIVACY_SCANNERS: required\n/);
    assert.ok(pin >= 0, 'the linux job pins the scanner images');
    assert.ok(test > pin, 'npm test runs after the pin step, with SQLORBIT_PRIVACY_SCANNERS: required');
  });

  it('ci.yml pins exactly the images, digests and image IDs the gate trusts', () => {
    const pins = Object.fromEntries([...job('linux').matchAll(/^\s*pin (\S+) (sha256:[0-9a-f]{64}) (sha256:[0-9a-f]{64}) (\S+)\s*$/gm)]
      .map((m) => [`${m[1]}:${m[4]}`, { digest: m[2], imageId: m[3] }]));
    assert.deepEqual(Object.keys(pins).sort(), Object.values(SCANNER_IMAGES).sort());
    for (const [name, p] of Object.entries(SCANNER_PINS)) {
      assert.equal(p.image, SCANNER_IMAGES[name]);
      assert.deepEqual(pins[p.image], { digest: p.digest, imageId: p.imageId }, `${name}: ci.yml and SCANNER_PINS agree`);
    }
  });

  it('npm test runs the real-scanner test file', () => {
    const unit = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')).scripts['test:unit'];
    assert.match(unit, /"tests\/release\/\*\.test\.mjs"/);
    assert.match(REAL, /^tests\/release\/[^/]+\.test\.mjs$/);
  });
});
