/**
 * Regression guard for GHSA-q7qp-rjg7-q26m (CVE-2026-113872, high): `multer` >= 2.0.0, < 2.5.0 crashes the
 * process when a request is aborted while an asynchronous `fileFilter` is pending. Patched in multer 2.5.0.
 *
 * Remediated 2026-11-11 by moving the lockfile from `@nestjs/platform-express` 11.2.8 (which pins multer 2.4.0) to
 * 11.2.9 (which pins 2.5.0), within the declared `^11` ranges; record:
 * the internal remediation record (not published).
 *
 * The CI dependency gate (tests/security/audit-gate.mjs) still carries the earlier exception for the exact old chain
 * (platform-express 11.2.8 + multer 2.4.0), superseded and pending owner review. It would accept that chain again
 * with a warning; this test does not: it reads the repository's own lockfile and fails if any resolved multer is in
 * the vulnerable range, wherever it is installed.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));

/** [major, minor, patch] of an exact version, or null for anything else (a range, a tag, a pre-release). */
const parse = (v) => (typeof v === 'string' && /^\d+\.\d+\.\d+$/.test(v) ? v.split('.').map(Number) : null);
const below = (a, b) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
/** GHSA-q7qp-rjg7-q26m's affected range, >= 2.0.0 < 2.5.0. A version that is not exact counts as affected. */
const vulnerable = (v) => {
  const p = parse(v);
  return p === null || (below(p, [2, 0, 0]) >= 0 && below(p, [2, 5, 0]) < 0);
};
const entries = (name) => Object.entries(lock.packages ?? {}).filter(([path]) => path === `node_modules/${name}` || path.endsWith(`/node_modules/${name}`));

describe('GHSA-q7qp-rjg7-q26m (multer) stays remediated in package-lock.json', () => {
  it('the affected-range check itself: 2.0.0 to 2.4.x are vulnerable, 2.5.0 and later are not', () => {
    for (const v of ['2.0.0', '2.3.9', '2.4.0', '2.4.1']) assert.equal(vulnerable(v), true, v);
    for (const v of ['2.5.0', '2.5.1', '2.10.0', '3.0.0']) assert.equal(vulnerable(v), false, v);
    for (const v of ['^2.4.0', '2.5.0-rc.1', undefined]) assert.equal(vulnerable(v), true, `not an exact version: ${v}`);
  });

  it('no resolved multer is in the vulnerable range, at any path', () => {
    const multer = entries('multer');
    assert.ok(multer.length > 0, 'multer is in the lockfile (through @nestjs/platform-express); if it is removed entirely, revisit this test');
    for (const [path, entry] of multer) assert.equal(vulnerable(entry.version), false, `${path} resolves multer ${entry.version}, inside GHSA-q7qp-rjg7-q26m's range >=2.0.0 <2.5.0`);
  });

  it('every @nestjs/platform-express resolved is 11.2.9 or later, and pins a patched multer', () => {
    const express = entries('@nestjs/platform-express');
    assert.ok(express.length > 0);
    for (const [path, entry] of express) {
      const p = parse(entry.version);
      assert.ok(p !== null && below(p, [11, 2, 9]) >= 0, `${path} is ${entry.version}; 11.2.6 to 11.2.8 pin the vulnerable multer 2.4.0`);
      assert.equal(vulnerable(entry.dependencies?.multer), false, `${path} requires multer ${entry.dependencies?.multer}`);
    }
  });
});
