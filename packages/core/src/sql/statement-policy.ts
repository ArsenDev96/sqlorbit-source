import type { Token } from './normalize';
import { conditionalTailAt, contextOf, matchesStatement, nameOnlyAt, utilityOptionsEnd, type ClauseContext } from './clause-grammar';

/**
 * The statement policy: which statements keep their structure at all (SRC-01, fail closed).
 *
 * Bare words in SQL are names only in some positions, and which positions depends on the engine, its version and the statement. Rules that
 * looked for known value positions and kept everything else failed repeatedly, at statement level (`ALTER ROLE U&"r" SET k = word`) and then
 * inside recognized statements (`ALTER TABLE t ADD b INT AS (a), SECONDARY_ENGINE = word`). So the default is the other way round, at every level:
 *
 *   recognized  DML, transaction control, and statements ALL of whose clauses match a form in clause-grammar.ts. Literals are `?` as everywhere;
 *               identifiers stay; known value positions are redacted, here or by the dialect's rules in normalize.ts.
 *   withheld    everything else: no text of it is kept, only a fixed label. Labels are constants in this file, never slices of the input.
 *
 * The end of a withheld statement is not known (a routine's body holds ";", so may a virtual table's arguments), so it takes the rest of the
 * input with it. An engine label that is on no list never reaches this file: see normalizeSql.
 *
 * Executable comments (MariaDB and MySQL): the server may run a comment's body or skip it, depending on its product and version, so a statement
 * with one has several possible readings. This code reads the visible tokens, which is safe only while the comment cannot change what they are:
 *   - before the first visible token (`/x*!CREATE*x/ TABLE …`) it may be the statement's head, so the head is not known;
 *   - holding ";", it may end the statement;
 *   - followed by visible tokens, it may change what they are, unless it holds only modifier words (`SELECT /x*!SQL_NO_CACHE*x/ a`);
 *   - after the last visible token, nothing it holds can change what was read, and it is dropped like any comment. The statement that ran may still be longer
 *     than what is shown, so no heuristic reads it, unless it holds only modifier words.
 * Each of the first three withholds the statement, whatever the comment's version number says.
 *
 * Withheld statements of one kind share a fingerprint, on purpose: a withheld statement adds only its fixed label to it (recognized, redacted
 * statements before it in the same input are part of the fingerprint too). A digest of their text, keyed
 * or not, would tell whether a guessed value is the one in a statement. They are read by no heuristic, and the store marks them, so the
 * dashboard does not present them as one statement shape.
 *
 * Cost: no recursion. A statement is checked in one pass with at most two wrappers (SET STATEMENT … FOR, EXPLAIN); more are withheld.
 */

export type PolicyDialect = 'mysql' | 'postgres' | 'sqlite';

export const STATEMENT_WITHHELD_NOTE = '/* statement withheld: not a recognized form */';

export interface PolicyResult {
  /** The recognized statements before the first withheld one, with what the policy redacted itself. */
  tokens: Token[];
  /** Fixed text standing for the first withheld statement and everything after it. */
  withheld: string | undefined;
  /** A comment the server may run was dropped after a statement's last visible token: what ran may be more than these tokens show. */
  droppedComment: boolean;
}

const isPunct = (t: Token | undefined, text: string): boolean => t?.type === 'punct' && t.text === text;
const wordOf = (t: Token | undefined): string => (t?.type === 'word' ? t.text.toLowerCase() : '');
const isName = (t: Token | undefined): boolean => t?.type === 'word' || t?.type === 'qident';
const words = (s: string): Set<string> => new Set(s.split(' '));

/**
 * The index after the name at `at`, or -1. A name is a word, quoted identifier or placeholder, PostgreSQL's U&"…" [UESCAPE '…'] (three to five
 * tokens here, one name to the server: finding F-1), and any of these qualified with ".".
 */
export function nameEnd(tokens: Token[], at: number): number {
  let k = at;
  for (;;) {
    if (wordOf(tokens[k]) === 'u' && isPunct(tokens[k + 1], '&') && tokens[k + 2]?.type === 'qident') {
      k += 3;
      if (wordOf(tokens[k]) === 'uescape' && tokens[k + 1]?.type === 'placeholder') k += 2;
    } else if (isName(tokens[k]) || tokens[k]?.type === 'placeholder') k++;
    else return -1;
    if (!isPunct(tokens[k], '.')) return k;
    k++;
  }
}

const TRANSACTION_WORDS = words('transaction work deferred immediate exclusive isolation level read write only committed uncommitted repeatable serializable deferrable not with consistent snapshot');
const END_WORDS = words('work transaction and no chain release prepared');
const SAVEPOINT_ENDERS = words('commit rollback end abort');

