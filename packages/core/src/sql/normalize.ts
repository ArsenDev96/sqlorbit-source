import { createHash } from 'node:crypto';
import type { SqlDialect, StatementType } from '../types';
import { MYSQL_CHARSETS, MYSQL_ENGINES, SQLITE_TYPE_WORDS, isMysqlCollation } from './clause-grammar';
import { STATEMENT_WITHHELD_NOTE, applyStatementPolicy, nameEnd, postgresSettingsClause, type PolicyDialect } from './statement-policy';

/**
 * SQL normalization and redaction.
 *
 * Design goals, in priority order:
 *  1. Safety: every string, numeric, hex, bit and dollar-quoted literal is
 *     replaced by `?`; comments are dropped (they can carry anything).
 *     Unterminated literals, quoted identifiers or comments swallow the rest
 *     of the input.
 *  2. Stability: queries that differ only in literal values, whitespace,
 *     keyword case or IN-list length share one fingerprint.
 *  3. Bounded cost: a single linear pass, no backtracking regular expressions,
 *     and input beyond `maxInputLength` is discarded unread.
 *
 * Where the engine's reading is not certain, the rest of the statement is redacted (fail closed)
 * rather than kept: a quote whose end depends on server settings, a comment whose end differs
 * between engines, a quoted identifier holding another quote character or a comment opener, a
 * control character outside a literal or comment, and on MariaDB and MySQL a "[" outside a literal.
 *
 * The reading has to hold in every server setting, because the settings cannot be seen: a server-wide
 * default or init_connect shows in no statement. So nothing here assumes `sql_mode` has any value.
 *
 * This is a tokenizer, not a parser. A statement keeps its structure only if all of it matches a form in clause-grammar.ts; anything else is a
 * fixed label (fail closed, statement-policy.ts). An engine with no verified policy is not tokenized at all: every statement is one constant.
 *
 * Cost: at most MAX_TOKENS tokens are made, whatever `maxInputLength` allows, and nothing after tokenizing recurses on the input.
 */

/**
 * The tokens made from one input, those in its executable comments included. Well above what the default `maxInputLength` can produce, so it only bounds
 * memory at raised limits. Beyond it the input counts as truncated, as it does past `maxInputLength`.
 */
export const MAX_TOKENS = 100_000;

/** Every statement of an engine with no verified policy. Constant: nothing of the input decides any part of it. */
export const UNSUPPORTED_ENGINE_WITHHELD = '/* statement withheld: unsupported engine */';

export interface NormalizeOptions {
  dialect?: SqlDialect;
  /** Characters of raw input that are tokenized; the remainder is discarded. */
  maxInputLength?: number;
  // There is no encoding option (SRC-01, K-1). On MariaDB and MySQL only the text before the first non-ASCII character is read, always: see ENCODING_NOTE.
}

export interface NormalizedSql {
  /** Literal-free, whitespace-collapsed SQL. */
  sql: string;
  /** 16 hex characters derived from `sql`. */
  fingerprint: string;
  statementType: StatementType;
  /** True when the raw input exceeded `maxInputLength` or MAX_TOKENS. */
  inputTruncated: boolean;
  /**
   * True when quoting was ambiguous (see `stringEnd`) and everything after the ambiguous literal
   * was replaced by a marker instead of being tokenized.
   */
  remainderRedacted: boolean;
  /**
   * `recognized`: every statement's form is on the list in clause-grammar.ts, and `sql` shows its whole structure. `withheld`: at least one is not, or
   * its quoting was ambiguous, and from there on `sql` is fixed text, so statements with this `sql` need not be the same statement.
   */
  classification: 'recognized' | 'withheld';
  /** MariaDB and MySQL: true when the rest of the input was not read because a non-ASCII character was reached. No connection's encoding is ever established. */
  encodingUnverified: boolean;
  /** Whether `sql` is known to show the whole statement that ran, so the N+1 and repeated-query checks may read it. */
  patternsReadable: boolean;
}

/** Stands for what follows the first non-ASCII character when the connection's encoding is not established. Constant. */
export const ENCODING_NOTE = '/* rest redacted: encoding not verified */';

/** A normalized statement together with its literal-preserving text. The text must never be stored, logged or returned to an application. */
export interface RecordingRead {
  normalized: NormalizedSql;
  /**
   * Tokens joined by one space, literals as written, comments gone: what tells two executions of one shape apart. Only for a SELECT whose whole
   * structure is known. It holds values, so it is only ever hashed.
   */
  canonical: string | undefined;
  /**
   * The placeholders in `canonical` (`?`, `$1`, `?1`, `:name`, `@name`, `$name`, `#name`), in order, repeated ones each time.
   * As the tokenizer read them: text in a literal, a comment or a quoted name is none.
   */
  bindings: readonly string[];
}

type TokenType = 'word' | 'qident' | 'placeholder' | 'punct' | 'var' | 'ellipsis';

export interface Token {
  type: TokenType;
  text: string;
  /** Whether whitespace (or a comment) preceded this token in the source. */
  spaced: boolean;
  /** SQLite: a placeholder for a plain '…' literal, which SQLite's name lists also accept as a name (`USING ('a')`). */
  sqliteString?: boolean;
  /** MySQL: from the body of an executable comment. Read by the SET rule, never rendered. */
  hidden?: boolean;
  /** A placeholder's source text. Internal: only for the literal-preserving text, which is only ever hashed. Never rendered. */
  raw?: string;
}

/** The tokens of an executable comment that stood before the visible token at `at`. */
interface ExecutableBody {
  at: number;
  tokens: Token[];
}

const KEYWORDS = new Set(
  (
    'select from where and or not in is null like between exists as on join inner left right outer full cross ' +
    'natural using group by order having limit offset union all distinct insert into values value update set ' +
    'delete replace ignore duplicate key case when then else end asc desc with recursive for share lock mode ' +
    'start transaction commit rollback savepoint release begin create alter drop truncate table index view ' +
    'returning default true false interval escape over partition rows range window lateral show describe ' +
    'explain call do if regexp rlike div mod xor straight_join sql_calc_found_rows high_priority low_priority ' +
    'delayed quick nowait skip locked of count sum avg min max coalesce cast convert'
  ).split(' '),
);

const PLACEHOLDER_PRECEDING_SIGN_CONTEXT = new Set(['(', ',', '=', '<', '>', '<=', '>=', '<>', '!=', '<=>', '+', '-', '*', '/', '%']);

const MULTI_CHAR_OPERATORS = ['<=>', '->>', '<=', '>=', '<>', '!=', '||', '&&', '::', '->', ':=', '<<', '>>'];

function isWordStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) || // A-Z
    (code >= 97 && code <= 122) || // a-z
    code === 95 || // _
    code > 127 // non-ASCII identifiers
  );
}

