import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeSql } from '@sqlorbit/core';
import { assertTimeInProportion } from './helpers';

/**
 * G1 verification finding G1-03: a SQLite parameter followed by "(" scanned to the next space or
 * ")" and, when there was none, started over at the next "(": quadratic in the input length (1.6 s
 * for 50 000 characters of "$a("). Every dialect must stay linear on inputs built from repeated
 * fragments. The guard compares times at 12 500 and 50 000 characters on the same machine, so it
 * does not depend on machine speed: linear work grows about 4x, quadratic work about 16x.
 */
function fastest(sql: string, dialect: 'sqlite' | 'postgres' | 'mysql' | 'generic'): number {
  let best = Infinity;
  for (let i = 0; i < 5; i++) {
    const t = performance.now();
    normalizeSql(sql, { dialect });
    best = Math.min(best, performance.now() - t);
  }
  return best;
}

const FRAGMENTS = ['$a(', '@a(', ':a(', '$a::b(', '$a(b', '$a(b c', '[a', "'", '"', '/*', '$$', '$a$', '`', '?1(', 'x(', '1e', '0x', '--'];

describe('G1-03: normalization stays linear on adversarial SQLite input', () => {
  it('"$a(" repeated to the default input limit is normalized quickly', () => {
    const sql = `SELECT ${'$a('.repeat(50_000 / 3)}`;
    const ms = fastest(sql, 'sqlite');
    assert.ok(ms < 250, `${ms.toFixed(1)} ms for 50 000 characters (was about 1 600 ms)`);
  });

  for (const dialect of ['sqlite', 'postgres', 'mysql'] as const) {
    it(`${dialect}: time grows linearly for every repeated fragment`, () => {
      for (const f of FRAGMENTS) {
        const small = `SELECT ${f.repeat(Math.ceil(12_500 / f.length))}`;
        const large = `SELECT ${f.repeat(Math.ceil(50_000 / f.length))}`;
        assertTimeInProportion((sql) => normalizeSql(sql, { dialect }), small, large, JSON.stringify(f));
      }
    });
  }

  it('the fix keeps redacting: Tcl-style suffixes with quotes still fail closed, values never survive', () => {
    assert.match(normalizeSql("SELECT $a('ZQX1Q')", { dialect: 'sqlite' }).sql, /rest redacted/);
    assert.equal(normalizeSql('SELECT $a(b) , 42', { dialect: 'sqlite' }).sql, 'SELECT ?, ?');
    assert.equal(normalizeSql("SELECT $a( 'ZQX2Q'", { dialect: 'sqlite' }).sql.includes('ZQX2Q'), false);
    const many = normalizeSql(`SELECT ${"$a( 'ZQX3Q', ".repeat(2000)}1`, { dialect: 'sqlite' }).sql;
    assert.equal(many.includes('ZQX3Q'), false);
  });
});

/**
 * Independent review finding F1 (SRC-01 follow-up): closing a SQLite CREATE TABLE body copied its provisionally kept
 * names into the enclosing body, so `CREATE TABLE t ("a",` nested D times copied D(D-1)/2 names (2.8 million at
 * 50 000 characters, 27 ms against 4 ms for flat input). The first test counts work instead of timing it: every
 * element pushed onto any array during normalization (the fixed code pushes each kept name once; the old code pushed
 * it again at every enclosing level). The count is deterministic, so it does not depend on machine speed.
 */
describe('F1: nested SQLite groups do not copy names per nesting level', () => {
  const unit = 'CREATE TABLE t ("a",';
  const nested = (chars: number) => {
    const depth = Math.floor(chars / (unit.length + 1));
    return { sql: unit.repeat(depth) + ')'.repeat(depth), depth };
  };
  const flat = (chars: number) => `CREATE TABLE t (${'"a",'.repeat(Math.floor((chars - 20) / 4))}"a")`;
  const pushed = (sql: string): number => {
    const original = Array.prototype.push;
    let count = 0;
    Array.prototype.push = function (this: unknown[], ...items: unknown[]) {
      count += items.length;
      return original.apply(this, items);
    };
    try {
      normalizeSql(sql, { dialect: 'sqlite' });
    } finally {
      Array.prototype.push = original;
    }
    return count;
  };

  it('elements pushed grow linearly with nesting depth (12 500 / 25 000 / 50 000 characters)', () => {
    const counts = [12_500, 25_000, 50_000].map((chars) => ({ chars, nested: pushed(nested(chars).sql), flat: pushed(flat(chars)) }));
    for (const c of counts) {
      // Measured after the fix: 0.81 per character nested, 1.25 flat. Before: 15, 29 and 57 per character nested.
      assert.ok(c.nested <= 2 * c.chars, `${c.chars} characters nested: ${c.nested} elements pushed`);
      assert.ok(c.nested <= 2 * c.flat, `${c.chars} characters: nested ${c.nested} vs flat ${c.flat}`);
    }
    const [small, , large] = counts as [(typeof counts)[0], (typeof counts)[0], (typeof counts)[0]];
    assert.ok(large.nested <= 5 * small.nested, `4x the input: ${small.nested} -> ${large.nested} (quadratic work grows about 16x)`);
  });

  it('nested bodies time like flat input of the same length (50 000 characters)', () => {
    const run = (sql: string) => normalizeSql(sql, { dialect: 'sqlite' });
    assertTimeInProportion(run, flat(50_000), nested(50_000).sql, 'nested against flat, same length', 3);
    assertTimeInProportion(run, nested(12_500).sql, nested(50_000).sql, 'nested, 4x the input');
  });

  it('a nesting that is no form of CREATE TABLE is withheld, and a cut one keeps no name either', () => {
    const { sql } = nested(50_000);
    assert.equal(normalizeSql(sql, { dialect: 'sqlite' }).classification, 'withheld');
    // One closing parenthesis missing: the outermost body is unclosed, so every name it holds goes back to "?".
    const cut = normalizeSql(sql.slice(0, -1), { dialect: 'sqlite' }).sql;
    assert.equal(cut.includes('"a"'), false);
    const semicolon = normalizeSql(`${sql.slice(0, -1)}; SELECT 1`, { dialect: 'sqlite' }).sql;
    assert.equal(semicolon.includes('"a"'), false);
  });
});