/** Everything after `from` is one of `allowed`, a "," or a placeholder. */
const onlyWords = (view: Token[], from: number, allowed: Set<string>): boolean => {
  for (let k = from; k < view.length; k++) {
    const t = view[k] as Token;
    if (t.type === 'placeholder' || isPunct(t, ',')) continue;
    if (!allowed.has(wordOf(t))) return false;
  }
  return true;
};

function transactionControl(view: Token[], head: string): boolean | undefined {
  if (head === 'begin') return onlyWords(view, 1, TRANSACTION_WORDS);
  if (head === 'start') return wordOf(view[1]) === 'transaction' && onlyWords(view, 2, TRANSACTION_WORDS);
  if (head === 'savepoint') return view.length === 2 && isName(view[1]);
  if (head === 'release') {
    const at = wordOf(view[1]) === 'savepoint' ? 2 : 1;
    return view.length === at + 1 && isName(view[at]);
  }
  if (SAVEPOINT_ENDERS.has(head)) {
    let k = 1;
    while (END_WORDS.has(wordOf(view[k]))) k++;
    if (wordOf(view[k]) === 'to') {
      k++;
      if (wordOf(view[k]) === 'savepoint') k++;
      return view.length === k + 1 && isName(view[k]);
    }
    return onlyWords(view, k, END_WORDS);
  }
  return undefined;
}

// Fixed labels. A word of the input reaches the output only as the constant found here.
const CREATE_LABELS = new Map<string, string>(
  ('aggregate cast collation conversion database domain event extension function group index language operator policy procedure publication role routine rule schema sequence server statistics subscription table tablespace transform trigger type user view').split(' ').map((w) => [w, w.toUpperCase()]),
);
for (const [first, label] of [['foreign', 'FOREIGN OBJECT'], ['text', 'TEXT SEARCH OBJECT'], ['virtual', 'VIRTUAL TABLE'], ['access', 'ACCESS METHOD'], ['materialized', 'MATERIALIZED VIEW'], ['resource', 'RESOURCE GROUP'], ['spatial', 'SPATIAL REFERENCE SYSTEM']] as Array<[string, string]>) CREATE_LABELS.set(first, label);
const HEAD_LABELS = new Map<string, string>(
  ('analyze attach backup begin binlog call change check checkpoint clone close cluster comment copy deallocate declare describe desc detach discard do execute exec explain fetch flush get grant handler help import install kill listen load lock move notify optimize pragma prepare purge reindex refresh rename repair reset resignal revoke set show shutdown signal start stop truncate uninstall unlisten unlock use vacuum xa').split(' ').map((w) => [w, w.toUpperCase()]),
);
const TABLE_MODIFIERS = words('temp temporary global local unlogged unique fulltext spatial online offline ignore recursive');

function labelOf(view: Token[]): string {
  const head = wordOf(view[0]);
  if (head === 'create' || head === 'alter' || head === 'drop') {
    let k = 1;
    if (wordOf(view[k]) === 'or' && wordOf(view[k + 1]) === 'replace') k += 2;
    while (TABLE_MODIFIERS.has(wordOf(view[k]))) k++;
    const label = CREATE_LABELS.get(wordOf(view[k]));
    const prefix = head.toUpperCase();
    return `${label ? `${prefix} ${label}` : prefix} ${STATEMENT_WITHHELD_NOTE}`;
  }
  const label = HEAD_LABELS.get(head);
  return label ? `${label} ${STATEMENT_WITHHELD_NOTE}` : STATEMENT_WITHHELD_NOTE;
}

const DML_HEADS = words('select with values insert update delete');
const EXPLAIN_WORDS = words('analyze analyse verbose extended partitions query plan');
const EXPLAIN_FORMATS = words('json traditional tree');
// What may stand after EXPLAIN on PostgreSQL besides DML.
const POSTGRES_EXPLAINED = words('execute declare create');
// What may follow TABLE t: the statement is a query, and nothing else is known to it.
const AFTER_TABLE = words('order limit offset into union except intersect for');

/** After EXPLAIN's own words at `at`, or -1 when it is not a form known. */
function afterExplain(c: ClauseContext, at: number, dialect: PolicyDialect): number {
  let k = at + 1;
  if (dialect === 'postgres' && isPunct(c.view[k], '(')) {
    k = utilityOptionsEnd(c, k);
    if (k === -1) return -1;
  }
  while (EXPLAIN_WORDS.has(c.lower[k] as string)) k++;
  if (dialect === 'mysql') {
    if (c.lower[k] === 'format' && isPunct(c.view[k + 1], '=')) {
      if (!EXPLAIN_FORMATS.has(c.lower[k + 2] as string)) return -1;
      k += 3;
    }
    if (c.lower[k] === 'into' && c.view[k + 1]?.type === 'var') k += 2;
  }
  return k;
}