/** Identifier characters after the first. Every supported engine allows "$" there (PostgreSQL: `a$b`). */
function isWordPart(code: number): boolean {
  return isWordStart(code) || (code >= 48 && code <= 57) || code === 36;
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

/** ASCII whitespace. PostgreSQL and SQLite read U+00A0 (no-break space) as an identifier character, and so do MariaDB and MySQL on UTF-8; see normalizeForRecording for any other client character set. */
function isSpace(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}

/**
 * Scans a quoted section starting at `start` (which holds the quote char).
 * Returns the index just after the closing quote, or `input.length` if unterminated.
 */
function skipQuoted(input: string, start: number, quote: string, backslashEscapes: boolean): number {
  let i = start + 1;
  const n = input.length;
  while (i < n) {
    const ch = input[i];
    if (backslashEscapes && ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === quote) {
      if (input[i + 1] === quote) {
        i += 2; // doubled quote inside literal
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return n;
}

/** End of a quoted identifier (a doubled quote stays inside), or -1 when it is not closed. */
function identifierEnd(input: string, start: number, quote: string): number {
  const n = input.length;
  for (let i = start + 1; i < n; i++) {
    if (input[i] !== quote) continue;
    if (input[i + 1] === quote) {
      i++;
      continue;
    }
    return i + 1;
  }
  return -1;
}

/**
 * End of a string literal whose backslash handling depends on server settings
 * that SQLOrbit cannot see (MySQL/MariaDB `NO_BACKSLASH_ESCAPES`, PostgreSQL
 * `standard_conforming_strings`). Returns -1 when the two readings end the
 * literal at different positions (e.g. `'C:\'`): then the rest of the
 * statement cannot be split into code and data reliably.
 */
function stringEnd(input: string, start: number, quote: string): number {
  const withEscapes = skipQuoted(input, start, quote, true);
  // Look for a backslash inside this literal only, so that many literals stay linear overall.
  let backslash = false;
  for (let k = start + 1; k < withEscapes && !backslash; k++) backslash = input.charCodeAt(k) === 92;
  if (!backslash) return withEscapes;
  return skipQuoted(input, start, quote, false) === withEscapes ? withEscapes : -1;
}

/**
 * PostgreSQL (SRC-01, X-3): whether a backslash in the literal from `start` to `end` comes after a non-ASCII character of that literal. The server reads the bytes
 * of the client encoding, which this code cannot see, and in a client-only encoding what a non-ASCII character becomes can take the byte after it. A backslash is
 * then not known to be one. It matters only where backslashes escape, and the server's default `backslash_quote` refuses the case; neither is assumed. Linear.
 */
function postgresBackslashAfterNonAscii(input: string, start: number, end: number): boolean {
  let nonAscii = false;
  for (let k = start + 1; k < end; k++) {
    const c = input.charCodeAt(k);
    if (c > 127) nonAscii = true;
    else if (c === 92 && nonAscii) return true;
  }
  return false;
}

function skipBlockComment(input: string, start: number, nested: boolean): number {
  let i = start + 2;
  let depth = 1;
  const n = input.length;
  while (i < n) {
    if (input[i] === '*' && input[i + 1] === '/') {
      depth--;
      i += 2;
      if (depth === 0) return i;
      continue;
    }
    if (nested && input[i] === '/' && input[i + 1] === '*') {
      depth++;
      i += 2;
      continue;
    }
    i++;
  }
  return n;
}

/** Whether input[from, to) contains a quote character or "$" (which may open a literal). */
function hasQuote(input: string, from: number, to: number): boolean {
  for (let k = from; k < to; k++) {
    const c = input.charCodeAt(k);
    if (c === 39 || c === 34 || c === 96 || c === 36) return true;
  }
  return false;
}

/** Whether input[from, to) contains "/*". */
function opensComment(input: string, from: number, to: number): boolean {
  for (let k = from; k + 1 < to; k++) if (input.charCodeAt(k) === 47 && input.charCodeAt(k + 1) === 42) return true;
  return false;
}

/**
 * Whether the name of a MySQL/MariaDB user variable, or the host of an account, that starts at `from` (after its "@") may hold a "`" or a second "@". On a
 * swe7 connection both are letters there, as "\ ] ^ { | } ~" are: `@a`b` is one name, so its "`" opens nothing, and what looks quoted after it is SQL with its
 * literals. Elsewhere the name ends before them. The connection's character set cannot be seen, so nothing after such an "@" is kept. "@`" opens a quoted
 * name, "@@" a system variable, and "[" ends reading, in every character set.
 */
function variableNameHazard(input: string, from: number): boolean {
  const first = input.charCodeAt(from);
  if (first === 64 || first === 96) return false;
  for (let k = from; k < input.length; k++) {
    const c = input.charCodeAt(k);
    if (c === 64 || c === 96) return true;
    if (!isWordPart(c) && c !== 46 && !(c >= 92 && c <= 94) && !(c >= 123 && c <= 126)) return false;
  }
  return false;
}

/**
 * Whether the body of a MySQL executable comment (`/*! … *\/`, MariaDB `/*M! … *\/`) or optimizer
 * hint (`/*+ … *\/`) may hide where it ends: the server lexes the body as SQL, so a quote, a line
 * comment ("#", "--"), a nested comment or a "[" (a quote under MariaDB's sql_mode=MSSQL) there can
 * contain the closing "*\/" without ending it. A variable's name that swe7 may read on (variableNameHazard) ends reading there too.
 */
function executableBodyHazard(input: string, from: number, to: number): boolean {
  if (hasQuote(input, from, to) || opensComment(input, from, to)) return true;
  for (let k = from; k < to; k++) {
    const c = input.charCodeAt(k);
    if (c === 35 || c === 91 || (c === 45 && input.charCodeAt(k + 1) === 45) || (c === 64 && variableNameHazard(input, k + 1))) return true;
  }
  return false;
}

/**
 * Whether a quoted identifier's text input[from, to) holds a quote character other than its own
 * delimiter, or a comment opener. Kept verbatim, such text would carry the literal or comment that
 * an engine ending the identifier elsewhere (or not reading one at all) sees there.
 */
function identifierHazard(input: string, from: number, to: number, delimiter: number): boolean {
  for (let k = from; k < to; k++) {
    const c = input.charCodeAt(k);
    if ((c === 39 || c === 34 || c === 96) && c !== delimiter) return true;
    const next = input.charCodeAt(k + 1);
    if ((c === 47 && next === 42) || (c === 45 && next === 45)) return true;
  }
  return false;
}

/**
 * End of a line comment starting at `start` (the index after its terminator). PostgreSQL ends a line
 * comment at "\r" or "\n" (`cr`); MySQL/MariaDB and SQLite at "\n" only (`lf`).
 */
function lineCommentEnd(input: string, start: number, ends: 'cr' | 'lf'): number {
  const n = input.length;
  for (let k = start; k < n; k++) {
    const c = input.charCodeAt(k);
    if (c === 10 || (c === 13 && ends === 'cr')) return k + 1;
  }
  return n;
}

/**
 * End of a SQLite parameter starting with "$", "@", ":" or "#" at `start`: identifier characters
 * ("$" included), "::" separators and a Tcl-style "(…)" suffix. Returns `start` when no name
 * follows, and -1 when the suffix holds a quote character: its reading then depends on the build
 * (SQLITE_OMIT_TCL_VARIABLE).
 *
 * The scan for the suffix's end is shared through `scan`: every "(" before the end found last
 * time ends at the same place, so "$a($a($a(…" is scanned once, not once per "(" (G1-03). So is a
 * run of ":", in which every ":" could start a parameter.
 */
function sqliteVariableEnd(input: string, start: number, scan: ParenScan): number {
  const n = input.length;
  let i = start + 1;
  // Inside a run of ":" read before: go to its end. With one ":" left over there, no name follows this one.
  if (start < scan.colons) {
    if ((scan.colons - i) % 2 === 1) return start;
    i = scan.colons;
  }
  let named = false;
  while (i < n) {
    const c = input.charCodeAt(i);
    if (isWordPart(c)) {
      named = true;
      i++;
    } else if (c === 58 && input.charCodeAt(i + 1) === 58) {
      i += 2;
    } else if (c === 40 && named) {
      if (i >= scan.end) {
        let k = i + 1;
        let quote = -1;
        for (; k < n; k++) {
          const ck = input.charCodeAt(k);
          if (isSpace(ck) || ck === 41) break;
          if (ck === 39 || ck === 34 || ck === 96) quote = k;
        }
        scan.end = k;
        scan.lastQuote = quote;
      }
      if (scan.lastQuote > i) return -1;
      return input.charCodeAt(scan.end) === 41 ? scan.end + 1 : i;
    } else break;
  }
  if (named) return i;
  // Only ":" was read, in pairs. One may be left.
  scan.colons = input.charCodeAt(i) === 58 ? i + 1 : i;
  return start;
}

/**
 * End of the last scan for a Tcl-style suffix (first space or ")" after its "("), and the last quote character before it.
 * `colons`: end of the last run of ":" read without finding a name.
 */
interface ParenScan {
  end: number;
  lastQuote: number;
  colons: number;
}

/** `budget`: the tokens this call may make. The body of an executable comment gets what its statement has left, so MAX_TOKENS holds for both together. */
function tokenize(input: string, dialect: PolicyDialect, budget = MAX_TOKENS): { tokens: Token[]; remainderRedacted: boolean; executableBodies: ExecutableBody[]; limited: boolean } {
  const tokens: Token[] = [];
  const executableBodies: ExecutableBody[] = [];
  const n = input.length;
  const mysql = dialect === 'mysql';
  const postgres = dialect === 'postgres';
  const sqlite = dialect === 'sqlite';
  const doubleQuotedIdentifiers = postgres || sqlite;
  const lineEnds = postgres ? 'cr' : 'lf';
  let bodyTokens = 0;
  let limited = false;
  let i = 0;
  let spaced = false;
  let remainderRedacted = false;
  const parenScan: ParenScan = { end: -1, lastQuote: -1, colons: -1 };

  const push = (type: TokenType, text: string, raw?: string): void => {
    // Fold a unary sign into a following numeric placeholder: "= -5" -> "= ?".
    if (type === 'placeholder' && text === '?') {
      const last = tokens[tokens.length - 1];
      if (last && last.type === 'punct' && (last.text === '-' || last.text === '+')) {
        const before = tokens[tokens.length - 2];
        if (
          !before ||
          (before.type === 'punct' && PLACEHOLDER_PRECEDING_SIGN_CONTEXT.has(before.text)) ||
          (before.type === 'word' && KEYWORDS.has(before.text.toLowerCase()))
        ) {
          tokens.pop();
          tokens.push({ type, text, spaced: last.spaced, raw: last.text + (raw ?? text) });
          spaced = false;
          return;
        }
      }
    }
    tokens.push({ type, text, spaced, raw });
    spaced = false;
  };

  while (i < n) {
    if (tokens.length + bodyTokens >= budget) {
      limited = true;
      break;
    }
    const ch = input[i] as string;
    const code = input.charCodeAt(i);

    // SQLite skips a UTF-8 byte order mark (U+FEFF) where a token starts, as whitespace; inside a word,
    // parameter or number it is an identifier character, as U+00A0 is everywhere (C2: `\uFEFF42` is 42).
    if (isSpace(code) || (sqlite && code === 0xfeff)) {
      spaced = true;
      i++;
      continue;
    }

    // Comments are always dropped: they may contain arbitrary data. Where the server may end the
    // comment elsewhere (or not read a comment at all) and the dropped text holds a quote, the
    // dropped text may open a literal that continues after it: the rest is redacted.
    if (ch === '-' && input[i + 1] === '-') {
      const after = input.charCodeAt(i + 2);
      // MySQL/MariaDB start a comment when "--" is followed by whitespace, a control character or end
      // of input; elsewhere "--" always starts a comment. Whether DEL is a control character depends
      // on the client character set there (in cp1251 and seven others it is not), which cannot be
      // seen: both readings agree up to this point, and nothing after it is kept.
      if (mysql && after === 0x7f) {
        remainderRedacted = true;
        break;
      }
      const everywhere = i + 2 >= n || after <= 0x20;
      if (!mysql || everywhere) {
        i = lineCommentEnd(input, i, lineEnds);
        spaced = true;
        continue;
      }
    }
    // "#" is a MySQL comment. SQLite reads "#name" as a parameter and PostgreSQL "#" as an operator.
    if (ch === '#' && mysql) {
      i = lineCommentEnd(input, i, lineEnds);
      spaced = true;
      continue;
    }
    if (ch === '/' && input[i + 1] === '*') {
      const end = skipBlockComment(input, i, postgres);
      // MySQL lexes executable comments (/*! */, MariaDB /*M! */) and optimizer hints (/*+ */) as
      // SQL: a "*/" inside a quote, or after "#" or "--", does not end them.
      const third = input[i + 2];
      const executable = mysql && (third === '!' || third === '+' || (third === 'M' && input[i + 3] === '!'));
      if (executable && executableBodyHazard(input, i + 2, end)) {
        remainderRedacted = true;
        break;
      }
      // The server may run this as SQL, so the statement policy has to read it. Not a hint (/*+ */), and with no quote or comment in it,
      // so it tokenizes on its own, once. A version number, written directly before the code or not, is no part of the code.
      if (executable && third !== '+') {
        const from = i + (third === '!' ? 3 : 4);
        const close = input.charCodeAt(end - 2) === 42 && input.charCodeAt(end - 1) === 47 ? end - 2 : end;
        let code = from;
        while (code < close && code - from < 6 && input.charCodeAt(code) >= 48 && input.charCodeAt(code) <= 57) code++;
        const body = tokenize(input.slice(code - from >= 5 ? code : from, close), 'mysql', budget - tokens.length - bodyTokens);
        if (body.tokens.length) {
          executableBodies.push({ at: tokens.length, tokens: body.tokens });
          bodyTokens += body.tokens.length;
        }
        // What ended the reading of the body early ends that of the statement: the rest of the body is unknown.
        if (body.limited || body.remainderRedacted) {
          ({ limited, remainderRedacted } = body);
          break;
        }
      }
      i = end;
      spaced = true;
      continue;
    }

    // String literals. Without ANSI_QUOTES, MySQL/MariaDB treat "..." as a string literal.
    // PostgreSQL and SQLite keep it as an identifier.
    if (ch === "'" || (ch === '"' && !doubleQuotedIdentifiers)) {
      let end = stringEnd(input, i, ch);
      if (postgres && end !== -1 && postgresBackslashAfterNonAscii(input, i, end)) end = -1;
      const count = tokens.length;
      push('placeholder', '?', end === -1 ? undefined : input.slice(i, end));
      // A literal folded into a preceding sign ("-'a'") is an expression, never a name.
      if (sqlite && tokens.length > count) (tokens[count] as Token).sqliteString = true;
      if (end === -1) {
        remainderRedacted = true;
        break;
      }
      i = end;
      continue;
    }
    // Quoted identifiers. An unterminated one swallows the rest of the input like a literal: kept as
    // an identifier it would carry everything after it, literals included. PostgreSQL reads "`" as
    // an operator character, never as a quote.
    if (ch === '"' || (ch === '`' && !postgres)) {
      const end = identifierEnd(input, i, ch);
      if (end === -1) {
        push('placeholder', '?');
        break;
      }
      if (identifierHazard(input, i + 1, end - 1, code)) {
        remainderRedacted = true;
        break;
      }
      push('qident', input.slice(i, end));
      i = end;
      continue;
    }
    // MariaDB under sql_mode=MSSQL reads [...] as a quoted identifier (sql_lex.cc, MY_LEX_CHAR; "]]" stays inside), so a quote in it opens nothing and every literal
    // after it would be read inside out (X-1). In any other mode, and on MySQL in every mode, the servers reject a "[" here. The mode cannot be seen, so it is not
    // assumed: both readings agree up to this point, and nothing after it is kept. A statement that ran with one was in that mode; one that did not is withheld anyway.
    if (ch === '[' && mysql) {
      remainderRedacted = true;
      break;
    }
    // SQLite reads [...] as an identifier (no escapes).
    if (ch === '[' && sqlite) {
      const close = input.indexOf(']', i + 1);
      if (close === -1) {
        push('placeholder', '?');
        break;
      }
      if (identifierHazard(input, i + 1, close, 93)) {
        remainderRedacted = true;
        break;
      }
      push('qident', input.slice(i, close + 1));
      i = close + 1;
      continue;
    }

    // SQLite parameters: $name, @name, :name, #name (C1: "#" takes the same Tcl-style suffix, so
    // `#a(')` is one parameter). SQLite has no dollar quoting.
    if (sqlite && (ch === '$' || ch === '@' || ch === ':' || ch === '#')) {
      const end = sqliteVariableEnd(input, i, parenScan);
      if (end === -1) {
        remainderRedacted = true;
        break;
      }
      if (end > i) {
        push('placeholder', '?', input.slice(i, end));
        i = end;
        continue;
      }
    }

    // Dollar-quoted strings and positional parameters (PostgreSQL). A "$" right after an identifier
    // character belongs to that identifier and never reaches this point.
    if (ch === '$' && postgres) {
      if (isDigit(input.charCodeAt(i + 1))) {
        const from = i;
        i++;
        while (i < n && isDigit(input.charCodeAt(i))) i++;
        push('placeholder', '?', input.slice(from, i));
        continue;
      }
      // $tag$ ... $tag$
      let j = i + 1;
      while (j < n && (isWordStart(input.charCodeAt(j)) || isDigit(input.charCodeAt(j)))) j++;
      if (input[j] === '$') {
        const tag = input.slice(i, j + 1);
        const close = input.indexOf(tag, j + 1);
        const from = i;
        i = close === -1 ? n : close + tag.length;
        push('placeholder', '?', input.slice(from, i));
        continue;
      }
    }

    // Numeric literals (including .5, 1e-3, 0x1F, 0b101).
    if (isDigit(code) || (ch === '.' && isDigit(input.charCodeAt(i + 1)))) {
      let j = i;
      if (ch === '0' && (input[i + 1] === 'x' || input[i + 1] === 'X' || input[i + 1] === 'b' || input[i + 1] === 'B')) {
        j += 2;
        while (j < n && isWordPart(input.charCodeAt(j))) j++;
      } else {
        let real = false;
        while (j < n && isDigit(input.charCodeAt(j))) j++;
        if (input[j] === '.') {
          real = true;
          j++;
          while (j < n && isDigit(input.charCodeAt(j))) j++;
        }
        if ((input[j] === 'e' || input[j] === 'E') && (isDigit(input.charCodeAt(j + 1)) || ((input[j + 1] === '+' || input[j + 1] === '-') && isDigit(input.charCodeAt(j + 2))))) {
          real = true;
          j += 2;
          while (j < n && isDigit(input.charCodeAt(j))) j++;
        }
        // MySQL/MariaDB end a number that has a fraction or an exponent at the first letter: 31337.5AND
        // is 31337.5 AND, and 1e2x is 100 AS x. The word is tokenized on its own.
        if (mysql && real && j < n && isWordStart(input.charCodeAt(j))) {
          push('placeholder', '?', input.slice(i, j));
          i = j;
          continue;
        }
        // Identifiers may start with digits in MySQL (e.g. 1st_table). Treat as a word then. Elsewhere
        // this is a literal (PostgreSQL 16+: 1_000, 0o17), a literal followed by a word (123AND in
        // PostgreSQL < 15) or a syntax error: never a name.
        if (j < n && isWordStart(input.charCodeAt(j))) {
          while (j < n && isWordPart(input.charCodeAt(j))) j++;
          if (mysql) push('word', input.slice(i, j));
          else push('placeholder', '?', input.slice(i, j));
          i = j;
          continue;
        }
      }
      push('placeholder', '?', input.slice(i, j));
      i = j;
      continue;
    }

    if (isWordStart(code) || (ch === '$' && mysql)) {
      let j = i + 1;
      while (j < n && isWordPart(input.charCodeAt(j))) j++;
      const word = input.slice(i, j);
      // Prefixed literals: X'..', B'..', N'..', E'..' (postgres), _charset'..' (MySQL introducer).
      if (input[j] === "'") {
        const lower = word.toLowerCase();
        if (lower === 'x' || lower === 'b' || lower === 'n' || lower === 'e' || word.startsWith('_')) {
          // PostgreSQL E'' strings always use backslash escapes; the others depend on server settings.
          let end = postgres && lower === 'e' ? skipQuoted(input, j, "'", true) : stringEnd(input, j, "'");
          if (postgres && end !== -1 && postgresBackslashAfterNonAscii(input, j, end)) end = -1;
          push('placeholder', '?', end === -1 ? undefined : input.slice(i, end));
          if (end === -1) {
            remainderRedacted = true;
            break;
          }
          i = end;
          continue;
        }
      }
      push('word', KEYWORDS.has(word.toLowerCase()) ? word.toUpperCase() : word);
      i = j;
      continue;
    }

    if (ch === '?') {
      // mysql2 uses "??" for identifier placeholders; SQLite numbers parameters as ?NNN.
      if (input[i + 1] === '?') {
        push('placeholder', '??');
        i += 2;
      } else {
        const from = i;
        i++;
        if (sqlite) while (i < n && isDigit(input.charCodeAt(i))) i++;
        push('placeholder', '?', input.slice(from, i));
      }
      continue;
    }

    // @var, @@system_var (MySQL/MariaDB), only before a name: "@31337" is an operator and a number.
    // PostgreSQL "@" is always an operator.
    if (ch === '@' && mysql && variableNameHazard(input, i + 1)) {
      remainderRedacted = true;
      break;
    }
    if (ch === '@' && !postgres) {
      let j = i + 1;
      if (input[j] === '@') j++;
      if (isWordStart(input.charCodeAt(j)) || (mysql && input[j] === '$')) {
        while (j < n && (isWordPart(input.charCodeAt(j)) || input[j] === '.')) j++;
        push('var', input.slice(i, j));
        i = j;
        continue;
      }
    }

    if (ch === ':' && !postgres && isWordStart(input.charCodeAt(i + 1))) {
      // Named parameter (":name") that reached the driver unexpanded.
      let j = i + 1;
      while (j < n && isWordPart(input.charCodeAt(j))) j++;
      push('placeholder', '?', input.slice(i, j));
      i = j;
      continue;
    }

    // A control character outside literals and comments: engines differ on them (MySQL/MariaDB
    // start a comment at "--" followed by one), so nothing after it is kept.
    if (code < 0x20 || code === 0x7f) {
      remainderRedacted = true;
      break;
    }

    let op = ch;
    for (const candidate of MULTI_CHAR_OPERATORS) {
      if (input.startsWith(candidate, i)) {
        op = candidate;
        break;
      }
    }
    push('punct', op);
    i += op.length;
  }
  return { tokens, remainderRedacted, executableBodies, limited };
}

function isPlaceholderLike(token: Token | undefined): boolean {
  if (!token) return false;
  if (token.type === 'placeholder') return true;
  return token.type === 'word' && token.text === 'DEFAULT';
}

/**
 * If tokens[start] is "(" followed by a comma-separated list of placeholder-like
 * tokens and a ")", returns the index after ")". Otherwise -1.
 */
function matchPlaceholderGroup(tokens: Token[], start: number, allowKeywords: boolean): number {
  if (tokens[start]?.text !== '(' || tokens[start]?.type !== 'punct') return -1;
  let i = start + 1;
  for (;;) {
    const t = tokens[i];
    if (!(allowKeywords ? isPlaceholderLike(t) : t?.type === 'placeholder')) return -1;
    i++;
    const sep = tokens[i];
    if (sep?.type === 'punct' && sep.text === ',') {
      i++;
      continue;
    }
    if (sep?.type === 'punct' && sep.text === ')') return i + 1;
    return -1;
  }
}

/** The words that a driver or an ORM writes unquoted for a value. */
const BARE_VALUES = ['true', 'false', 'null'];

/**
 * SC-1, SC-3: an unquoted TRUE, FALSE or NULL is `?`, wherever it stands and with no exception. mysql2's query() and Sequelize write a Boolean, null
 * or undefined parameter into the text as that word, and nothing tells it from one the application wrote: `a IS ?` with null is sent as `a IS NULL`.
 * So a word of the statement's structure (`NOT NULL` in a table definition, `ON DELETE SET NULL`) and a qualified name (`t.true`) become `?` too:
 * telling those apart by their surroundings kept a value (`CREATE TABLE t AS VALUES (NOT NULL)`), so nothing here looks at the surroundings.
 * `\N` outside quotes is NULL as well (MariaDB, MySQL before 8.0), and no other use of a backslash there is valid. A quoted name is no word, so it
 * stays. `cut`: the input was cut at `maxInputLength`, so its last word may be the start of one.
 */
function redactBareValues(tokens: Token[], cut: boolean): Token[] {
  const out: Token[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token;
    const word = t.type === 'word' ? t.text.toLowerCase() : undefined;
    const partial = cut && i === tokens.length - 1 && word !== undefined && BARE_VALUES.some((v) => v.startsWith(word));
    const backslash = isPunct(t, '\\');
    out.push(backslash || partial || (word !== undefined && BARE_VALUES.includes(word)) ? { type: 'placeholder', text: '?', spaced: t.spaced } : t);
    if (backslash && tokens[i + 1]?.type === 'word') i++;
  }
  return out;
}

/** Collapses IN (?, ?, ?) to IN (...) and multi-row VALUES (...), (...) to VALUES (...), ... */
function collapseLists(tokens: Token[]): Token[] {
  const out: Token[] = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i] as Token;
    if (t.type === 'word' && t.text === 'IN') {
      const end = matchPlaceholderGroup(tokens, i + 1, false);
      if (end !== -1) {
        out.push(t, { type: 'punct', text: '(', spaced: true }, { type: 'ellipsis', text: '...', spaced: false }, { type: 'punct', text: ')', spaced: false });
        i = end;
        continue;
      }
    }
    if (t.type === 'word' && (t.text === 'VALUES' || t.text === 'VALUE')) {
      const firstEnd = matchPlaceholderGroup(tokens, i + 1, true);
      if (firstEnd !== -1) {
        out.push(t, ...tokens.slice(i + 1, firstEnd));
        let j = firstEnd;
        let extraRows = 0;
        while (tokens[j]?.type === 'punct' && tokens[j]?.text === ',') {
          const nextEnd = matchPlaceholderGroup(tokens, j + 1, true);
          if (nextEnd === -1) break;
          extraRows++;
          j = nextEnd;
        }
        if (extraRows > 0) {
          out.push({ type: 'punct', text: ',', spaced: false }, { type: 'ellipsis', text: '...', spaced: true });
        }
        i = j;
        continue;
      }
    }
    out.push(t);
    i++;
  }
  return out;
}

function render(tokens: Token[]): string {
  let out = '';
  let prev: Token | undefined;
  for (const t of tokens) {
    if (prev) {
      const noSpace =
        (t.type === 'punct' && (t.text === ',' || t.text === ')' || t.text === '.' || t.text === ';')) ||
        (prev.type === 'punct' && (prev.text === '(' || prev.text === '.')) ||
        (t.type === 'punct' && t.text === '(' && !t.spaced && (prev.type === 'word' || prev.type === 'qident')) ||
        (t.type === 'punct' && t.text === '::') ||
        (prev.type === 'punct' && prev.text === '::');
      if (!noSpace) out += ' ';
    }
    out += t.text;
    prev = t;
  }
  return out;
}

/** Heads of a statement that writes, as the body of a CTE. */
const WRITING_HEADS = new Set(['INSERT', 'UPDATE', 'DELETE', 'MERGE']);

/**
 * The type of what was sent: the first statement's. An input is a SELECT only when every statement in it is one, so `SELECT 1; DELETE FROM t`
 * is OTHER: it is neither described as a SELECT nor read by the SELECT heuristics (DI-4). Other types keep the first statement's type, as
 * before: a compound block (`BEGIN NOT ATOMIC … ; END`, a routine body) holds ";" that separate nothing, so splitting it would misread it. A fixed
 * label either way.
 */
function statementTypeOf(tokens: Token[]): StatementType {
  const type = classify(tokens);
  if (type !== 'SELECT') return type;
  let from = 0;
  let depth = 0;
  for (let i = 0; i <= tokens.length; i++) {
    const t = tokens[i];
    if (t?.type === 'punct' && t.text === '(') depth++;
    else if (t?.type === 'punct' && t.text === ')') depth--;
    if (t !== undefined && !(depth === 0 && t.type === 'punct' && t.text === ';')) continue;
    if (i > from && classify(tokens.slice(from, i)) !== 'SELECT') return 'OTHER';
    from = i + 1;
  }
  return type;
}

function classify(tokens: Token[]): StatementType {
  let k = 0;
  while (tokens[k]?.type === 'punct' && tokens[k]?.text === '(') k++;
  const first = tokens[k];
  if (!first || first.type !== 'word') return 'OTHER';
  const w = first.text.toUpperCase();
  switch (w) {
    case 'SELECT':
    case 'INSERT':
    case 'UPDATE':
    case 'DELETE':
    case 'REPLACE':
    case 'SET':
    case 'CALL':
      return w;
    case 'START':
    case 'BEGIN':
    case 'COMMIT':
    case 'ROLLBACK':
    case 'SAVEPOINT':
    case 'RELEASE':
    case 'XA':
      return 'TRANSACTION';
    case 'CREATE':
    case 'ALTER':
    case 'DROP':
    case 'TRUNCATE':
    case 'RENAME':
      return 'DDL';
    case 'SHOW':
    case 'DESCRIBE':
    case 'DESC':
    case 'EXPLAIN':
      return 'META';
    case 'WITH': {
      // Find the main statement keyword at parenthesis depth 0. A CTE whose body writes (PostgreSQL's data-modifying WITH) makes the statement
      // no SELECT, whatever its main keyword says: it must not feed the SELECT heuristics or be described as a read (DI-4).
      let depth = 0;
      let writes = false;
      for (let i = k + 1; i < tokens.length; i++) {
        const t = tokens[i] as Token;
        if (t.type === 'punct' && t.text === '(') {
          depth++;
          const next = tokens[i + 1];
          if (next?.type === 'word' && WRITING_HEADS.has(next.text.toUpperCase())) writes = true;
        } else if (t.type === 'punct' && t.text === ')') depth--;
        else if (depth === 0 && t.type === 'word' && ['SELECT', 'INSERT', 'UPDATE', 'DELETE'].includes(t.text.toUpperCase())) {
          const main = t.text.toUpperCase() as StatementType;
          return main === 'SELECT' && writes ? 'OTHER' : main;
        }
      }
      return writes ? 'OTHER' : 'SELECT';
    }
    default:
      return 'OTHER';
  }
}

export function fingerprintOf(normalizedSql: string): string {
  return createHash('sha1').update(normalizedSql).digest('hex').slice(0, 16);
}

// SQLite: words after which a double-quoted token is a name, never an expression.
const SQLITE_NAME_AFTER = new Set(['from', 'join', 'into', 'update', 'table', 'index', 'view', 'trigger', 'references', 'as', 'constraint', 'exists']);
// Words that end a FROM clause or an UPDATE's SET list at their parenthesis depth.
const SQLITE_FROM_END = new Set(['where', 'group', 'order', 'having', 'limit', 'window', 'union', 'except', 'intersect', 'on', 'using', 'returning', 'set', 'values', 'select']);
const SQLITE_SET_END = new Set(['where', 'from', 'returning', 'order', 'limit']);
// KEYWORDS entries SQLite also accepts as a table, column and alias name: its fallback keywords and words that are
// no SQLite keyword at all (checked against SQLite 3.51.3 by sqlite-name-lists-followup.test.ts).
const SQLITE_NAME_KEYWORDS = new Set(
  (
    'like inner left right outer full cross natural by offset value replace ignore duplicate key end asc desc with ' +
    'recursive for share lock mode start rollback savepoint release begin truncate view true false interval over ' +
    'partition rows range window lateral show describe explain call do regexp rlike div mod xor straight_join ' +
    'sql_calc_found_rows high_priority low_priority delayed quick nowait skip locked of count sum avg min max ' +
    'coalesce cast convert if'
  ).split(' '),
);
// SQLite keywords outside KEYWORDS that it reserves: never a table, column or alias name (also checked by that test).
const SQLITE_RESERVED = new Set(['add', 'autoincrement', 'check', 'collate', 'constraint', 'deferrable', 'except', 'foreign', 'intersect', 'isnull', 'nothing', 'notnull', 'primary', 'references', 'to', 'unique']);
// Words that are a FROM item's alias only after AS; otherwise they continue the join syntax (LEFT JOIN, INDEXED BY).
const SQLITE_ALIAS_AFTER_AS = new Set(['inner', 'left', 'right', 'outer', 'full', 'cross', 'natural', 'indexed']);
// Besides names, a list of plain names holds only an indexed column's COLLATE and sort order (and, in a table
// constraint's PRIMARY KEY, AUTOINCREMENT: see `keepsSqliteGroup`).
const SQLITE_NAME_LIST_WORDS = new Set(['collate', 'asc', 'desc']);
// Words that start a table constraint. After the first one a CREATE TABLE body holds only table constraints, which
// SQLite also accepts without commas between them: PRIMARY KEY (a) FOREIGN KEY (b) REFERENCES p (c).
const SQLITE_TABLE_CONSTRAINT = new Set(['constraint', 'primary', 'unique', 'check', 'foreign']);
// Every word a table constraint holds outside its parentheses (conflict clause, foreign key actions, deferral).
const SQLITE_CONSTRAINT_WORDS = new Set(
  (
    'constraint primary key unique check foreign references on conflict rollback abort fail ignore replace delete ' +
    'update set null default cascade restrict no action match not deferrable initially deferred immediate'
  ).split(' '),
);
// Words that never appear outside parentheses in a CREATE TABLE body: one of them means the body is malformed.
const SQLITE_COLUMNS_BREAK = new Set(['select', 'values', 'from', 'where', 'insert', 'into', 'join', 'union', 'intersect', 'except', 'group', 'having', 'limit', 'returning', 'using', 'case', 'when', 'then', 'else']);
// INSERT OR <conflict> INTO.
const SQLITE_CONFLICT = new Set(['rollback', 'abort', 'fail', 'ignore', 'replace']);
// Words after which INSERT or REPLACE still starts a statement: a trigger body's BEGIN, EXPLAIN [QUERY PLAN].
const SQLITE_BEFORE_INSERT = new Set(['begin', 'explain', 'plan']);
// Words after DEFAULT that are constants or syntax, not a value the application wrote (INSERT … DEFAULT VALUES).
const SQLITE_DEFAULT_KEPT = new Set(['null', 'true', 'false', 'current_time', 'current_date', 'current_timestamp', 'values']);
// The fixed words of SQLite's own pragmas, each for the pragma it belongs to. Any other word, on any other pragma, is a value this
// code cannot tell from a secret: on SQLCipher `PRAGMA key = full` opens the database with the passphrase "full".
const SQLITE_PRAGMA_SETTINGS = new Map<string, Set<string>>();
for (const [words, names] of [
  ['on off true false yes no', 'foreign_keys recursive_triggers ignore_check_constraints legacy_file_format case_sensitive_like reverse_unordered_selects read_uncommitted defer_foreign_keys query_only trusted_schema automatic_index full_column_names short_column_names count_changes empty_result_callbacks cell_size_check legacy_alter_table writable_schema fullfsync checkpoint_fullfsync'],
  ['on off true false yes no fast', 'secure_delete'],
  ['on off true false yes no normal full extra', 'synchronous'],
  ['delete truncate persist memory wal off', 'journal_mode'],
  ['default file memory', 'temp_store'],
  ['normal exclusive', 'locking_mode'],
  ['none full incremental', 'auto_vacuum'],
  ['utf8 utf16 utf16le utf16be', 'encoding'],
  ['passive full restart truncate', 'wal_checkpoint'],
] as Array<[string, string]>) {
  for (const name of names.split(' ')) SQLITE_PRAGMA_SETTINGS.set(name, new Set(words.split(' ')));
}
// RAISE's actions with a message. On SQLite 3.33.0 and 3.39.3 a bare message is the text itself; on 3.51.3 and 3.53.2 it is an expression.
const SQLITE_RAISE_MESSAGE = new Set(['abort', 'fail', 'rollback']);
// Pragmas whose argument is the name of a table or index, kept like names elsewhere.
const SQLITE_PRAGMA_OBJECT = new Set('table_info table_xinfo table_list index_info index_xinfo index_list foreign_key_list foreign_key_check integrity_check quick_check'.split(' '));
// SQLite's own pragma names: `pragma_pragma_list` of 3.51.3 and 3.53.2 (67 names), with those above, and SQLCipher's documented ones. SQLite ignores a
// pragma it does not know and reports success, so a name outside this list is checked by nothing and is `?` (X-4). A fixed list of names holds no text
// of the application's; their values are read by the rules above.
const SQLITE_PRAGMA_NAMES = new Set([
  ...('analysis_limit application_id auto_vacuum automatic_index busy_timeout cache_size cache_spill case_sensitive_like cell_size_check checkpoint_fullfsync ' +
    'collation_list compile_options count_changes data_store_directory data_version database_list default_cache_size defer_foreign_keys empty_result_callbacks ' +
    'encoding foreign_key_check foreign_key_list foreign_keys freelist_count full_column_names fullfsync function_list hard_heap_limit ignore_check_constraints ' +
    'incremental_vacuum index_info index_list index_xinfo integrity_check journal_mode journal_size_limit legacy_alter_table locking_mode max_page_count mmap_size ' +
    'module_list optimize page_count page_size pragma_list query_only quick_check read_uncommitted recursive_triggers reverse_unordered_selects schema_version ' +
    'secure_delete short_column_names shrink_memory soft_heap_limit synchronous table_info table_list table_xinfo temp_store temp_store_directory threads ' +
    'trusted_schema user_version wal_autocheckpoint wal_checkpoint writable_schema').split(' '),
  // SQLCipher.
  ...('key rekey hexkey hexrekey kdf_iter cipher cipher_compatibility cipher_default_compatibility cipher_page_size cipher_default_page_size cipher_default_kdf_iter ' +
    'cipher_hmac_algorithm cipher_default_hmac_algorithm cipher_kdf_algorithm cipher_default_kdf_algorithm cipher_plaintext_header_size ' +
    'cipher_default_plaintext_header_size cipher_salt cipher_use_hmac cipher_default_use_hmac cipher_memory_security cipher_migrate cipher_version cipher_provider ' +
    'cipher_provider_version cipher_integrity_check cipher_settings cipher_default_settings cipher_log cipher_log_level cipher_profile').split(' '),
  ...SQLITE_PRAGMA_SETTINGS.keys(),
  ...SQLITE_PRAGMA_OBJECT,
]);
// SQLite's built-in collations. It resolves a collation only where one is used, so `SELECT 'a' COLLATE word` succeeds with any word (X-4).
const SQLITE_COLLATIONS = new Set(['binary', 'nocase', 'rtrim']);

const isWord = (t: Token | undefined, words: Set<string>): boolean => t?.type === 'word' && words.has(t.text.toLowerCase());
const isKeyword = (t: Token | undefined, word: string): boolean => t?.type === 'word' && t.text.toLowerCase() === word;
const isPunct = (t: Token | undefined, text: string): boolean => t?.type === 'punct' && t.text === text;
const isNameToken = (t: Token | undefined): boolean => !!t && (t.type === 'qident' || (t.type === 'word' && !KEYWORDS.has(t.text.toLowerCase())));
/** A token SQLite accepts as a table, column or alias name, including keywords it does not reserve (`key`, `replace`). */
const isSqliteName = (t: Token | undefined): boolean => (isNameToken(t) || isWord(t, SQLITE_NAME_KEYWORDS)) && !isWord(t, SQLITE_RESERVED);

/** Whether token `j` ends a FROM item (table, alias, subquery or table-valued function), so a USING after it is a join's. */
function endsSqliteFromItem(tokens: Token[], j: number): boolean {
  const t = tokens[j];
  if (isPunct(t, ')') || t?.type === 'placeholder') return true;
  if (isWord(t, SQLITE_ALIAS_AFTER_AS)) return isKeyword(tokens[j - 1], 'as') || (isKeyword(t, 'indexed') && isKeyword(tokens[j - 1], 'not'));
  return isSqliteName(t);
}

/**
 * A parenthesized group. `names`: a list of plain names (INSERT INTO t (…), REFERENCES t (…), a join's USING (…),
 * a table constraint's PRIMARY KEY (…) / FOREIGN KEY (…), CREATE VIEW IF NOT EXISTS v (…)). `columns`: a CREATE
 * TABLE body, whose elements start with a column name. A double-quoted token at the start of an element of either
 * is kept only while the group stays well formed: it is provisional, redacted again if the group turns out malformed
 * (a statement SQLite rejects can still carry values, and SQLOrbit records failed statements).
 */
interface SqliteGroup {
  kind: 'none' | 'names' | 'columns';
  broken: boolean;
  /**
   * Where this group's provisional tokens begin on the shared stack (see `redactSqliteDoubleQuoted`). Everything
   * above it was pushed while this group or one of its descendants was innermost, so a group's names (its own and
   * those its well-formed child lists handed up) are one contiguous range: closing a group never copies them.
   */
  start: number;
  /** `columns`: a table constraint has started, so only table constraints follow (commas between them optional). */
  constraints: boolean;
  /** `names`: a table constraint's PRIMARY KEY (…), the one list that may also hold AUTOINCREMENT. */
  primaryKey: boolean;
}

/** Whether the word at `j` is its statement's command: first, or after EXPLAIN [QUERY PLAN] at the statement start. */
const startsSqliteCommand = (tokens: Token[], j: number, stmtStart: number): boolean =>
  j === stmtStart ||
  (j - 1 === stmtStart && isKeyword(tokens[j - 1], 'explain')) ||
  (j - 3 === stmtStart && isKeyword(tokens[j - 3], 'explain') && isKeyword(tokens[j - 2], 'query') && isKeyword(tokens[j - 1], 'plan'));

// Words that, right after a complete operand, are a binary operator (or COLLATE) and so expect another operand.
const SQLITE_ATTACH_EXPECT_VALUE = new Set('and or not is in between like glob regexp match escape collate distinct from when then else'.split(' '));

/**
 * SQLite's resolveAttachExpr converts a root identifier into a string BEFORE ordinary expression resolution, and every
 * operand is an expression evaluated without a table: whatever it spells, an operand is a value. Locate the command's
 * operands, keeping DATABASE / AS / KEY only in their structural positions, and replace each whole operand by one `?`
 * (function calls, CASE, parentheses and keyword-spelled words included: `ATTACH 'f' AS 'a' LIKE KEY count` is
 * `ATTACH ? AS ?`, its KEY being part of the schema expression SQLite rejects). Do not use the cross-dialect KEYWORDS set
 * to decide whether a word is a value (C4 residual: `DETACH count`).
 * KEY starts the KEY clause only where the schema expression so far is complete. A word is an operator only right
 * after a complete operand; elsewhere it is an operand or a name whatever keyword it spells, and the word after
 * COLLATE is always a collation name (N1: `AS 'a' COLLATE like KEY count` keys with the string 'count').
 * One pass to the end of the statement: linear however deeply operands nest.
 */
function redactSqliteAttachRoots(tokens: Token[], command: number, collapse: (from: number, to: number) => void): void {
  let start = command + 1;
  if (isKeyword(tokens[start], 'database')) start++;
  let operand: 'file' | 'schema' | 'key' | 'detach' = isKeyword(tokens[command], 'attach') ? 'file' : 'detach';
  let depth = 0;
  let cases = 0;
  // Whether the current operand's top-level tokens so far form a complete expression.
  let complete = false;
  // After a binary NOT (NOT LIKE, NOT BETWEEN, NOT IN, …): only NULL (postfix NOT NULL) completes the expression.
  let afterNot = false;
  let i = start;
  for (; i < tokens.length && !isPunct(tokens[i], ';'); i++) {
    const t = tokens[i] as Token;
    if (isPunct(t, '(')) { depth++; continue; }
    if (isPunct(t, ')')) {
      if (depth > 0) depth--;
      if (!depth && !cases) { complete = true; afterNot = false; }
      continue;
    }
    if (isKeyword(t, 'case')) cases++;
    else if (isKeyword(t, 'end') && cases > 0 && !--cases && !depth) { complete = true; afterNot = false; continue; }
    if (depth || cases) continue;
    if (operand === 'file' && isKeyword(t, 'as')) {
      collapse(start, i); start = i + 1; operand = 'schema'; complete = afterNot = false;
    } else if (operand === 'schema' && isKeyword(t, 'key') && complete) {
      collapse(start, i); start = i + 1; operand = 'key'; complete = afterNot = false;
    } else if (t.type !== 'word') {
      // A literal, parameter or quoted name is an operand; any other punctuation is an operator or ".".
      complete = t.type !== 'punct';
      afterNot = false;
    } else if (isKeyword(tokens[i - 1], 'collate')) {
      complete = true; // A collation name, even `like` or `match`.
    } else if (afterNot) {
      complete = isKeyword(t, 'null');
      afterNot = false;
    } else if (complete && isWord(t, SQLITE_ATTACH_EXPECT_VALUE)) {
      complete = false;
      afterNot = isKeyword(t, 'not');
    } else if (!complete) {
      // An operand, a name or a function name (`AS like KEY like`); only a prefix NOT still expects one.
      complete = !isKeyword(t, 'not');
    }
    // Otherwise a word after a complete operand that is no binary operator (ISNULL, NOTNULL) keeps it complete.
  }
  collapse(start, i);
}

/**
 * `PRAGMA [schema.]name = value` and `PRAGMA [schema.]name(value)` (SRC-01-D2): SQLite's grammar takes a word as the
 * value (`nmnum`), and hands it to the pragma as text, so `PRAGMA key = secret` carries the secret unquoted. Everything
 * after `=` or `(` to the end of the statement is one `?`, unless it is a single operand known not to be data. One pass
 * per statement.
 */
function redactSqlitePragmaValue(tokens: Token[], pragma: number, collapse: (from: number, to: number) => void): void {
  let nameAt = pragma + 1;
  if (isPunct(tokens[nameAt + 1], '.')) nameAt += 2;
  const name = tokens[nameAt];
  // A name SQLite does not know is ignored, so it is no name the server checked (X-4). A known one may be quoted: `PRAGMA [foreign_keys]`.
  const bare = name?.type === 'word' ? name.text.toLowerCase() : name?.type === 'qident' ? name.text.slice(1, -1).toLowerCase() : undefined;
  if (bare !== undefined && !SQLITE_PRAGMA_NAMES.has(bare)) collapse(nameAt, nameAt + 1);
  const open = tokens[nameAt + 1];
  if (!name || !open || isPunct(open, ';')) return;
  // Without "=" or "(" SQLite rejects the statement: whatever follows the name is not known to be anything else.
  const from = isPunct(open, '=') || isPunct(open, '(') ? nameAt + 2 : nameAt + 1;
  let to = from;
  while (to < tokens.length && !isPunct(tokens[to], ';')) to++;
  if (isPunct(open, '(') && to - 1 > from && isPunct(tokens[to - 1], ')')) to--;
  const value = tokens[from];
  if (to - from === 1 && value) {
    const object = isWord(name, SQLITE_PRAGMA_OBJECT);
    const settings = name.type === 'word' ? SQLITE_PRAGMA_SETTINGS.get(name.text.toLowerCase()) : undefined;
    if (value.type === 'word' && (object || (settings !== undefined && isWord(value, settings)))) return;
    if (value.type === 'qident' && value.text[0] !== '"' && object) return;
  }
  collapse(from, to);
}

/** The "(" at `open` to the ")" that closes it, or the statement's end if none does. */
function sqliteArgumentsEnd(tokens: Token[], open: number): number {
  let depth = 0;
  for (let k = open; k < tokens.length; k++) {
    if (isPunct(tokens[k], '(')) depth++;
    else if (isPunct(tokens[k], ')') && --depth === 0) return k;
    else if (isPunct(tokens[k], ';')) return k;
  }
  return tokens.length;
}

/** Whether the INSERT or REPLACE at `j` starts its statement: first, after a WITH clause, BEGIN (trigger) or EXPLAIN. */
const startsSqliteInsert = (tokens: Token[], j: number, stmtStart: number): boolean =>
  j === stmtStart || isPunct(tokens[j - 1], ')') || isWord(tokens[j - 1], SQLITE_BEFORE_INSERT);

/** CREATE [TEMP|TEMPORARY] ending at token `j`. */
const isCreate = (tokens: Token[], j: number): boolean =>
  isKeyword(tokens[j], 'create') || ((isKeyword(tokens[j], 'temp') || isKeyword(tokens[j], 'temporary')) && isKeyword(tokens[j - 1], 'create'));

/**
 * What the "(" at `i` opens. A bare `key(…)` or `using(…)` is no list but a call whose arguments are expressions:
 * KEY is an ordinary identifier in SQLite, so on a DQS build `SELECT key("x")` runs with "x" as a string value
 * (independent review finding SRC-01). Each list needs the grammar position that makes it one.
 */
function sqliteGroupKind(tokens: Token[], i: number, parent: SqliteGroup, joinUsing: boolean, stmtStart: number, topLevel: boolean): SqliteGroup['kind'] {
  const before = tokens[i - 1];
  // USING (…) lists column names only where USING ends a FROM clause (a join constraint).
  if (isKeyword(before, 'using')) return joinUsing ? 'names' : 'none';
  // PRIMARY KEY (…) / FOREIGN KEY (…): a table constraint, so an element of a CREATE TABLE body (after "," or
  // CONSTRAINT name, or anywhere once table constraints have started). A column constraint's PRIMARY KEY takes no list.
  if (isKeyword(before, 'key') && (isKeyword(tokens[i - 2], 'primary') || isKeyword(tokens[i - 2], 'foreign'))) {
    const start = tokens[i - 3];
    const elementStart = isPunct(start, ',') || (isSqliteName(start) && isKeyword(tokens[i - 4], 'constraint')) || parent.constraints;
    return parent.kind === 'columns' && !parent.broken && elementStart ? 'names' : 'none';
  }
  // `<opener> [schema.]name (`: the name may be a keyword SQLite does not reserve (a table named key).
  if (!isSqliteName(before)) return 'none';
  let k = i - 1;
  while (isPunct(tokens[k - 1], '.') && isSqliteName(tokens[k - 2])) k -= 2;
  const opener = tokens[k - 1];
  // A foreign key clause: in a CREATE TABLE body, or in ALTER TABLE … ADD [COLUMN] (independent review finding F3).
  if (isKeyword(opener, 'references')) {
    const alter = topLevel && isKeyword(tokens[stmtStart], 'alter');
    return (parent.kind === 'columns' && !parent.broken) || alter ? 'names' : 'none';
  }
  // INSERT|REPLACE [OR <conflict>] INTO, where INSERT starts a statement (F3: not `SELECT a OR ignore INTO t (`).
  if (isKeyword(opener, 'into')) {
    const p = k - 2;
    if (isKeyword(tokens[p], 'insert') || isKeyword(tokens[p], 'replace')) return startsSqliteInsert(tokens, p, stmtStart) ? 'names' : 'none';
    const orInsert = isWord(tokens[p], SQLITE_CONFLICT) && isKeyword(tokens[p - 1], 'or') && isKeyword(tokens[p - 2], 'insert');
    return orInsert && startsSqliteInsert(tokens, p - 2, stmtStart) ? 'names' : 'none';
  }
  // SQLite cannot create a table or view named if without quotes (`CREATE TABLE if (` starts IF NOT EXISTS, and
  // `main.if` or `IF NOT EXISTS if` leave a schema it cannot read back), so such a body is no list.
  if (isKeyword(before, 'if')) return 'none';
  if (isKeyword(opener, 'table')) return isCreate(tokens, k - 2) ? 'columns' : 'none';
  if (isKeyword(opener, 'exists') && isKeyword(tokens[k - 2], 'not') && isKeyword(tokens[k - 3], 'if')) {
    if (isKeyword(tokens[k - 4], 'table')) return isCreate(tokens, k - 5) ? 'columns' : 'none';
    if (isKeyword(tokens[k - 4], 'view')) return isCreate(tokens, k - 5) ? 'names' : 'none';
  }
  return 'none';
}

/**
 * Whether token `t` (after `prev`) leaves group `g` well formed. `names`: names, commas, COLLATE, ASC/DESC,
 * AUTOINCREMENT in a PRIMARY KEY, and a '…' literal where SQLite takes it as a name (an element, or a COLLATE name).
 * `columns`: no query words or operators, elements that start with a name, and only table constraints once one has
 * started.
 */
function keepsSqliteGroup(g: SqliteGroup, t: Token, prev: Token | undefined): boolean {
  if (g.kind === 'names') {
    if (t.type === 'qident') return true;
    if (t.type === 'punct') return t.text === ',';
    if (t.type === 'placeholder') return t.sqliteString === true && (isPunct(prev, '(') || isPunct(prev, ',') || isKeyword(prev, 'collate'));
    if (g.primaryKey && isKeyword(t, 'autoincrement')) return true;
    return t.type === 'word' && (isSqliteName(t) || isWord(t, SQLITE_NAME_LIST_WORDS));
  }
  if (g.kind === 'columns') {
    if (isWord(t, SQLITE_COLUMNS_BREAK)) return false;
    // Outside its parentheses a body holds no operator but a DEFAULT's sign, and an element starts with a name
    // ('…' included), never a number or parameter (independent review finding F4).
    if (t.type === 'punct') return t.text === '(' || t.text === ',' || ((t.text === '-' || t.text === '+') && isKeyword(prev, 'default'));
    if (t.type === 'placeholder' && (isPunct(prev, '(') || isPunct(prev, ','))) return t.sqliteString === true;
    if (!g.constraints || (t.type !== 'word' && t.type !== 'qident')) return true;
    // Once table constraints have started only they follow: a column definition, with or without a comma before it,
    // is malformed. Their words, and a name only after REFERENCES, MATCH or CONSTRAINT.
    if (isWord(t, SQLITE_CONSTRAINT_WORDS)) return !isPunct(prev, ',') || isWord(t, SQLITE_TABLE_CONSTRAINT);
    return isKeyword(prev, 'references') || isKeyword(prev, 'match') || isKeyword(prev, 'constraint');
  }
  return true;
}

const isSqliteTypeWord = (t: Token): boolean => t.type === 'word' && SQLITE_TYPE_WORDS.has(t.text.toLowerCase());

/** The words and size SQLite's own type names use: `INTEGER`, `VARCHAR(10)`. */
function isSqliteTypeName(tokens: Token[], from: number, to: number): boolean {
  let k = from;
  while (k < to && isSqliteTypeWord(tokens[k] as Token)) k++;
  if (k === from) return false;
  if (k === to) return true;
  if (!isPunct(tokens[k], '(') || !isPunct(tokens[to - 1], ')')) return false;
  for (k++; k < to - 1; k++) {
    const t = tokens[k] as Token;
    if (t.type !== 'placeholder' && !isPunct(t, ',')) return false;
  }
  return true;
}

/**
 * `CAST(x AS any words at all)` is valid SQLite in any statement: the type is free text, kept in the schema when DDL holds it (R-4). It stays only if it is
 * a type name real schemas use, as in clause-grammar.ts; otherwise it is one `?`. A CAST with no ")" keeps nothing after its AS. One pass with a stack, and
 * a check stops at the first token that is no part of a type, so nesting costs nothing more.
 */
function redactSqliteCastTypes(tokens: Token[]): Token[] {
  // Per open "(": undefined when it is no CAST's; else where the last AS at its level stands, -1 before one.
  const open: Array<number | undefined> = [];
  let ranges: Array<[number, number]> | undefined;
  const collapse = (from: number, to: number): void => {
    if (from < to) (ranges ??= []).push([from, to]);
  };
  const closeAll = (at: number): void => {
    for (const as of open) if (as !== undefined && as !== -1) collapse(as + 1, at);
    open.length = 0;
  };
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token;
    if (isPunct(t, ';')) closeAll(i);
    else if (isPunct(t, '(')) {
      const before = tokens[i - 1];
      open.push(before?.text.length === 4 && isKeyword(before, 'cast') ? -1 : undefined);
    }
    else if (isPunct(t, ')')) {
      const as = open.pop();
      if (as !== undefined && as !== -1 && !isSqliteTypeName(tokens, as + 1, i)) collapse(as + 1, i);
    } else if (t.text.length === 2 && open.length && open[open.length - 1] !== undefined && isKeyword(t, 'as')) open[open.length - 1] = i;
  }
  closeAll(tokens.length);
  if (!ranges) return tokens;
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const out: Token[] = [];
  let next = 0;
  for (const [from, to] of ranges) {
    if (from < next) continue; // inside one already replaced
    for (let k = next; k < from; k++) out.push(tokens[k] as Token);
    out.push({ type: 'placeholder', text: '?', spaced: (tokens[from] as Token).spaced });
    next = to;
  }
  for (let k = next; k < tokens.length; k++) out.push(tokens[k] as Token);
  return out;
}

/**
 * SQLite builds with double-quoted string literals enabled (SQLITE_DQS: SQLite's default, e.g. the
 * `sqlite3` npm package; better-sqlite3 and node:sqlite disable it) read a double-quoted token that
 * names no column as a *string value*: `WHERE email = "a@example.com"` runs and matches. Such a
 * token is kept only where SQLite's grammar accepts a name and never an expression, which is
 * where the fallback does not apply: qualified names (`"t"."c"`), FROM / JOIN items and their
 * aliases, names after AS, INTO, UPDATE, TABLE, INDEX, VIEW, TRIGGER, REFERENCES, CONSTRAINT and
 * IF NOT EXISTS, the names of a well-formed name list or CREATE TABLE body (see `SqliteGroup`), the
 * targets of an UPDATE's SET, and CTE names. Everywhere else (select lists, WHERE, ORDER BY, VALUES,
 * function arguments, …) it is replaced by `?` like a literal.
 *
 * Two commands take only expressions, evaluated without any table, so none of those rules applies to them. Their
 * operands are replaced whole, whatever they hold, whether SQLite accepts the statement or not:
 *  - `VACUUM [schema] INTO expr` (C3): the operand is the output file name. On DQS builds a double-quoted token there
 *    is a string; a bare, `[…]` or `` `…` `` one is a column SQLite rejects, which still carries what the application
 *    wrote. Everything after INTO up to the end of the statement is one `?`.
 *  - `ATTACH [DATABASE] expr AS expr [KEY expr]` and `DETACH [DATABASE] expr` (C4): SQLite turns an operand that is
 *    a bare identifier into a string whatever its quoting and whatever the build (`ATTACH f AS "s" KEY k` attaches
 *    file 'f' as schema 's' with key 'k'). Each operand is one `?` (redactSqliteAttachRoots); only ATTACH / DETACH,
 *    DATABASE, AS and KEY remain. Schema names are values too: a secret written there looks the same, so attaches
 *    differing only in schema name intentionally share a fingerprint.
 *
 * A column's `DEFAULT id` (SRC-01-D1) is a value whatever its quoting and whatever the build: `CREATE TABLE t (a DEFAULT
 * x)`, also `[x]` and `` `x` ``, stores the string 'x'. The word is `?` unless it is a constant (SQLITE_DEFAULT_KEPT) or
 * follows SET (a foreign key's `ON DELETE SET DEFAULT`, where SQLite takes no operand). A `PRAGMA` value is replaced
 * too (SRC-01-D2, see redactSqlitePragmaValue).
 */
function redactSqliteDoubleQuoted(tokens: Token[]): Token[] {
  const out = tokens.slice();
  // Tokens removed from the output (all but the first of a VACUUM / ATTACH / DETACH operand). Indexes stay valid
  // until the end, where they are filtered out; a later redaction never brings one back.
  const dropped = new Uint8Array(tokens.length);
  let droppedAny = false;
  const redact = (i: number): void => {
    if (!dropped[i]) out[i] = { type: 'placeholder', text: '?', spaced: (tokens[i] as Token).spaced };
  };
  /** Replaces tokens [from, to) by one `?`. */
  const collapse = (from: number, to: number): void => {
    if (from >= to) return;
    redact(from);
    for (let k = from + 1; k < to; k++) dropped[k] = 1;
    droppedAny ||= to - from > 1;
  };
  const clause: Array<'from' | 'set' | undefined> = [undefined];
  // Per depth: whether the FROM clause has joined a second item (JOIN or ","); only then can USING follow (F3).
  const joined: boolean[] = [false];
  // Provisionally kept token indexes of all open groups, innermost last. Each index is pushed once and removed
  // once, so nesting depth never multiplies the work (independent review finding F1: copying each group's names
  // into its parent on close was quadratic in the depth of nested CREATE TABLE bodies).
  const provisional: number[] = [];
  const groups: SqliteGroup[] = [{ kind: 'none', broken: false, start: 0, constraints: false, primaryKey: false }];
  let lists = 0; // open groups that are a name list or a CREATE TABLE body
  /**
   * Closes the innermost group: a malformed one gives its names back as `?`, including those of the lists nested in
   * it. A well-formed one leaves them provisional while any enclosing list or body is open, since that can still
   * turn out malformed (F2: `INSERT INTO t (a, (REFERENCES p ("x")))`), and keeps them for good otherwise.
   */
  const close = (malformed: boolean): void => {
    const g = groups.pop() as SqliteGroup;
    clause.pop();
    joined.pop();
    if (g.kind !== 'none') lists--;
    if (malformed || g.broken) for (let k = g.start; k < provisional.length; k++) redact(provisional[k] as number);
    // Handing the names to an enclosing list is leaving them where they are: they now lie in its range.
    else if (lists > 0) return;
    provisional.length = g.start;
  };
  let argumentsEnd = -1; // where the RAISE arguments taken last end
  let joinUsing = -1; // index of a USING that ended a FROM clause: the "(" right after it lists join columns
  let stmtStart = 0; // index of the current statement's first token
  // The current statement's command when its operands are expressions (see above): VACUUM until INTO, then after it.
  let command: 'vacuum' | 'vacuum-into' | 'attach' | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] as Token;
    const d = clause.length - 1;
    const group = groups[d] as SqliteGroup;
    const ends = isPunct(t, ')') || isPunct(t, ';');
    if (!ends && !group.broken && !keepsSqliteGroup(group, t, tokens[i - 1])) group.broken = true;
    if (t.type === 'punct') {
      if (t.text === '(') {
        // A nested group inside a list of plain names is malformed (keepsSqliteGroup); in a CREATE TABLE body it
        // is a type size, a DEFAULT, CHECK or GENERATED expression, or a constraint's list.
        const kind = sqliteGroupKind(tokens, i, group, joinUsing === i - 1, stmtStart, d === 0);
        const primaryKey = kind === 'names' && isKeyword(tokens[i - 1], 'key') && isKeyword(tokens[i - 2], 'primary');
        groups.push({ kind, broken: false, start: provisional.length, constraints: false, primaryKey });
        if (kind !== 'none') lists++;
        clause.push(undefined);
        joined.push(false);
      } else if (t.text === ')' && d > 0) {
        close(false);
      } else if (t.text === ';') {
        // The statement ends here; groups still open are malformed.
        while (groups.length > 1) close(true);
        clause[0] = undefined;
        joined[0] = false;
        stmtStart = i + 1;
        command = undefined;
      } else if (t.text === ',' && clause[d] === 'from') joined[d] = true;
      continue;
    }
    if (t.type === 'word' || t.type === 'qident') {
      // After a sign SQLite takes a literal only: it rejects a word there, which is no reason to keep it.
      const defaultAt = isPunct(tokens[i - 1], '-') || isPunct(tokens[i - 1], '+') ? i - 2 : i - 1;
      if (isKeyword(tokens[defaultAt], 'default') && !isKeyword(tokens[defaultAt - 1], 'set') && !isWord(t, SQLITE_DEFAULT_KEPT)) redact(i);
    }
    if (t.type === 'word') {
      const w = t.text.toLowerCase();
      if (w === 'pragma' && startsSqliteCommand(tokens, i, stmtStart)) redactSqlitePragmaValue(tokens, i, collapse);
      // A collation other than SQLite's own is `?`: one that is never used is never looked up (X-4). An application's own collation loses its name too.
      if (w === 'collate') {
        const name = tokens[i + 1];
        if ((name?.type === 'word' || name?.type === 'qident') && !isWord(name, SQLITE_COLLATIONS)) redact(i + 1);
      }
      // Inside what one already took, a nested one has nothing left to do; looking again would be quadratic.
      if (i >= argumentsEnd && w === 'raise' && isPunct(tokens[i + 1], '(') && isWord(tokens[i + 2], SQLITE_RAISE_MESSAGE) && isPunct(tokens[i + 3], ',') && !isPunct(tokens[i - 1], '.')) {
        argumentsEnd = sqliteArgumentsEnd(tokens, i + 1);
        collapse(i + 4, argumentsEnd);
      }
      if (command === 'attach' && isNameToken(t) && !isPunct(tokens[i + 1], '(')) {
        const keyword = w === 'database' && (isKeyword(tokens[i - 1], 'attach') || isKeyword(tokens[i - 1], 'detach'));
        if (!keyword) redact(i);
      }
      if ((w === 'vacuum' || w === 'attach' || w === 'detach') && startsSqliteCommand(tokens, i, stmtStart)) {
        command = w === 'vacuum' ? 'vacuum' : 'attach';
        if (command === 'attach') redactSqliteAttachRoots(tokens, i, collapse);
      } else if (w === 'into' && command === 'vacuum') {
        command = 'vacuum-into';
        let end = i + 1;
        while (end < tokens.length && !isPunct(tokens[end], ';')) end++;
        collapse(i + 1, end);
      }
      if (group.kind === 'columns' && isPunct(tokens[i - 1], ',') && SQLITE_TABLE_CONSTRAINT.has(w)) group.constraints = true;
      if (w === 'using' && clause[d] === 'from' && joined[d] && endsSqliteFromItem(tokens, i - 1)) joinUsing = i;
      // "IS [NOT] DISTINCT FROM x" compares with an expression; it does not start a FROM clause.
      if ((w === 'from' && !isKeyword(tokens[i - 1], 'distinct')) || w === 'join') {
        clause[d] = 'from';
        joined[d] = w === 'join';
      } else if (w === 'set') clause[d] = 'set';
      // WINDOW starts a clause only as "WINDOW name AS"; otherwise it is a name (an alias).
      else if (clause[d] === 'from' && SQLITE_FROM_END.has(w) && (w !== 'window' || isKeyword(tokens[i + 2], 'as'))) clause[d] = undefined;
      else if (clause[d] === 'set' && SQLITE_SET_END.has(w)) clause[d] = undefined;
      continue;
    }
    if (t.type === 'qident' && (command === 'attach' || (command === 'vacuum-into' && t.text[0] === '"'))) {
      redact(i);
      continue;
    }
    if (t.type !== 'qident' || t.text[0] !== '"') continue;
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    const name =
      isPunct(next, '.') ||
      isPunct(prev, '.') ||
      (isWord(prev, SQLITE_NAME_AFTER) && !(isKeyword(prev, 'from') && isKeyword(tokens[i - 2], 'distinct'))) ||
      clause[d] === 'from' ||
      (clause[d] === 'set' && (isKeyword(prev, 'set') || isPunct(prev, ',')) && isPunct(next, '=')) ||
      (isKeyword(next, 'as') && isPunct(tokens[i + 2], '(') && (isKeyword(prev, 'with') || isKeyword(prev, 'recursive') || isPunct(prev, ',')));
    // Inside a list or body these keep rules are provisional too: a malformed one gives their names back (F5:
    // `INSERT INTO t (a FROM "x")`).
    if (name) {
      if (lists > 0) provisional.push(i);
      continue;
    }
    if (group.kind !== 'none' && !group.broken && (isPunct(prev, '(') || isPunct(prev, ','))) provisional.push(i);
    else redact(i);
  }
  // Groups never closed (an unterminated or truncated statement) are malformed.
  while (groups.length > 1) close(true);
  return droppedAny ? out.filter((_, k) => !dropped[k]) : out;
}

