/**
 * Scans SQLOrbit's diagnostic output for SQL literals that should have been removed, without false positives from its own numbers.
 *
 * SQL text only ever reaches the output as strings, so the scan reads strings only: every string value and every object key, at any depth. Numbers
 * (durations, timestamps, counts, histogram bounds) are metadata, and a timing of 0.42 ms must not read as the literal 42 (a CI run on Windows, Node
 * 22: `/lit_marker|42/` over `JSON.stringify(snapshot)` matched a duration). A numeric literal is matched as a token, so the 42 in 0.42, 420, 1042
 * or a hex digest is not it, while `n = 42`, `(42)`, `-42` and a bare `42` are.
 */

/** Where a literal was found: the path of the string, and the string itself. */
export interface LiteralHit {
  path: string;
  text: string;
}

/** A numeric literal as a token: not preceded or followed by a word character or a dot. */
export function numericToken(literal: number | string): RegExp {
  return new RegExp(`(?<![\\w.])${String(literal).replace(/[.]/g, '\\.')}(?![\\w.])`);
}

/** Every string value and object key in a JSON-shaped value, with its path. */
export function stringsOf(value: unknown, path = '$', out: LiteralHit[] = []): LiteralHit[] {
  if (typeof value === 'string') out.push({ path, text: value });
  else if (Array.isArray(value)) value.forEach((v, i) => stringsOf(v, `${path}[${i}]`, out));
  else if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      out.push({ path: `${path}{key}`, text: k });
      stringsOf(v, `${path}.${k}`, out);
    }
  }
  return out;
}

/** Every string in `value` matching one of `patterns`. Serialized first, so it scans what an API response would carry. */
export function findLiterals(value: unknown, patterns: RegExp[]): LiteralHit[] {
  const serialized: unknown = JSON.parse(JSON.stringify(value) ?? 'null');
  return stringsOf(serialized).filter((s) => patterns.some((p) => p.test(s.text)));
}

/** Replaces every number in a JSON-shaped value with `n`, keeping its shape. For controls: timing values must not trigger the scan. */
export function withEveryNumber(value: unknown, n: number): unknown {
  if (typeof value === 'number') return n;
  if (Array.isArray(value)) return value.map((v) => withEveryNumber(v, n));
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withEveryNumber(v, n)]));
  return value;
}