/** Decides one statement. `c.view` holds its tokens, without those of executable comments. Records what it redacts in `c`. Iterative: wrappers are counted, not recursed into. */
function recognized(c: ClauseContext, dialect: PolicyDialect): boolean {
  const { view, lower } = c;
  let at = 0;
  let explained = false;
  let setWrapped = false;
  for (;;) {
    let k = at;
    while (isPunct(view[k], '(')) k++;
    const head = lower[k] as string;
    if (DML_HEADS.has(head)) return true;
    if (head === 'replace' && dialect !== 'postgres') return true;
    if (head === 'merge' && dialect === 'postgres') return true;
    if (head === 'table' && dialect !== 'sqlite' && k === at) {
      const end = nameEnd(view, at + 1);
      return end === view.length || (end !== -1 && AFTER_TABLE.has(lower[end] as string));
    }
    if (k > at) return false;
    if (at === 0) {
      const transaction = transactionControl(view, head);
      if (transaction !== undefined) return transaction;
    }
    if (head === 'explain' || (dialect === 'mysql' && (head === 'describe' || head === 'desc'))) {
      if (explained) return false;
      explained = true;
      at = afterExplain(c, at, dialect);
      if (at === -1 || at >= view.length) return false;
      // MySQL: EXPLAIN t describes a table. A column or pattern after it is not told from data.
      if (dialect === 'mysql' && nameOnlyAt(c, at) && !DML_HEADS.has(lower[at] as string)) return true;
      if (dialect === 'mysql' && lower[at] === 'for' && lower[at + 1] === 'connection' && view[at + 2]?.type === 'placeholder' && view.length === at + 3) return true;
      continue;
    }
    if (explained) {
      if (dialect === 'mysql') return false;
      if (dialect === 'postgres' && !POSTGRES_EXPLAINED.has(head)) return false;
    }
    if (head === 'set') {
      if (dialect === 'sqlite') return false;
      if (dialect !== 'mysql' || lower[at + 1] !== 'statement') return !explained;
      // SET STATEMENT a = b FOR <statement>: the statement after FOR answers to this policy too. The assignments are the SET rule's.
      if (setWrapped || explained) return false;
      setWrapped = true;
      let found = -1;
      for (let i = at + 2; i < view.length && found === -1; i++) {
        if (isPunct(view[i], '(')) {
          const end = c.close[i] as number;
          if (end === -1) break;
          i = end;
        } else if (lower[i] === 'for') found = i;
      }
      if (found === -1) return true;
      at = found + 1;
      if (at >= view.length) return false;
      continue;
    }
    if (!matchesStatement(c, at, dialect, head === 'analyse' ? 'analyze' : head)) return false;
    // The form matched, but the engine may not have read what follows IF [NOT] EXISTS: only the name stays.
    const tail = conditionalTailAt(c, at);
    if (tail !== -1 && tail < view.length) {
      c.collapses.length = 0;
      c.collapses.push([tail, view.length]);
      c.redactions = c.redactions.filter((k) => k < tail);
    }
    return true;
  }
}

/** Where the SET or RESET of such a statement stands, or -1 if its names are not of the expected form. Shared with the value rules in normalize.ts. */
export function postgresSettingsClause(tokens: Token[], kindAt: number, kind: string): number {
  if (kind === 'system') return kindAt + 1;
  const end = nameEnd(tokens, kindAt + 1);
  if (end === -1) return -1;
  if (kind === 'database' || wordOf(tokens[end]) !== 'in' || wordOf(tokens[end + 1]) !== 'database') return end;
  return nameEnd(tokens, end + 2);
}

/**
 * SQLite's grammar takes any token as a virtual table's argument, ";" included, and hands the text to the module: finding F-3,
 * `USING mod(Server=h;Password=word)`. The module decides what they mean, and it may be anyone's, so the arguments of any module, built in
 * or not, are one `?`, up to the ")" that closes them whatever they hold. With no such ")" nothing after the "(" is known to be anything else.
 * Never returns more than `maxTokens` tokens if it gets no more.
 */