// The fixed words of PostgreSQL's own settings, each for the setting it belongs to. Any other word, on any other setting, is a value
// this code cannot tell from a secret: PostgreSQL stores `SET app.db_password = postgres`. The server rejects a word outside each of
// these domains (src-01-r2/closure-probe.cjs), apart from search_path, which takes any word and only ever means a schema.
const POSTGRES_BOOLEAN = 'on off true false';
const POSTGRES_ENCODINGS = 'utf8 latin1 sql_ascii unicode';
const POSTGRES_TIME_ZONES = 'utc gmt local';
const POSTGRES_XML_OPTIONS = 'content document';
const POSTGRES_MESSAGES = 'debug debug1 debug2 debug3 debug4 debug5 log info notice warning error fatal panic';
const POSTGRES_CLOSED_SETTINGS = new Map<string, Set<string>>();
for (const [words, names] of [
  [POSTGRES_BOOLEAN, 'standard_conforming_strings check_function_bodies row_security escape_string_warning array_nulls quote_all_identifiers lo_compat_privileges jit transform_null_equals transaction_read_only transaction_deferrable default_transaction_read_only default_transaction_deferrable synchronize_seqscans parallel_leader_participation log_duration'],
  ['on off true false local', 'synchronous_commit'],
  ['public pg_catalog', 'search_path'],
  [POSTGRES_ENCODINGS, 'client_encoding'],
  [POSTGRES_TIME_ZONES, 'timezone'],
  ['iso sql postgres german dmy mdy ymd', 'datestyle'],
  ['postgres postgres_verbose sql_standard iso_8601', 'intervalstyle'],
  ['hex escape', 'bytea_output'],
  [POSTGRES_XML_OPTIONS, 'xmloption'],
  ['origin replica local', 'session_replication_role'],
  [POSTGRES_MESSAGES, 'client_min_messages log_min_messages log_min_error_statement'],
  ['auto', 'plan_cache_mode'],
  ['none', 'log_statement'],
] as Array<[string, string]>) {
  for (const name of names.split(' ')) POSTGRES_CLOSED_SETTINGS.set(name, new Set(words.split(' ')));
}
const POSTGRES_BOOLEAN_WORDS = new Set(POSTGRES_BOOLEAN.split(' '));
const POSTGRES_ENCODING_WORDS = POSTGRES_CLOSED_SETTINGS.get('client_encoding') as Set<string>;
const POSTGRES_TIME_ZONE_WORDS = POSTGRES_CLOSED_SETTINGS.get('timezone') as Set<string>;
const POSTGRES_XML_OPTION_WORDS = POSTGRES_CLOSED_SETTINGS.get('xmloption') as Set<string>;
const POSTGRES_SEARCH_PATH_WORDS = POSTGRES_CLOSED_SETTINGS.get('search_path') as Set<string>;
/** What a setting named by the single word `name` may keep. A quoted or qualified name is not known to be that setting. */
const postgresDomain = (name: Token): Set<string> | undefined => {
  if (name.type !== 'word') return undefined;
  const word = name.text.toLowerCase();
  // Every enable_* setting of PostgreSQL's own is a boolean; an extension's would have a qualified name.
  return word.startsWith('enable_') ? POSTGRES_BOOLEAN_WORDS : POSTGRES_CLOSED_SETTINGS.get(word);
};
// Every word of SET TRANSACTION and SET SESSION CHARACTERISTICS AS TRANSACTION.
const POSTGRES_TRANSACTION_WORDS = new Set('isolation level read committed uncommitted repeatable serializable write only deferrable not snapshot'.split(' '));

