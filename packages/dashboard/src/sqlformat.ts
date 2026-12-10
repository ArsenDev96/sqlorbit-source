/**
 * Display-only formatting of *normalized* SQL: one major clause per line and,
 * for the SELECT list, one column per line. Only whitespace is changed; the
 * fingerprint and the API keep the single-line form.
 *
 * Input is SQLOrbit-normalized SQL (keywords upper-case, no string literals),
 * so quoted identifiers (`...`, "...") are the only spans to skip.
 */

const CLAUSES = [
  'SELECT',
  'FROM',
  'WHERE',
  'GROUP BY',
  'HAVING',
  'ORDER BY',
  'LIMIT',
  'OFFSET',
  'INNER JOIN',
  'LEFT JOIN',
  'RIGHT JOIN',
  'CROSS JOIN',
  'LEFT OUTER JOIN',
  'RIGHT OUTER JOIN',
  'JOIN',
  'UNION ALL',
  'UNION',
  'VALUES',
  'SET',
  'ON DUPLICATE KEY UPDATE',
  'RETURNING',
].sort((a, b) => b.length - a.length); // longest match first

function isWordChar(ch: string | undefined): boolean {
  return ch !== undefined && /[A-Za-z0-9_$]/.test(ch);
}

export function formatSql(sql: string): string {
  let out = '';
  let depth = 0;
  let inSelectList = false;
  let i = 0;
  const n = sql.length;
  const newline = (indent: string) => {
    out = out.replace(/ +$/, '');
    if (out.length) out += `\n${indent}`;
  };
  while (i < n) {
    const ch = sql[i] as string;
    if (ch === '`' || ch === '"') {
      const close = sql.indexOf(ch, i + 1);
      const end = close === -1 ? n : close + 1;
      out += sql.slice(i, end);
      i = end;
      continue;
    }
    if (ch === '(') depth++;
    if (ch === ')') depth = Math.max(0, depth - 1);
    if (depth === 0 && !isWordChar(sql[i - 1])) {
      const clause = CLAUSES.find((c) => sql.startsWith(c, i) && !isWordChar(sql[i + c.length]));
      if (clause) {
        newline('');
        out += clause;
        i += clause.length;
        inSelectList = clause === 'SELECT';
        if (inSelectList) {
          // Keep modifiers such as DISTINCT on the SELECT line.
          const mod = /^ (DISTINCT|SQL_CALC_FOUND_ROWS|STRAIGHT_JOIN)\b/.exec(sql.slice(i));
          if (mod) {
            out += mod[0];
            i += mod[0].length;
          }
          newline('  ');
          if (sql[i] === ' ') i++;
        }
        continue;
      }
    }
    if (depth === 0 && inSelectList && ch === ',') {
      out += ',';
      newline('  ');
      i++;
      if (sql[i] === ' ') i++;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}