function collapseSqliteModuleArguments(tokens: Token[], maxTokens: number): Token[] {
  let out: Token[] | undefined;
  let copied = 0;
  let start = 0;
  for (let i = 0; i < tokens.length; i++) {
    if (isPunct(tokens[i], ';')) {
      start = i + 1;
      continue;
    }
    if (i !== start) continue;
    let k = i;
    if (wordOf(tokens[k]) === 'explain') k++;
    if (wordOf(tokens[k]) === 'query' && wordOf(tokens[k + 1]) === 'plan') k += 2;
    if (wordOf(tokens[k]) !== 'create' || wordOf(tokens[k + 1]) !== 'virtual' || wordOf(tokens[k + 2]) !== 'table') continue;
    let using = k + 3;
    while (using < tokens.length && wordOf(tokens[using]) !== 'using' && !isPunct(tokens[using], ';')) using++;
    if (wordOf(tokens[using]) !== 'using' || !isPunct(tokens[using + 2], '(')) continue;
    const open = using + 2;
    let depth = 0;
    let close = -1;
    for (let j = open; j < tokens.length; j++) {
      if (isPunct(tokens[j], '(')) depth++;
      else if (isPunct(tokens[j], ')') && --depth === 0) {
        close = j;
        break;
      }
    }
    if (close === open + 1) {
      i = close;
      continue;
    }
    out ??= [];
    for (let j = copied; j <= open; j++) out.push(tokens[j] as Token);
    copied = close === -1 ? tokens.length : close + 1;
    // The only place where tokens are added: with no ")", two stand for what follows the "(", which may be one token or none. If they do not fit,
    // the statement ends at its "(". No form in clause-grammar.ts ends there, so it is withheld.
    if (close === -1 && out.length + 2 > maxTokens) break;
    out.push({ type: 'placeholder', text: '?', spaced: false }, { type: 'punct', text: ')', spaced: false });
    if (close === -1) break;
    i = close;
  }
  if (!out) return tokens;
  for (let j = copied; j < tokens.length; j++) out.push(tokens[j] as Token);
  return out;
}

// Words an executable comment may hold with visible tokens after it. Each is a modifier that leaves the words around it what they are. IF NOT EXISTS is not:
// it decides whether the engine reads the rest at all (R-3).
const COMMENT_MODIFIERS = words('sql_no_cache sql_cache sql_calc_found_rows sql_small_result sql_big_result sql_buffer_result straight_join high_priority low_priority delayed quick ignore temporary unique online offline');

/**
 * Applies the policy to a whole input: statement by statement, up to the first that is withheld. Linear: each token is visited a fixed number of times.
 * `maxTokens`: the limit `input` was made under. It holds here too.
 */
export function applyStatementPolicy(input: Token[], dialect: PolicyDialect, maxTokens: number): PolicyResult {
  const tokens = dialect === 'sqlite' ? collapseSqliteModuleArguments(input, maxTokens) : input;
  let out: Token[] | undefined;
  const dropped: Array<[number, number]> = [];
  let droppedComment = false;
  let start = 0;
  const n = tokens.length;
  for (let i = 0; i <= n; i++) {
    const t = tokens[i];
    if (i < n && !(isPunct(t, ';') && !t?.hidden)) continue;
    if (i > start) {
      // The common case, without allocating: a statement that starts with DML, with no executable comment in it.
      if (DML_HEADS.has(wordOf(tokens[start]))) {
        let hidden = false;
        if (dialect === 'mysql') for (let k = start; k < i && !hidden; k++) hidden = (tokens[k] as Token).hidden === true;
        if (!hidden) {
          start = i + 1;
          continue;
        }
      }
      const view: Token[] = [];
      const at: number[] = [];
      let unreadable = false; // an executable comment this code cannot read around
      let changesNext = false; // one that would change the visible tokens after it
      for (let k = start; k < i; k++) {
        const v = tokens[k] as Token;
        if (v.hidden) {
          if (view.length === 0 || isPunct(v, ';')) unreadable = true;
          if (!COMMENT_MODIFIERS.has(wordOf(v))) changesNext = true;
          continue;
        }
        if (changesNext) unreadable = true;
        view.push(v);
        at.push(k);
      }
      if (changesNext) droppedComment = true;
      const context = unreadable ? undefined : contextOf(view);
      if (!context || !recognized(context, dialect)) {
        const kept = (out ?? tokens).slice(0, start);
        return { tokens: finish(kept, dropped), withheld: labelOf(view), droppedComment };
      }
      for (const k of context.redactions) {
        const index = at[k] as number;
        out ??= tokens.slice();
        out[index] = { type: 'placeholder', text: '?', spaced: (tokens[index] as Token).spaced };
      }
      for (const [f, e] of context.collapses) {
        if (f >= e) continue;
        const from = at[f] as number;
        out ??= tokens.slice();
        out[from] = { type: 'placeholder', text: '?', spaced: (tokens[from] as Token).spaced };
        if (e - f > 1) dropped.push([from + 1, (at[e - 1] as number) + 1]);
      }
    }
    start = i + 1;
  }
  return { tokens: finish(out ?? tokens, dropped), withheld: undefined, droppedComment };
}

/** Removes the ranges collapsed to one `?`. */
function finish(tokens: Token[], dropped: Array<[number, number]>): Token[] {
  if (!dropped.length) return tokens;
  const kept: Token[] = [];
  let next = 0;
  for (const [from, to] of dropped) {
    for (let k = next; k < from && k < tokens.length; k++) kept.push(tokens[k] as Token);
    next = to;
  }
  for (let k = next; k < tokens.length; k++) kept.push(tokens[k] as Token);
  return kept;
}