type PostgresRedact = (i: number) => void;

/** The "=" or TO that follows a setting's name. */
const isPostgresAssign = (t: Token | undefined): boolean => isPunct(t, '=') || isKeyword(t, 'to');
const isPostgresName = (t: Token | undefined): boolean => t?.type === 'word' || t?.type === 'qident';

/** Whether a token of a value of a setting with this domain is a name-like token SQLOrbit cannot tell from data. DEFAULT is syntax. */
const isPostgresValueHazard = (t: Token, domain: Set<string> | undefined): boolean =>
  (t.type === 'word' && !isKeyword(t, 'default') && !(domain !== undefined && isWord(t, domain))) || (t.type === 'qident' && !(t.text === '"$user"' && domain === POSTGRES_SEARCH_PATH_WORDS));

/**
 * Redacts a setting's value from `from`. Nothing may follow it, so every word and quoted token up to the statement's end is
 * checked (fail closed). Returns where the value ended.
 */
function redactPostgresValue(tokens: Token[], from: number, end: number, redact: PostgresRedact, domain?: Set<string>): number {
  for (let k = from; k < end; k++) if (isPostgresValueHazard(tokens[k] as Token, domain)) redact(k);
  return end;
}

/**
 * The clause after SET at `setAt` (`set_rest` in PostgreSQL's grammar). A setting's value (`var_value`) takes a bare word
 * or a double-quoted token as a string, so `SET app.key = secret` and `SET app.key = "secret"` set the value to that text
 * (independent report of 2026-11-03, finding V-2). The setting's name stays, as do the forms that hold no value: fixed
 * transaction words, constraint and role names (`SET CONSTRAINTS a DEFERRED`, `SET ROLE r`). Whatever else follows is not known to be anything but data. Returns where
 * the clause ended.
 */
