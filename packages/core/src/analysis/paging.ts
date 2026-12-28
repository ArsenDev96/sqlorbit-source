import type { PagingClause, ParameterSet } from '../params';
import { forgetLastMatch } from '../sql/normalize';

/**
 * Pagination detection for the N+1 heuristic.
 *
 * A loop that pages through one result set repeats a SELECT shape with
 * different paging values; that is not an N+1 pattern. Two styles are
 * recognised on normalized SQL:
 *  - offset: `OFFSET ?` or MySQL's `LIMIT ?, ?`
 *  - keyset: `<col> > ?` (or <, >=, <=) where `<col>` is also the first
 *    ORDER BY column, together with `LIMIT ?`
 */
export type Paging = 'offset' | 'keyset';

const RANGE_OPERATORS = new Set(['>', '<', '>=', '<=']);

/** Classifies normalized SQL (as rendered by normalizeSql). Linear in the SQL length. */
export function pagingOf(sql: string): Paging | undefined {
  try {
    return readPaging(sql);
  } finally {
    // The whole normalized statement, beyond what the store keeps of it, would stay the last RegExp subject (PRD-01, PRD-07).
    forgetLastMatch();
  }
}

function readPaging(sql: string): Paging | undefined {
  // Quoted names stay in the normalized SQL, and one can hold these words.
  const unquoted = sql.replace(/"[^"]*"|`[^`]*`/g, '""');
  if (/\bOFFSET \?/.test(unquoted) || /\bLIMIT \?, \?/.test(unquoted)) return 'offset';
  const orderAt = sql.lastIndexOf('ORDER BY ');
  if (orderAt === -1 || !sql.includes('LIMIT ?')) return undefined;
  const firstOrderColumn = sql.slice(orderAt + 9).split(' ', 1)[0]?.replace(/,$/, '');
  if (!firstOrderColumn) return undefined;
  // normalizeSql separates tokens with single spaces, except after "(" and around ".".
  const words = sql.slice(0, orderAt).split(' ');
  for (let i = 0; i + 2 < words.length; i++) {
    if (RANGE_OPERATORS.has(words[i + 1] as string) && words[i + 2]?.startsWith('?') && (words[i] as string).replace(/^\(+/, '') === firstOrderColumn) {
      return 'keyset';
    }
  }
  return undefined;
}

/**
 * One paging value: a number or a placeholder. Placeholders are positional (`?`), numbered (`$n`, `?n`) or named (`:name`, `@name`, `$name`): mysql2's
 * `namedPlaceholders`, and SQLite's named parameters, reach the driver unexpanded (DI-1).
 */
const VALUE = String.raw`(?:\?\d*|\$\d+|[:@$][A-Za-z_][\w$]*|\d+)`;
/** The values of a clause, each as one whole token: `:row$2` is one name, and there is no `$2` in it. */
const VALUES = new RegExp(VALUE, 'g');

/**
 * Trailing paging clause of raw SQL: `LIMIT a, b`, `LIMIT a OFFSET b`, `OFFSET b`, optionally
 * with `ROWS` / `FETCH NEXT n ROWS ONLY`. Values are numbers or placeholders (see {@link VALUE}).
 * Applied to the last 200 characters only, so the cost does not depend on the statement length.
 */
const PAGING_CLAUSE = new RegExp(
  String.raw`\s(?:LIMIT\s+${VALUE}\s*,\s*${VALUE}|(?:LIMIT\s+(?:${VALUE}|ALL)\s+)?OFFSET\s+${VALUE}(?:\s+ROWS?)?(?:\s+FETCH\s+(?:FIRST|NEXT)\s+${VALUE}\s+ROWS?\s+ONLY)?)\s*;?\s*$`,
  'i',
);

/**
 * The names under which an object can hold the value of a named placeholder: as it is written (`:a`; node:sqlite, sql.js) or without its first character (`a`;
 * mysql2, better-sqlite3, node:sqlite). Never with another first character: `:a` and `@a` are two parameters in SQLite, which share a value only through `a`.
 */
const namedKeys = (placeholder: string): string[] => [placeholder, placeholder.slice(1)];

/** The number of a numbered placeholder, `$1` or `?1`. */
const numberOf = (placeholder: string): number | undefined => (/^[$?]\d+$/.test(placeholder) ? Number(placeholder.slice(1)) : undefined);

/**
 * The trailing paging clause of raw SQL: the text without it and the parameters that it alone binds, or undefined when no such clause can be isolated.
 * Used to tell a pagination loop (only the paging values change) from per-row queries that happen to be paginated. Of the parameters only their kind
 * and number are used here. Their values and names are read by the digest, within its budget (A-2, params.ts).
 *
 * `bindings`: the placeholders of the whole text in their order, as the tokenizer read them (RecordingRead.bindings).
 */
export function pagingClause(sql: string, parameters: ParameterSet, bindings: readonly string[]): PagingClause | undefined {
  try {
    return readClause(sql, parameters, bindings);
  } finally {
    // `sql` is the literal-preserving text: as the last RegExp subject it would keep the statement's literal values reachable (PRD-07).
    forgetLastMatch();
  }
}

function readClause(sql: string, parameters: ParameterSet, bindings: readonly string[]): PagingClause | undefined {
  const tailStart = Math.max(0, sql.length - 200);
  const match = PAGING_CLAUSE.exec(sql.slice(tailStart));
  if (!match) return undefined;
  const values = match[0].match(VALUES) ?? [];
  const rest = sql.slice(0, tailStart + match.index);
  const placeholders = values.filter((v) => !/^\d/.test(v));
  const positional = placeholders.filter((v) => v === '?').length;
  // What the rest of the statement binds selects rows, whether the clause binds it too or not: it stays with the row.
  const inRow = bindings.slice(0, bindings.length - placeholders.length);
  if (parameters.kind === 'named' && placeholders.length && !positional) {
    // Bound by name, from an object; the other values keep their names. Which of these names the object has is found where its
    // names are read. One that the rest of the statement can take its value from as well is not held, whichever placeholder gets it there.
    const ofRow = new Set(inRow.flatMap(namedKeys));
    return { sql: rest, held: new Set(placeholders.flatMap(namedKeys).filter((key) => !ofRow.has(key))), literals: undefined };
  }
  const numbered = placeholders.map(numberOf).filter((n) => n !== undefined);
  // Mixed styles in one clause, or names without an object: which values it binds is not known.
  if (placeholders.length !== (positional || numbered.length)) return undefined;
  const ofRow = new Set(inRow.map(numberOf));
  const isOfRow = (index: number) => ofRow.has(index + 1);
  /** The indexes of the last `n` parameters, in order. */
  const last = (length: number, n: number) => Array.from({ length: Math.min(n, length) }, (_, i) => length - Math.min(n, length) + i);
  if (placeholders.length === 0) {
    // Literal paging values. mysql2's query() formats the values into the SQL and still reports them as parameters, so a pagination loop's
    // moving OFFSET would stay in the parameters and every page would count as another row (DI-6). Values at the end of the parameter list
    // equal to the clause's, in order, are the clause's: they go with it. Anything else stays, so a fixed "LIMIT 10 OFFSET 20" keeps the bound values.
    // Whether they are equal is decided where the values are read. Each "?" of the rest takes one parameter: only what is left over can be the clause's.
    const ofPlaceholders = inRow.filter((b) => b.startsWith('?') && numberOf(b) === undefined).length;
    if (parameters.kind === 'list' && parameters.count - ofPlaceholders >= values.length) {
      const held = last(parameters.count, values.length);
      if (!held.some(isOfRow)) return { sql: rest, held: new Set(held), literals: values };
    }
    return { sql: rest, held: new Set(), literals: undefined };
  }
  if (parameters.kind !== 'list') return undefined;
  const { count } = parameters;
  const held = positional ? last(count, positional) : numbered.map((n) => n - 1).filter((i) => i >= 0 && i < count);
  return { sql: rest, held: new Set(held.filter((i) => !isOfRow(i))), literals: undefined };
}
