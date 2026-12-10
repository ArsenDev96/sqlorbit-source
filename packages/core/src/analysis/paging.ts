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
  if (/\bOFFSET \?/.test(sql) || /\bLIMIT \?, \?/.test(sql)) return 'offset';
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
 * One paging value: a number or a placeholder. Placeholders are positional (`?`), numbered (`$n`) or named (`:name`, `@name`, `$name`): mysql2's
 * `namedPlaceholders`, and SQLite's named parameters, reach the driver unexpanded (DI-1).
 */
const VALUE = String.raw`(?:\?|\$\d+|[:@$][A-Za-z_][\w$]*|\d+)`;

/**
 * Trailing paging clause of raw SQL: `LIMIT a, b`, `LIMIT a OFFSET b`, `OFFSET b`, optionally
 * with `ROWS` / `FETCH NEXT n ROWS ONLY`. Values are numbers or placeholders (see {@link VALUE}).
 * Applied to the last 200 characters only, so the cost does not depend on the statement length.
 */
const PAGING_CLAUSE = new RegExp(
  String.raw`\s(?:LIMIT\s+${VALUE}\s*,\s*${VALUE}|(?:LIMIT\s+(?:${VALUE}|ALL)\s+)?OFFSET\s+${VALUE}(?:\s+ROWS?)?(?:\s+FETCH\s+(?:FIRST|NEXT)\s+${VALUE}\s+ROWS?\s+ONLY)?)\s*;?\s*$`,
  'i',
);

/** The keys a named placeholder may be bound under: `:a` is `a` for mysql2, and `a`, `:a` or `@a` for SQLite drivers. */
function namedKeys(placeholder: string): string[] {
  const name = placeholder.slice(1);
  return [name, placeholder, `:${name}`, `@${name}`, `$${name}`];
}

/**
 * Raw SQL and parameters with the trailing paging clause and its bound values removed, or
 * undefined when no such clause can be isolated. Used to tell a pagination loop (only the
 * paging values change) from per-row queries that happen to be paginated.
 */
export function withoutPaging(sql: string, parameters: unknown): { sql: string; parameters: unknown } | undefined {
  const tailStart = Math.max(0, sql.length - 200);
  const match = PAGING_CLAUSE.exec(sql.slice(tailStart));
  if (!match) return undefined;
  const clause = match[0];
  const rest = sql.slice(0, tailStart + match.index);
  const positional = (clause.match(/\?/g) ?? []).length;
  const numbered = [...clause.matchAll(/\$(\d+)/g)].map((m) => Number(m[1]) - 1);
  const named = [...clause.matchAll(/[:@$][A-Za-z_][\w$]*/g)].map((m) => m[0]);
  const kinds = (positional ? 1 : 0) + (numbered.length ? 1 : 0) + (named.length ? 1 : 0);
  if (kinds === 0) {
    // Literal paging values. mysql2's query() formats the values into the SQL and still reports them as parameters, so a pagination loop's
    // moving OFFSET would stay in the parameters and every page would count as another row (DI-6). Values at the end of the parameter list
    // equal to the clause's, in order, are the clause's: they go with it. Anything else stays, so a fixed "LIMIT 10 OFFSET 20" keeps the bound values.
    const literals = [...clause.matchAll(/\d+/g)].map((m) => m[0]);
    if (Array.isArray(parameters) && literals.length && parameters.length >= literals.length) {
      const tail = parameters.slice(parameters.length - literals.length);
      if (tail.every((v, i) => (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'string') && String(v) === literals[i])) {
        return { sql: rest, parameters: parameters.slice(0, parameters.length - literals.length) };
      }
    }
    return { sql: rest, parameters };
  }
  // Mixed styles in one clause: which values it binds is not known.
  if (kinds > 1) return undefined;
  if (named.length) {
    // Named values are bound by name, from an object; the other values keep their names.
    if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) return undefined;
    const drop = new Set(named.flatMap(namedKeys));
    const kept: Record<string, unknown> = {};
    for (const key of Object.keys(parameters)) if (!drop.has(key)) kept[key] = (parameters as Record<string, unknown>)[key];
    return { sql: rest, parameters: kept };
  }
  if (!Array.isArray(parameters)) return undefined;
  if (positional) return { sql: rest, parameters: parameters.slice(0, Math.max(0, parameters.length - positional)) };
  return { sql: rest, parameters: parameters.filter((_, i) => !numbered.includes(i)) };
}