function redactPostgresSetClause(tokens: Token[], setAt: number, end: number, redact: PostgresRedact, stored = false): number {
  // Not a form PostgreSQL accepts, so nothing after this point is known to be anything but data.
  const rest = (from: number): number => redactPostgresValue(tokens, from, end, redact);
  let k = setAt + 1;
  // A keyword of this clause only if a setting's name does not go on after it: `schema.x` and `constraints.x` are settings.
  const free = (word: string): boolean => isKeyword(tokens[k], word) && !isPostgresAssign(tokens[k + 1]) && !isPunct(tokens[k + 1], '.');
  if (free('local') || (free('session') && !isKeyword(tokens[k + 1], 'characteristics') && !isKeyword(tokens[k + 1], 'authorization'))) k++;
  if (free('session') && (isKeyword(tokens[k + 1], 'characteristics') || isKeyword(tokens[k + 1], 'authorization'))) {
    // SET [LOCAL] SESSION AUTHORIZATION role: a role name the server checks, as in SET ROLE. Under ALTER … SET it stores any text unchecked (R-2).
    if (isKeyword(tokens[k + 1], 'authorization')) return rest(stored ? k + 2 : k + 3);
    k += 2;
    if (!isKeyword(tokens[k], 'as') || !isKeyword(tokens[k + 1], 'transaction')) return rest(k);
    k++;
  }
  if (k >= end) return k;
  if (free('transaction')) {
    let j = k + 1;
    for (; j < end; j++) {
      const t = tokens[j] as Token;
      if (t.type === 'punct' && t.text === ',') continue;
      if (t.type === 'placeholder' && isKeyword(tokens[j - 1], 'snapshot')) continue;
      if (isWord(t, POSTGRES_TRANSACTION_WORDS)) continue;
      if (isPostgresName(t)) redact(j);
    }
    return j;
  }
  if (free('constraints')) return end;
  if (free('role')) return rest(stored ? k + 1 : k + 2);
  if (free('time') && isKeyword(tokens[k + 1], 'zone')) return redactPostgresValue(tokens, k + 2, end, redact, POSTGRES_TIME_ZONE_WORDS);
  if (free('names')) return redactPostgresValue(tokens, k + 1, end, redact, POSTGRES_ENCODING_WORDS);
  if (free('catalog') || free('schema')) return rest(k + 1);
  if (free('xml') && isKeyword(tokens[k + 1], 'option')) return redactPostgresValue(tokens, k + 2, end, redact, POSTGRES_XML_OPTION_WORDS);
  // A generic setting: name[.name…] followed by = or TO and its value, or FROM CURRENT.
  const name = k;
  if (!isPostgresName(tokens[k])) return rest(k);
  k++;
  while (isPunct(tokens[k], '.') && isPostgresName(tokens[k + 1])) k += 2;
  if (isPostgresAssign(tokens[k])) return redactPostgresValue(tokens, k + 1, end, redact, k === name + 1 ? postgresDomain(tokens[name] as Token) : undefined);
  if (isKeyword(tokens[k], 'from') && isKeyword(tokens[k + 1], 'current') && k + 2 >= end) return k + 2;
  return rest(name);
}

/** RESET's names, from `at` (the RESET) to `end`: RESET takes any setting's name unchecked and does nothing with one it does not hold, so nothing says it is a name (R-5). */
function redactPostgresResetNames(tokens: Token[], at: number, end: number, redact: PostgresRedact): void {
  for (let k = at + 1; k < end; k++) if (isPostgresName(tokens[k]) && !(k === at + 1 && isKeyword(tokens[k], 'all'))) redact(k);
}

/** The statements with a setting's value that the policy lets through: SET, RESET, and ALTER ROLE | USER | DATABASE | SYSTEM … SET | RESET. */
function redactPostgresStatement(tokens: Token[], start: number, end: number, redact: PostgresRedact): void {
  if (isKeyword(tokens[start], 'set')) {
    redactPostgresSetClause(tokens, start, end, redact);
    return;
  }
  // The statement RESET (X-4): `RESET app.word` succeeds whether or not such a setting exists, for any word, so a qualified name there is checked by nothing.
  // A one-part name is checked: the server rejects one it does not know (42704), and a rejected statement is withheld. Measured on PostgreSQL 17.
  if (isKeyword(tokens[start], 'reset')) {
    let qualified = false;
    for (let k = start + 1; k < end && !qualified; k++) qualified = isPunct(tokens[k], '.');
    if (qualified) redactPostgresResetNames(tokens, start, end, redact);
    return;
  }
  if (!isKeyword(tokens[start], 'alter')) return;
  const kind = (tokens[start + 1] as Token | undefined)?.text.toLowerCase();
  if (kind !== 'role' && kind !== 'user' && kind !== 'database' && kind !== 'system') return;
  const at = postgresSettingsClause(tokens, start + 1, kind);
  if (isKeyword(tokens[at], 'reset')) {
    redactPostgresResetNames(tokens, at, end, redact);
    return;
  }
  if (!isKeyword(tokens[at], 'set')) return;
  // ALTER DATABASE name SET TABLESPACE name moves the database; there is no setting of that name in this form.
  if (kind === 'database' && isKeyword(tokens[at + 1], 'tablespace') && !isPostgresAssign(tokens[at + 2]) && !isPunct(tokens[at + 2], '.')) return;
  redactPostgresSetClause(tokens, at, end, redact, true);
}

// SQL/XML takes a bare word as the XML name it writes into the result (R-5): `xmlelement(name x)` returns <x/>. Which word holds it, per function. The name is one to the
// server and up to five tokens here (U&"…" UESCAPE '…', X-2), so nameEnd finds it and it leaves one "?": every spelling of a name is one statement shape.
const POSTGRES_XML_NAME_AFTER = new Map([['xmlelement', 'name'], ['xmlpi', 'name'], ['xmlforest', 'as'], ['xmlattributes', 'as']]);

/** PostgreSQL setting values, statement by statement (see `redactPostgresSetClause`), and SQL/XML names. Linear: two passes at most, a stack with one entry per open "(". */
function redactPostgresSettings(tokens: Token[]): Token[] {
  let out: Token[] | undefined;
  const redact: PostgresRedact = (i) => {
    out ??= tokens.slice();
    out[i] = { type: 'placeholder', text: '?', spaced: (tokens[i] as Token).spaced };
  };
  let start = 0;
  const xml: Array<string | undefined> = [];
  // The other tokens of a multi-token name. Removed once the loop is done, because every index in it, and in the rules it calls, is one into `tokens`.
  let spent: Set<number> | undefined;
  for (let i = 0; i <= tokens.length; i++) {
    const t = tokens[i];
    if (i < tokens.length && !isPunct(t, ';')) {
      if (t?.type === 'punct') {
        if (t.text === '(') {
          const before = tokens[i - 1];
          xml.push(before?.type === 'word' && before.text.length >= 5 && (before.text[0] === 'x' || before.text[0] === 'X') ? POSTGRES_XML_NAME_AFTER.get(before.text.toLowerCase()) : undefined);
        }
        else if (t.text === ')') xml.pop();
      } else if (t?.type === 'word' && xml.length && xml[xml.length - 1] !== undefined && t.text.toLowerCase() === xml[xml.length - 1] && isPostgresName(tokens[i + 1]) && (xml[xml.length - 1] === 'as' || isPunct(tokens[i - 1], '('))) {
        redact(i + 1);
        // nameEnd passes over words, quoted identifiers, placeholders, "&" and ".", so no "(" or ")" of the stack above. It is -1 after a trailing ".", which the server rejects:
        // the loop then just goes on. Each jump is forward, and a failed scan cannot repeat over the same tokens (the next one has no name after it), so this stays linear.
        const end = nameEnd(tokens, i + 1);
        if (end !== -1) {
          for (let k = i + 2; k < end; k++) (spent ??= new Set()).add(k);
          i = end - 1;
        }
      }
      continue;
    }
    xml.length = 0;
    if (i > start) redactPostgresStatement(tokens, start, i, redact);
    start = i + 1;
  }
  const result = out ?? tokens;
  return spent ? result.filter((_, k) => !(spent as Set<number>).has(k)) : result;
}

// MariaDB and MySQL SET (development finding D3). Each list below is a domain the server enforces, verified live
// against the servers: a word outside it is rejected, so a kept word cannot be arbitrary text.
// Words stay only for the variable they belong to: `on`, `row` and `system` are stored verbatim in `init_connect`.
const MYSQL_CLOSED_SETTINGS = new Map<string, Set<string>>();
for (const [words, names] of [
  [['on', 'off'], 'autocommit foreign_key_checks unique_checks sql_log_bin sql_safe_updates sql_big_selects sql_notes sql_warnings sql_quote_show_create sql_auto_is_null general_log slow_query_log big_tables profiling innodb_strict_mode log_bin_trust_function_creators'],
  [['on', 'off', 'disabled'], 'event_scheduler'],
  [['row', 'statement', 'mixed'], 'binlog_format'],
  [['system'], 'time_zone'],
  [MYSQL_ENGINES, 'default_storage_engine default_tmp_storage_engine'],
  [MYSQL_CHARSETS, 'character_set_client character_set_connection character_set_results character_set_server character_set_database'],
] as Array<[string[], string]>) {
  for (const name of names.split(' ')) MYSQL_CLOSED_SETTINGS.set(name, new Set(words));
}
// Constants, not text the application wrote. TRUE and FALSE are rejected by string variables.
const MYSQL_VALUE_CONSTANTS = new Set(['default', 'null', 'true', 'false', 'current_timestamp', 'current_date', 'current_time']);
// The statements with a SET clause. Anything else's SET is a SET statement, however it is reached.
const MYSQL_CLAUSE_OPENERS = new Set('update insert replace load signal resignal alter'.split(' '));
// Before such a word, it is not a statement: CREATE OR REPLACE, BEFORE UPDATE ON t, ON UPDATE, a routine's or an event's name.
const MYSQL_NOT_OPENER_AFTER = new Set('or before after on key as trigger event procedure function definer table into from join to follows precedes case if elseif while until when exists'.split(' '));
// Structure inside an expression. Everything else there is an operand, not told from data.
const MYSQL_EXPRESSION_WORDS = new Set('and or not xor is null true false like between in case when then else end div mod collate binary interval regexp rlike distinct current_timestamp current_date current_time'.split(' '));
const MYSQL_SCOPES = new Set(['global', 'session', 'local', 'persist', 'persist_only']);
const MYSQL_TRANSACTION_WORDS = new Set('isolation level read committed uncommitted repeatable serializable write only'.split(' '));

// The words of ODBC's escape that mean something. The servers parse and ignore any other: `SELECT {word 1}` is 1 (R-5).
const MYSQL_ODBC_WORDS = new Set(['d', 't', 'ts', 'fn', 'oj']);

// R-1 (2026-12-09). On a swe7 connection the servers read these as letters (MariaDB not "\"): `not~null` is one bare word, which at the root of
// a SET value is text, and `role~x` or `x~for` is one name. The connection's character set cannot be seen, so a SET statement in a statement holding one
// of these keeps only its SET: not its words, its shape, or where its names, values or FOR are. "[" ends reading, which does the same (redactMysqlSettings).
const MYSQL_SWE7_LETTERS = new Set(['\\', ']', '^', '{', '}', '~']);

const isMysqlAssign = (t: Token | undefined): boolean => isPunct(t, '=') || isPunct(t, ':=');
const isMysqlOperand = (t: Token | undefined): boolean => t?.type === 'word' || t?.type === 'qident';

/** The bare name of the variable a target's last token spells: `@@global.x`, `m1.x` and `` `x` `` are all `x`. */
function mysqlVariableName(t: Token): string {
  const text = t.text.toLowerCase();
  const name = text.slice(text.lastIndexOf('.') + 1);
  return t.type === 'qident' ? name.slice(1, -1) : name.replace(/^@@?/, '');
}

function redactMysqlRest(tokens: Token[], from: number, end: number, redact: PostgresRedact): void {
  for (let k = from; k < end; k++) if (isMysqlOperand(tokens[k])) redact(k);
}

/**
 * The value at [from, to). The servers turn a bare word into a string only at the root, so a word or `` `…` ``, with or
 * without parentheses and a unary sign, is the value (`SET GLOBAL init_connect = secret`). It stays only if it is a constant
 * or belongs to `variable`'s enforced domain. In a larger expression the servers read words as columns and reject them at
 * the top of a statement; in a routine they may be locals. Those cannot be told from data, so only function names and
 * operators stay. A subquery holds real names and is left as it is.
 */
function redactMysqlValue(tokens: Token[], from: number, to: number, variable: string, redact: PostgresRedact): void {
  let operands = 0;
  let root = -1;
  for (let k = from; k < to; k++) {
    const t = tokens[k] as Token;
    if (isKeyword(t, 'select')) return;
    if (isPunct(t, '(') || isPunct(t, ')') || isPunct(t, '+') || isPunct(t, '-')) continue;
    operands++;
    root = k;
  }
  if (operands === 1) {
    const t = tokens[root] as Token;
    if (!isMysqlOperand(t) || isPunct(tokens[root + 1], '(')) return;
    if (t.type === 'word') {
      const word = t.text.toLowerCase();
      if (MYSQL_VALUE_CONSTANTS.has(word) || MYSQL_CLOSED_SETTINGS.get(variable)?.has(word)) return;
      if (variable.startsWith('collation_') && isMysqlCollation(word)) return;
    }
    redact(root);
    return;
  }
  for (let k = from; k < to; k++) {
    const t = tokens[k] as Token;
    if (t.type === 'qident' || (t.type === 'word' && !isPunct(tokens[k + 1], '(') && !isWord(t, MYSQL_EXPRESSION_WORDS))) redact(k);
  }
}

/**
 * `[scope] target {= | :=} value [, …]`, up to the statement's end or, for SET STATEMENT, the FOR at the list's level. The
 * target is the variable's name and stays. A form that is not this is not understood, so nothing in it is kept. Returns
 * where the list ended.
 */
function redactMysqlAssignments(tokens: Token[], from: number, end: number, redact: PostgresRedact, stopAtFor: boolean): number {
  let k = from;
  while (k < end) {
    if (isWord(tokens[k], MYSQL_SCOPES) && !isMysqlAssign(tokens[k + 1])) k++;
    const name = k;
    let adjacent = false;
    while (k < end && (isMysqlOperand(tokens[k]) || tokens[k]?.type === 'var' || isPunct(tokens[k], '.'))) {
      const t = tokens[k] as Token;
      const previous = tokens[k - 1];
      if (k > name && !isPunct(t, '.') && !isPunct(previous, '.') && !(previous?.type === 'var' && previous.text.endsWith('.'))) adjacent = true;
      k++;
    }
    if (k === name || adjacent || k >= end || !isMysqlAssign(tokens[k])) {
      redactMysqlRest(tokens, name, end, redact);
      return end;
    }
    const variable = mysqlVariableName(tokens[k - 1] as Token);
    const value = k + 1;
    let depth = 0;
    let e = value;
    for (; e < end; e++) {
      const t = tokens[e] as Token;
      if (isPunct(t, '(')) depth++;
      else if (isPunct(t, ')')) depth = Math.max(0, depth - 1);
      else if (depth === 0 && (isPunct(t, ',') || (stopAtFor && isKeyword(t, 'for')))) break;
    }
    redactMysqlValue(tokens, value, e, variable, redact);
    if (e >= end || !isPunct(tokens[e], ',')) return e;
    k = e + 1;
  }
  return end;
}

/**
 * A SET statement starting at the SET at `set` (see the D3 note above MYSQL_CHARSETS for what is kept, and why). Returns where
 * it ended: the statement's end, or after SET STATEMENT's FOR, where another statement starts.
 */
function redactMysqlSetStatement(tokens: Token[], set: number, end: number, redact: PostgresRedact): number {
  const k = set + 1;
  const first = tokens[k];
  const free = (at: number, word: string): boolean => isKeyword(tokens[at], word) && !isMysqlAssign(tokens[at + 1]) && !isPunct(tokens[at + 1], '.');
  // SET NAMES charset [COLLATE collation], SET CHARACTER SET charset, SET CHARSET charset.
  const charsetAt = free(k, 'names') || free(k, 'charset') ? k + 1 : free(k, 'character') && isKeyword(tokens[k + 1], 'set') ? k + 2 : -1;
  if (charsetAt !== -1) {
    for (let j = charsetAt; j < end; j++) {
      const t = tokens[j];
      if (!isMysqlOperand(t)) continue;
      const word = (t as Token).type === 'word' ? (t as Token).text.toLowerCase() : '';
      const kept = j === charsetAt ? MYSQL_CHARSETS.includes(word) || word === 'default' : (j === charsetAt + 1 && word === 'collate') || (isKeyword(tokens[j - 1], 'collate') && isMysqlCollation(word));
      if (!kept) redact(j);
    }
    return end;
  }
  // SET PASSWORD [FOR user] = value: the account is a name.
  if (free(k, 'password')) {
    let at = k + 1;
    while (at < end && !isPunct(tokens[at], '=')) at++;
    if (at >= end) redactMysqlRest(tokens, k + 1, end, redact);
    else redactMysqlValue(tokens, at + 1, end, 'password', redact);
    return end;
  }
  // Names: SET ROLE r, SET DEFAULT ROLE r FOR u, SET RESOURCE GROUP g.
  if (free(k, 'role') || (isKeyword(first, 'default') && isKeyword(tokens[k + 1], 'role')) || (free(k, 'resource') && isKeyword(tokens[k + 1], 'group'))) return end;
  if (free(k, 'statement')) {
    const stop = redactMysqlAssignments(tokens, k + 1, end, redact, true);
    return isKeyword(tokens[stop], 'for') ? stop + 1 : end;
  }
  // SET [GLOBAL | SESSION | LOCAL] TRANSACTION …
  const transaction = isWord(first, MYSQL_SCOPES) ? k + 1 : k;
  if (free(transaction, 'transaction')) {
    for (let j = transaction + 1; j < end; j++) if (isMysqlOperand(tokens[j]) && !isWord(tokens[j], MYSQL_TRANSACTION_WORDS)) redact(j);
    return end;
  }
  redactMysqlAssignments(tokens, k, end, redact, false);
  return end;
}

/** Whether a clause's opening word can stand after `t`. Punctuation means an expression or a name, apart from ";" and the ")" closing a WITH clause. */
const mayPrecedeMysqlOpener = (t: Token | undefined): boolean => !((t?.type === 'punct' && !isPunct(t, ')') && !isPunct(t, ';')) || isWord(t, MYSQL_NOT_OPENER_AFTER));

/** Whether `t` can follow the clause's opening word `opener`. A statement goes on with a word. */
function mayFollowMysqlOpener(opener: Token, t: Token | undefined): boolean {
  if ((t?.type !== 'word' && t?.type !== 'qident') || isKeyword(t, 'on') || isKeyword(t, 'or')) return false;
  if (isKeyword(opener, 'load')) return isKeyword(t, 'data') || isKeyword(t, 'xml');
  return !isKeyword(opener, 'alter') || (!isKeyword(t, 'event') && !isKeyword(t, 'definer'));
}

/** Whether the word at `k` starts a statement that has a SET clause. */
function opensMysqlSetClause(tokens: Token[], k: number): boolean {
  const t = tokens[k] as Token;
  if (!isWord(t, MYSQL_CLAUSE_OPENERS) || !mayPrecedeMysqlOpener(tokens[k - 1]) || !mayFollowMysqlOpener(t, tokens[k + 1])) return false;
  // SIGNAL and RESIGNAL may be a condition's or a trigger's name. As the statement they go on with SQLSTATE, or with a condition's name and SET.
  if (isKeyword(t, 'signal') || isKeyword(t, 'resignal')) {
    const one = tokens[k + 1] as Token;
    return isKeyword(one, 'sqlstate') || (isMysqlOperand(one) && isKeyword(tokens[k + 2], 'set'));
  }
  return true;
}

/** Whether the SET at `k` is part of something else: a type (SET(…)), CHARACTER SET, a qualified name (t.set), or ON DELETE | UPDATE SET NULL | DEFAULT. */
function isMysqlSetWord(tokens: Token[], k: number): boolean {
  const before = tokens[k - 1];
  if (isPunct(tokens[k + 1], '(') || isKeyword(before, 'character') || isPunct(before, '.')) return true;
  return (isKeyword(before, 'delete') || isKeyword(before, 'update')) && isKeyword(tokens[k - 2], 'on');
}

/**
 * MariaDB and MySQL setting values, statement by statement. Every SET is a SET statement unless a statement with a SET clause has
 * started, or it is part of something else: a list of the places a SET statement may stand is what an earlier retest got
 * past (CREATE OR REPLACE, a handler in an event, a routine named rt.load). Getting this wrong now costs a name, not a value.
 * Linear: each token of a segment is visited once. `cut`: reading stopped before the input's end, so the last statement's last word may go on.
 */
function redactMysqlSettings(tokens: Token[], cut: boolean): Token[] {
  let out: Token[] | undefined;
  const redact: PostgresRedact = (i) => {
    out ??= tokens.slice();
    out[i] = { type: 'placeholder', text: '?', spaced: (tokens[i] as Token).spaced };
  };
  // Tokens of a range that became one "?" (R-1), after its first. Removed once the loop is done, because every index here is one into `tokens`.
  let spent: Set<number> | undefined;
  let start = 0;
  for (let i = 0; i <= tokens.length; i++) {
    if (i < tokens.length && !isPunct(tokens[i], ';')) continue;
    // R-1: whether the statement's words may not be the server's, because it holds a letter of swe7 or reading stopped in it (`true` of `trueé`,
    // or of `true[x` on swe7, is part of a longer word). Found in one pass, so that each SET checks it in constant time.
    let unsure = cut && i === tokens.length;
    for (let k = start; k < i && !unsure; k++) unsure = tokens[k]?.type === 'punct' && MYSQL_SWE7_LETTERS.has((tokens[k] as Token).text);
    // SELECT and DELETE have no SET clause, and no SET statement can stand in them either: the server rejects those.
    let clause = isKeyword(tokens[start], 'select') || isKeyword(tokens[start], 'delete');
    let depth = 0;
    for (let k = start; k < i; k++) {
      const t = tokens[k] as Token;
      if (isPunct(t, '(')) depth++;
      else if (isPunct(t, ')')) depth--;
      else if (isPunct(t, '{') && isMysqlOperand(tokens[k + 1]) && !isWord(tokens[k + 1], MYSQL_ODBC_WORDS)) redact(k + 1);
      if (t.type !== 'word') continue;
      if (isKeyword(t, 'set')) {
        if (clause || depth > 0 || isMysqlSetWord(tokens, k)) continue;
        if (unsure) {
          // R-1: everything after this SET, to the statement's end, is one "?".
          if (k + 1 < i) redact(k + 1);
          for (let j = k + 2; j < i; j++) (spent ??= new Set()).add(j);
          k = i - 1;
        } else k = redactMysqlSetStatement(tokens, k, i, redact) - 1;
      } else if (depth <= 0 && opensMysqlSetClause(tokens, k)) clause = true;
    }
    start = i + 1;
  }
  const result = out ?? tokens;
  return spent ? result.filter((_, k) => !(spent as Set<number>).has(k)) : result;
}

/** The visible tokens with the bodies of executable comments put back where they stood, for the statement policy to read. */
function withExecutableBodies(tokens: Token[], bodies: ExecutableBody[]): Token[] {
  if (!bodies.length) return tokens;
  const merged: Token[] = [];
  let next = 0;
  for (let i = 0; i <= tokens.length; i++) {
    for (; next < bodies.length && (bodies[next] as ExecutableBody).at <= i; next++) {
      for (const t of (bodies[next] as ExecutableBody).tokens) merged.push({ ...t, hidden: true });
    }
    if (i < tokens.length) merged.push(tokens[i] as Token);
  }
  return merged;
}

/** Normalizes raw SQL. Never returns any literal value contained in `rawSql`. */
export function normalizeSql(rawSql: string, options: NormalizeOptions = {}): NormalizedSql {
  return normalizeForRecording(rawSql, options, false).normalized;
}

/** {@link normalizeSql}, with the literal-preserving text the collector hashes. Not exported from the package. */
export function normalizeForRecording(rawSql: string, options: NormalizeOptions = {}, wantCanonical = true): RecordingRead {
  try {
    return readForRecording(rawSql, options, wantCanonical);
  } finally {
    // The rules below match RegExps against tokens, and a token is a slice of the raw statement: the last subject would keep the statement,
    // literals included, reachable after the application dropped it (PRD-07).
    forgetLastMatch();
  }
}

const NO_SUBJECT = /(?:)/;

/**
 * Makes the empty string the subject V8 keeps for the RegExp legacy statics (`RegExp.input`, `$_`, `lastMatch`, `$1`…). Every successful match
 * anywhere in the process replaces that subject and keeps it reachable until the next one, so a match over text taken from a statement or a URL
 * would keep that text, and the string it was sliced from, alive after the application dropped it (PRD-07). Called after every rule that matches a
 * RegExp against such text. Not exported from the package.
 */
export function forgetLastMatch(): void {
  NO_SUBJECT.test('');
}

/**
 * A copy of `text` that shares no storage with the strings it was built from. V8 keeps the parent of a slice (SlicedString) and both halves of a
 * concatenation (ConsString) alive until the result is flattened, so `long.slice(0, n)` keeps all of `long`. Concatenating with a space and
 * slicing it off again flattens into a new string of the result's own length. Not exported from the package.
 */
export function detachedCopy(text: string): string {
  return ` ${text}`.slice(1);
}

const isSign = (code: number): boolean => code === 43 || code === 45;

/** Is this placeholder token one that the application gave, and not a literal? A sign can be folded into it. */
function isBinding(text: string, dialect: PolicyDialect): boolean {
  const at = isSign(text.charCodeAt(0)) ? 1 : 0;
  const next = text.charCodeAt(at + 1);
  switch (text.charCodeAt(at)) {
    case 63: // "?", "?1", and "??", mysql2's placeholder for an identifier
    case 36: // "$1", "$name"; in PostgreSQL "$tag$…$tag$" is a literal
      return dialect !== 'postgres' || isDigit(next);
    case 58: // ":name"
    case 64: // "@name"
    case 35: // "#name"
      return true;
    default:
      return false;
  }
}

function readForRecording(rawSql: string, options: NormalizeOptions, wantCanonical: boolean): RecordingRead {
  const dialect = options.dialect ?? 'generic';
  // No verified grammar, so no reading of the input at all: not its text, its length, its first word or its quoting. An engine can read a bare word
  // as text and need no ";" between statements (SQL Server: `INSERT t EXEC p word`, `SELECT 1 CREATE ROLE word`), so nothing here could tell safe from not.
  if (dialect === 'generic') return { normalized: UNSUPPORTED_ENGINE_RESULT, canonical: undefined, bindings: [] };
  const max = options.maxInputLength ?? 50_000;
  const cut = rawSql.length > max;
  let input = cut ? rawSql.slice(0, max) : rawSql;
  // R-1. This code reads characters; the server reads the bytes a driver made of them, in a character set this code cannot see. ASCII is the same bytes in every
  // client character set the servers allow, and means the same apart from two cases: on swe7 "[ \ ] ^ { } ~" are letters (see MYSQL_SWE7_LETTERS; "|", "`" and "@" too, but only in the name of a user variable: see variableNameHazard), and in
  // some DEL is no control character, so outside a literal or comment reading ends at it, directly after "--" too. What a non-ASCII character is depends on the driver and
  // the connection: whitespace or half of a multi-byte character, for two. So nothing after one is read, ever: no option, declaration or check can change
  // that, because no connection's effective character set can be observed for the life of the connection (SRC-01, K-1).
  const mysql = dialect === 'mysql';
  // A match here makes the raw statement the last RegExp subject; normalizeForRecording() clears it when reading ends (PRD-07).
  const nonAscii = mysql ? input.search(/[^\x00-\x7f]/) : -1;
  const encodingUnverified = nonAscii !== -1;
  if (encodingUnverified) input = input.slice(0, nonAscii);
  const tokenized = tokenize(input, dialect);
  const merged = mysql ? withExecutableBodies(tokenized.tokens, tokenized.executableBodies) : tokenized.tokens;
  const inputTruncated = cut || tokenized.limited;
  // The statement type is one of a fixed set, read from what the server is sure to read, whatever the policy keeps.
  // A statement whose head may be in an executable comment has no such word.
  const visible = mysql ? merged.filter((t) => !t.hidden) : merged;
  const statementType = merged[0]?.hidden ? 'OTHER' : statementTypeOf(visible);
  const policy = applyStatementPolicy(merged, dialect, MAX_TOKENS);
  // The policy has dealt with every executable comment: nothing that is left can change what the visible tokens are, so the rules read those alone.
  const read = mysql ? policy.tokens.filter((t) => !t.hidden) : policy.tokens;
  let tokens = dialect === 'sqlite' ? redactSqliteDoubleQuoted(redactSqliteCastTypes(read)) : dialect === 'postgres' ? redactPostgresSettings(read) : redactMysqlSettings(read, tokenized.remainderRedacted || encodingUnverified || inputTruncated);
  tokens = redactBareValues(tokens, cut);
  // Trailing semicolons do not change the statement.
  while (tokens.length && tokens[tokens.length - 1]?.type === 'punct' && tokens[tokens.length - 1]?.text === ';') tokens.pop();
  tokens = collapseLists(tokens);
  let sql = render(tokens);
  // A fixed label, never text of the input. Nothing after it is known to be anything else, so it says all there is: a marker after it would only
  // say something about the input.
  if (policy.withheld !== undefined) sql = sql ? `${sql}; ${policy.withheld}` : policy.withheld;
  else if (encodingUnverified) sql = sql ? `${sql} ${ENCODING_NOTE}` : ENCODING_NOTE;
  else if (tokenized.remainderRedacted) sql += ' /* rest redacted: ambiguous quoting */';
  else if (inputTruncated) sql += ' /* truncated */';
  // Token texts are slices of the raw input, and V8 keeps a slice's whole parent string alive: a
  // statement that renders to one long token would otherwise keep the raw SQL (literals, comments)
  // reachable from the event store. Concatenating and slicing again yields a fresh copy.
  sql = detachedCopy(sql);
  // A statement executable comments hid whole renders as nothing: one blank row for whatever they held.
  const emptied = sql === '' && merged.length > 0;
  if (emptied) sql = STATEMENT_WITHHELD_NOTE;
  const remainderRedacted = tokenized.remainderRedacted || encodingUnverified;
  const withheld = policy.withheld !== undefined || remainderRedacted || emptied;
  // A cut statement can be any statement past the cut, and one with a comment dropped may hold more than `sql` shows.
  const patternsReadable = !withheld && !inputTruncated && !policy.droppedComment;
  const normalized: NormalizedSql = { sql, fingerprint: fingerprintOf(sql), statementType, inputTruncated, remainderRedacted, classification: withheld ? 'withheld' : 'recognized', encodingUnverified, patternsReadable };
  let canonical: string | undefined;
  const bindings: string[] = [];
  if (wantCanonical && patternsReadable && statementType === 'SELECT') {
    canonical = '';
    for (const t of read) {
      const text = t.raw ?? t.text;
      canonical += `${text} `;
      if (t.type === 'placeholder' && isBinding(text, dialect)) bindings.push(isSign(text.charCodeAt(0)) ? text.slice(1) : text);
    }
  }
  return { normalized, canonical, bindings };
}

const UNSUPPORTED_ENGINE_RESULT: NormalizedSql = Object.freeze({
  sql: UNSUPPORTED_ENGINE_WITHHELD,
  fingerprint: fingerprintOf(UNSUPPORTED_ENGINE_WITHHELD),
  statementType: 'OTHER',
  inputTruncated: false,
  remainderRedacted: false,
  classification: 'withheld',
  encodingUnverified: false,
  patternsReadable: false,
});

/**
 * Engine labels that select the SQLite rules (F-7). Only labels that name the SQLite library itself are listed:
 *  - SQLite drivers verified in TypeORM 0.3.31 and 1.1.2 (the latter removed the `sqlite` driver): sqlite,
 *    better-sqlite3, sqljs, capacitor, cordova, expo, nativescript, react-native (SRC-06);
 *  - `node:sqlite`, Node's built-in binding, against which the SQLite rules are verified (sqlite-c1-c4 and the
 *    operand tests prepare every case with it, double-quoted strings on and off);
 *  - `sqlite3`, the binding Knex's and Sequelize's SQLite clients run on; @sqlorbit/knex already records Knex's
 *    `sqlite3` dialect as SQLite.
 * Not listed, so unsupported: SQLite-derived or SQLite-hosting engines whose grammar or runtime is not verified here
 * (`libsql`, `d1`, `bun:sqlite`), driver names of ORMs that are not verified here (`better-sqlite`) and any other
 * label. An application recording such an engine can pass `engine: 'sqlite'` to select the SQLite rules.
 * Keep engine metadata unchanged; classify these aliases wherever queries enter the collector.
 */
const SQLITE_ENGINES = new Set(['sqlite', 'better-sqlite3', 'sqljs', 'capacitor', 'cordova', 'expo', 'nativescript', 'react-native', 'node:sqlite', 'sqlite3']);

/**
 * Maps an engine label to the dialect whose verified rules read its SQL. Every other label is `generic`: an engine with no verified policy, whose
 * statements are withheld whole. That includes engines that speak a listed engine's protocol but have grammar of their own, not verified here:
 * SQL Server, Oracle, Redshift, CockroachDB, Aurora, TiDB. An application that accepts the risk can pass the label of the rules it wants.
 */
export function dialectForEngine(engine: string): SqlDialect {
  const e = engine.toLowerCase();
  if (e === 'mysql' || e === 'mariadb') return 'mysql';
  if (e === 'postgres' || e === 'postgresql') return 'postgres';
  if (SQLITE_ENGINES.has(e)) return 'sqlite';
  return 'generic';
}

/** The family whose error codes a label's driver reports. Only decides how a code is read into a fixed category, never what SQL is kept. */
export function errorFamilyForEngine(engine: string): SqlDialect {
  const e = engine.toLowerCase();
  if (e === 'aurora-mysql') return 'mysql';
  if (e === 'cockroachdb' || e === 'aurora-postgres') return 'postgres';
  return dialectForEngine(e);
}

/**
 * Truncates normalized SQL for storage/display without splitting a surrogate pair. A truncated result is a string of its own: a slice, or a
 * concatenation not yet flattened, would keep the whole of `sql` alive for as long as the result is kept (PRD-01).
 */
export function truncateSql(sql: string, maxLength: number): { sql: string; truncated: boolean } {
  if (sql.length <= maxLength) return { sql, truncated: false };
  let end = maxLength;
  const code = sql.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end--;
  return { sql: detachedCopy(`${sql.slice(0, end)}…`), truncated: true };
}
