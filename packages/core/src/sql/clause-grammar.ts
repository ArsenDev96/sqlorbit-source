import type { Token } from './normalize';

/**
 * Clause-level grammar for DDL and utility statements (SRC-01, findings N-2 and N-3).
 *
 * A recognized first word used to authorize whatever followed it, and a rule then redacted the value positions it knew. That is fail-open one
 * level down: `ADD COLUMN b INT AS (a + 1), SECONDARY_ENGINE = word` and `CREATE TABLE t (a INT) SECONDARY_ENGINE word` kept their text. Here
 * a statement keeps its structure only if ALL of it matches a form below, written per dialect. Nothing is known about a token by default: a
 * word is a keyword of the form, a closed-set value, or stands where the form takes a name. Anything else, a table option nobody listed
 * included, fails the match and the statement is withheld. A form missing from these tables costs diagnostic text, never a value.
 *
 * Expressions in parentheses (a CHECK, a generated column, an index's parts) are read as a unit: there a bare word is a column or a function to
 * the engine, as in a SELECT, and a statement the engine rejects is withheld anyway. That holds only where the engine reads the clause. Under
 * IF [NOT] EXISTS it may skip all of it and succeed, whatever it holds (R-3), so nothing after that name is kept: see conditionalTailAt.
 *
 * Patterns: lowercase words and punctuation are literal; UPPERCASE names an atom or another rule; `[x]` optional; `[x]*` repeated; `{a | b}` the
 * first alternative that matches. Matching takes no recursion on the input: rules nest to a fixed depth, parentheses are jumped through a table
 * built once per statement, and each repetition consumes at least one token. So a statement costs O(tokens × a constant of the grammar).
 */

export interface ClauseContext {
  view: Token[];
  /** The lowercased text of each word; '' for any other token. */
  lower: string[];
  /** For each "(": the index of its ")", or -1 if it has none. */
  close: Int32Array;
  redactions: number[];
  collapses: Array<[number, number]>;
}

type Matcher = (c: ClauseContext, at: number) => number;

const set = (s: string): Set<string> => new Set(s.split(' '));
const isPunct = (t: Token | undefined, text: string): boolean => t?.type === 'punct' && t.text === text;

export function contextOf(view: Token[]): ClauseContext {
  const n = view.length;
  const lower = new Array<string>(n);
  const close = new Int32Array(n).fill(-1);
  const stack: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = view[i] as Token;
    lower[i] = t.type === 'word' ? t.text.toLowerCase() : '';
    if (t.type !== 'punct') continue;
    if (t.text === '(') stack.push(i);
    else if (t.text === ')' && stack.length) close[stack.pop() as number] = i;
  }
  return { view, lower, close, redactions: [], collapses: [] };
}

/** The index after a name at `at`, or -1: a word, quoted identifier or placeholder, PostgreSQL's U&"…" [UESCAPE '…'], any of these qualified with ".". */
function nameAt(c: ClauseContext, at: number): number {
  let k = at;
  for (;;) {
    const t = c.view[k];
    if (c.lower[k] === 'u' && isPunct(c.view[k + 1], '&') && c.view[k + 2]?.type === 'qident') {
      k += 3;
      if (c.lower[k] === 'uescape' && c.view[k + 1]?.type === 'placeholder') k += 2;
    } else if (t?.type === 'word' || t?.type === 'qident' || t?.type === 'placeholder') k++;
    else return -1;
    if (!isPunct(c.view[k], '.')) return k;
    k++;
  }
}

// Words that continue a form where an optional name may stand: taken as a name, they would hide the clause they open.
const NOT_A_NAME = set('primary unique foreign check using on read write low_priority key index default not null references constraint');
const bareNameAt = (c: ClauseContext, at: number): number => (NOT_A_NAME.has(c.lower[at] as string) ? -1 : nameAt(c, at));

function groupAt(c: ClauseContext, at: number): number {
  if (!isPunct(c.view[at], '(')) return -1;
  const end = c.close[at] as number;
  return end === -1 ? -1 : end + 1;
}

/** ( name [, name]* ) */
function nameListAt(c: ClauseContext, at: number): number {
  if (!isPunct(c.view[at], '(')) return -1;
  const end = c.close[at] as number;
  if (end === -1) return -1;
  let k = at + 1;
  for (;;) {
    k = nameAt(c, k);
    if (k === -1) return -1;
    if (k === end) return end + 1;
    if (!isPunct(c.view[k], ',')) return -1;
    k++;
  }
}

function namesAt(c: ClauseContext, at: number): number {
  let k = nameAt(c, at);
  while (k !== -1 && isPunct(c.view[k], ',')) {
    const next = nameAt(c, k + 1);
    if (next === -1) return k;
    k = next;
  }
  return k;
}

/** PostgreSQL storage parameters: ( name[.name] [= value] , … ). The name stays; every word and quoted token of a value is `?`, read as text by the engine. */
function storageOptionsAt(c: ClauseContext, at: number): number {
  if (!isPunct(c.view[at], '(')) return -1;
  const end = c.close[at] as number;
  if (end === -1) return -1;
  let k = at + 1;
  for (;;) {
    k = nameAt(c, k);
    if (k === -1) return -1;
    if (isPunct(c.view[k], '=')) {
      k++;
      const from = k;
      while (k < end && !isPunct(c.view[k], ',')) {
        const t = c.view[k] as Token;
        if (t.type === 'word' || t.type === 'qident') c.redactions.push(k);
        else if (t.type === 'punct' && t.text !== '-' && t.text !== '+') return -1;
        k++;
      }
      if (k === from) return -1;
    }
    if (k === end) return end + 1;
    if (!isPunct(c.view[k], ',')) return -1;
    k++;
  }
}

/**
 * PostgreSQL `RESET ( name[.name] , … )` on a table, column, index or view. The server removes a parameter the relation holds and does nothing with any other
 * name, so no name here is checked by anyone (X-4's line, applied to this position by the fresh assessment, F-1). Each name, in any spelling, is one `?`.
 * `SET ( name = value )` is `storageOptionsAt`: the server rejects an unknown name there (22023), so that name stays.
 */
function resetOptionsAt(c: ClauseContext, at: number): number {
  if (!isPunct(c.view[at], '(')) return -1;
  const end = c.close[at] as number;
  if (end === -1) return -1;
  let k = at + 1;
  for (;;) {
    const next = nameAt(c, k);
    if (next === -1) return -1;
    c.collapses.push([k, next]);
    k = next;
    if (k === end) return end + 1;
    if (!isPunct(c.view[k], ',')) return -1;
    k++;
  }
}

const UTILITY_OPTION_VALUES = set('on off true false json text xml yaml');
/** A utility's options: ( name [value] , … ), as in EXPLAIN and VACUUM. A value's word stays only if the engine takes it from a closed set. */
function utilityOptionsAt(c: ClauseContext, at: number): number {
  if (!isPunct(c.view[at], '(')) return -1;
  const end = c.close[at] as number;
  if (end === -1) return -1;
  let k = at + 1;
  for (;;) {
    if (c.view[k]?.type !== 'word') return -1;
    k++;
    while (k < end && !isPunct(c.view[k], ',')) {
      const t = c.view[k] as Token;
      if (t.type === 'punct') return -1;
      if ((t.type === 'word' && !UTILITY_OPTION_VALUES.has(c.lower[k] as string)) || t.type === 'qident') c.redactions.push(k);
      k++;
    }
    if (k === end) return end + 1;
    k++;
  }
}

const closedSet = (words: Set<string>, literal = true): Matcher => (c, at) => (words.has(c.lower[at] as string) || (literal && c.view[at]?.type === 'placeholder') ? at + 1 : -1);

// MariaDB and MySQL. Each is a set the server enforces: a word outside it is rejected, or for ENGINE substituted, and is never stored.
export const MYSQL_CHARSETS = ('utf8mb4 utf8mb3 utf8 latin1 ascii binary big5 dec8 cp850 hp8 koi8r latin2 swe7 ujis sjis hebrew tis620 euckr koi8u gb18030 gb2312 greek cp1250 gbk latin5 armscii8 ucs2 cp866 keybcs2 macce macroman cp852 latin7 cp1251 utf16 utf16le cp1256 cp1257 utf32 geostd8 cp932 eucjpms').split(' ');
export const MYSQL_ENGINES = ('innodb myisam aria memory heap csv archive blackhole merge mrg_myisam federated ndb ndbcluster rocksdb s3 spider sequence columnstore connect').split(' ');
const MYSQL_COLLATION = new RegExp(`^(${MYSQL_CHARSETS.join('|')})_[a-z0-9_]+$`);
export const isMysqlCollation = (word: string): boolean => MYSQL_COLLATION.test(word) && /_(ci|cs|bin|as_cs|ai_ci)$/.test(word);
const collationAt: Matcher = (c, at) => {
  const w = c.lower[at] as string;
  return w === 'default' || w === 'binary' || isMysqlCollation(w) || c.view[at]?.type === 'placeholder' ? at + 1 : -1;
};
const MYSQL_TYPES = set('bit tinyint bool boolean smallint mediumint int int1 int2 int3 int4 int8 integer bigint serial decimal dec numeric fixed number float float4 float8 double real date datetime timestamp time year char character nchar national varchar varchar2 nvarchar varbinary binary tinyblob blob mediumblob longblob tinytext text mediumtext longtext long enum set json geometry point linestring polygon multipoint multilinestring multipolygon geometrycollection geomcollection uuid inet4 inet6 vector xmltype clob raw middleint');
const MYSQL_TYPE_MODIFIERS = set('unsigned signed zerofill varying precision byte ascii unicode binary varchar varbinary char character');
function mysqlTypeAt(c: ClauseContext, at: number): number {
  if (!MYSQL_TYPES.has(c.lower[at] as string)) return -1;
  let k = at + 1;
  for (;;) {
    const g = groupAt(c, k);
    if (g !== -1) k = g;
    const w = c.lower[k] as string;
    // CHARACTER opens an attribute, CHARACTER SET x, unless it is NATIONAL CHARACTER or LONG … .
    if (!MYSQL_TYPE_MODIFIERS.has(w) || (w === 'character' && c.lower[k + 1] === 'set') || (w === 'binary' && c.lower[k + 1] === 'set')) return k;
    k++;
  }
}
const MYSQL_DEFAULT_WORDS = set('null true false current_timestamp current_date current_time localtime localtimestamp now curdate curtime');
/** DEFAULT's operand: a literal, a constant, a function's call or a parenthesized expression. A bare word is withheld whatever it means. */
const mysqlDefaultAt: Matcher = (c, at) => {
  const t = c.view[at];
  if (t?.type === 'placeholder') return at + 1;
  const group = groupAt(c, at);
  if (group !== -1) return group;
  if (t?.type !== 'word') return -1;
  const call = groupAt(c, at + 1);
  if (call !== -1) return call;
  return MYSQL_DEFAULT_WORDS.has(c.lower[at] as string) ? at + 1 : -1;
};

const POSTGRES_TYPE_CONTINUATION = set('varying precision with without time zone year month day hour minute second to character');
function postgresTypeAt(c: ClauseContext, at: number): number {
  let k = bareNameAt(c, at);
  if (k === -1) return -1;
  for (;;) {
    const g = groupAt(c, k);
    if (g !== -1) k = g;
    if (!POSTGRES_TYPE_CONTINUATION.has(c.lower[k] as string)) break;
    k++;
  }
  // int[], int[3], int ARRAY[3], int ARRAY.
  if (c.lower[k] === 'array') k++;
  while (isPunct(c.view[k], '[')) {
    k++;
    if (c.view[k]?.type === 'placeholder') k++;
    if (!isPunct(c.view[k], ']')) return -1;
    k++;
  }
  return k;
}
const POSTGRES_DEFAULT_WORDS = set('null true false current_timestamp current_date current_time localtime localtimestamp current_user session_user current_role user array interval timestamp date time with without zone varying precision character');
const POSTGRES_DEFAULT_ENDS = set('not null primary unique check references generated collate constraint deferrable initially storage compression on');
/** DEFAULT's expression, up to the next attribute. A word stays if it is a constant, calls a function, or names a type after "::". */
const postgresDefaultAt: Matcher = (c, at) => {
  let k = at;
  let brackets = 0;
  for (; k < c.view.length; k++) {
    const t = c.view[k] as Token;
    if (t.type === 'punct') {
      if (t.text === '(') {
        const end = c.close[k] as number;
        if (end === -1) return -1;
        k = end;
      } else if (t.text === '[') brackets++;
      else if (t.text === ']') brackets--;
      else if ((t.text === ',' && brackets === 0) || t.text === ')') break;
      continue;
    }
    if (t.type === 'placeholder') continue;
    const w = c.lower[k] as string;
    if (k > at && POSTGRES_DEFAULT_ENDS.has(w)) break;
    const after = isPunct(c.view[k - 1], '::') || isPunct(c.view[k - 1], '.') || isPunct(c.view[k + 1], '.') || isPunct(c.view[k + 1], '(');
    if (!after && !POSTGRES_DEFAULT_WORDS.has(w)) return -1;
  }
  return k === at ? -1 : k;
};

// SQLite takes any words as a column's type and stores them: `CREATE TABLE t (a word secret word)`. These are the words real schemas use.
export const SQLITE_TYPE_WORDS = set('int integer tinyint smallint mediumint bigint unsigned big int2 int4 int8 character varchar nchar native nvarchar varying char text clob blob real double precision float numeric decimal boolean bool date datetime timestamp time json jsonb uuid money binary varbinary long');
function sqliteTypeAt(c: ClauseContext, at: number): number {
  let k = at;
  while (SQLITE_TYPE_WORDS.has(c.lower[k] as string)) {
    k++;
    const g = groupAt(c, k);
    if (g !== -1) {
      for (let i = k + 1; i < g - 1; i++) if (c.view[i]?.type !== 'placeholder' && !isPunct(c.view[i], ',')) return -1;
      k = g;
    }
  }
  return k;
}
/** A column's DEFAULT in SQLite. A word or quoted token here is a value; the SQLite rule in normalize.ts replaces it. */
const sqliteDefaultAt: Matcher = (c, at) => {
  const k = isPunct(c.view[at], '-') || isPunct(c.view[at], '+') ? at + 1 : at;
  const t = c.view[k];
  if (t?.type === 'placeholder' || t?.type === 'word' || t?.type === 'qident') return k + 1;
  return groupAt(c, k);
};

const QUERY_HEADS = set('select with values table');
const WRITING_QUERY_HEADS = set('select with values table insert update delete merge');
const queryOf = (heads: Set<string>): Matcher => (c, at) => {
  let k = at;
  while (isPunct(c.view[k], '(')) k++;
  return heads.has(c.lower[k] as string) ? c.view.length : -1;
};

const ATOMS: Record<string, Matcher> = {
  NAME: nameAt,
  BARENAME: bareNameAt,
  NAMES: namesAt,
  NAMELIST: nameListAt,
  GROUP: groupAt,
  LIT: (c, at) => (c.view[at]?.type === 'placeholder' ? at + 1 : -1),
  VAL: (c, at) => (c.view[at]?.type === 'placeholder' || c.lower[at] === 'default' ? at + 1 : -1),
  VAR: (c, at) => (c.view[at]?.type === 'var' ? at + 1 : -1),
  ANYEXPR: (c, at) => (at < c.view.length ? c.view.length : -1),
  /** To the next "," at this level. */
  EXPRCOMMA: (c, at) => {
    let k = at;
    for (; k < c.view.length && !isPunct(c.view[k], ','); k++) {
      if (isPunct(c.view[k], ')')) break;
      if (isPunct(c.view[k], '(')) {
        const end = c.close[k] as number;
        if (end === -1) return -1;
        k = end;
      }
    }
    return k === at ? -1 : k;
  },
  /** The rest of the statement is the engine's to read as text: one `?`. */
  REST: (c, at) => {
    if (at < c.view.length) c.collapses.push([at, c.view.length]);
    return c.view.length;
  },
  QUERY: queryOf(QUERY_HEADS),
  ANYQUERY: queryOf(WRITING_QUERY_HEADS),
  STORAGEOPTIONS: storageOptionsAt,
  RESETOPTIONS: resetOptionsAt,
  UTILITYOPTIONS: utilityOptionsAt,
  ENUMLIST: (c, at) => {
    const end = groupAt(c, at);
    if (end === -1) return -1;
    for (let i = at + 1; i < end - 1; i++) if (c.view[i]?.type !== 'placeholder' && !isPunct(c.view[i], ',')) return -1;
    return end;
  },
  ENGINE: closedSet(new Set(MYSQL_ENGINES)),
  CHARSET: closedSet(new Set([...MYSQL_CHARSETS, 'default'])),
  COLLATION: collationAt,
  MYTYPE: mysqlTypeAt,
  MYDEFAULT: mysqlDefaultAt,
  PGTYPE: postgresTypeAt,
  PGDEFAULT: postgresDefaultAt,
  SQTYPE: sqliteTypeAt,
  SQDEFAULT: sqliteDefaultAt,
};

const RULES: Record<string, string> = {
  // ---- Shared
  ONACTION: `{restrict | cascade | set null | set default | no action}`,
  REFERENCES: `references NAME [GROUP] [match {full | partial | simple}] [on {delete | update} ONACTION]*`,
  DEFERRAL: `[{not deferrable | deferrable}] [initially {deferred | immediate}]`,

  // ---- MariaDB and MySQL: table options. A word stays only from a closed set; every other value must be a literal. An option nobody listed fails the match.
  MYTABLEOPTION: `{
      [storage] engine [=] ENGINE
    | [default] {charset | character set} [=] CHARSET
    | [default] collate [=] COLLATION
    | row_format [=] {default | dynamic | fixed | compressed | redundant | compact | page}
    | {auto_increment | avg_row_length | checksum | table_checksum | delay_key_write | key_block_size | max_rows | min_rows | pack_keys | page_checksum | stats_auto_recalc | stats_persistent | stats_sample_pages | transactional | encryption_key_id | page_compressed | page_compression_level | sequence | autoextend_size | comment | compression | connection | password | encryption | engine_attribute | secondary_engine_attribute} [=] VAL
    | encrypted [=] {yes | no | default | LIT}
    | {data | index} directory [=] LIT
    | insert_method [=] {no | first | last}
    | with system versioning
    | storage {disk | memory | default}
    | start transaction
  }`,
  MYTABLEOPTIONS: `[MYTABLEOPTION [[,] MYTABLEOPTION]*]`,
  MYONUPDATE: `on update MYDEFAULT`,
  MYGENERATED: `[generated always] as GROUP [{virtual | stored | persistent}]`,
  // No REFERENCES here: both servers parse a column's own REFERENCES and ignore it, so nothing checks what it names (R-3).
  MYCOLATTR: `{
      not null | null
    | default MYDEFAULT
    | auto_increment | serial default value
    | primary key | key | unique [key]
    | comment LIT
    | collate COLLATION
    | {charset | character set} CHARSET
    | column_format {fixed | dynamic | default}
    | storage {disk | memory | default}
    | MYONUPDATE
    | MYGENERATED
    | visible | invisible
    | [constraint [BARENAME]] check GROUP [[not] enforced]
    | {with | without} system versioning
    | srid LIT
    | ref_system_id = LIT
  }`,
  MYCOLUMN: `NAME MYTYPE [MYCOLATTR]*`,
  MYINDEXOPTION: `{using {btree | hash | rtree} | key_block_size [=] LIT | comment [=] LIT | visible | invisible | ignored | not ignored}`,
  MYINDEXBODY: `[BARENAME] [using {btree | hash | rtree}] GROUP [MYINDEXOPTION]*`,
  MYCONSTRAINT: `{
      [constraint [BARENAME]] primary key [using {btree | hash}] GROUP [MYINDEXOPTION]*
    | [constraint [BARENAME]] unique [{index | key}] MYINDEXBODY
    | [constraint [BARENAME]] foreign key [BARENAME] GROUP REFERENCES
    | [constraint [BARENAME]] check GROUP [[not] enforced]
    | {index | key} [if not exists] MYINDEXBODY
    | {fulltext | spatial} [{index | key}] [if not exists] MYINDEXBODY
    | period for {system_time | NAME} GROUP
  }`,
  MYELEMENT: `{MYCONSTRAINT | MYCOLUMN}`,
  MYBODY: `( MYELEMENT [, MYELEMENT]* )`,
  MYPARTITIONDEF: `partition NAME [values {less than {maxvalue | GROUP} | in GROUP}] [{[storage] engine [=] ENGINE | comment [=] LIT}]*`,
  MYPARTITION: `partition by [linear] {hash GROUP | key [algorithm = LIT] [GROUP] | range [columns] GROUP | list [columns] GROUP} [partitions LIT] [( MYPARTITIONDEF [, MYPARTITIONDEF]* )]`,
  MYCREATETABLE: `create [or replace] [temporary] table [if not exists] NAME {
      like NAME
    | ( like NAME )
    | [MYBODY] MYTABLEOPTIONS [MYPARTITION] [[{ignore | replace}] [as] QUERY]
  }`,
  MYPOSITION: `[{first | after NAME}]`,
  MYALTERACTION: `{
      add MYCONSTRAINT
    | add [column] [if not exists] ( MYCOLUMN [, MYCOLUMN]* )
    | add [column] [if not exists] MYCOLUMN MYPOSITION
    | drop primary key
    | drop foreign key [if exists] NAME
    | drop {index | key} [if exists] NAME
    | drop {constraint | check} [if exists] NAME
    | drop [column] [if exists] NAME [{restrict | cascade}]
    | modify [column] [if exists] MYCOLUMN MYPOSITION
    | change [column] [if exists] NAME MYCOLUMN MYPOSITION
    | alter {index | key} NAME {visible | invisible | ignored | not ignored}
    | alter {check | constraint} NAME [not] enforced
    | alter [column] [if exists] NAME {set default MYDEFAULT | drop default | set {visible | invisible}}
    | rename column [if exists] NAME to NAME
    | rename {index | key} [if exists] NAME to NAME
    | rename [{to | as}] NAME
    | convert to {charset | character set} CHARSET [collate COLLATION]
    | order by NAME [{asc | desc}]
    | {disable | enable} keys
    | {discard | import} tablespace
    | algorithm [=] {default | inplace | copy | instant | nocopy}
    | lock [=] {default | none | shared | exclusive}
    | force
    | {with | without} validation
    | {add | drop} system versioning
    | MYPARTITION
    | MYTABLEOPTION
  }`,
  MYALTERTABLE: `alter [{online | offline}] [ignore] table [if exists] NAME [{wait LIT | nowait}] [MYALTERACTION [[,] MYALTERACTION]*]`,
  MYCREATEINDEX: `create [or replace] [{online | offline}] [{unique | fulltext | spatial}] index [if not exists] NAME [using {btree | hash | rtree}] on NAME [{wait LIT | nowait}] GROUP [{MYINDEXOPTION | algorithm [=] {default | inplace | copy | instant | nocopy} | lock [=] {default | none | shared | exclusive}}]*`,
  MYVIEW: `[if not exists] NAME [NAMELIST] as QUERY`,
  MYSEQOPTION: `{
      increment [{by | =}] LIT | minvalue [=] LIT | nominvalue | no minvalue | maxvalue [=] LIT | nomaxvalue | no maxvalue
    | start [{with | =}] LIT | cache [=] LIT | nocache | cycle | nocycle | no cycle | restart [{with | =}] LIT | restart | as MYTYPE
  }`,
  MYSTATEMENT_create: `{
      MYCREATETABLE
    | MYCREATEINDEX
    | create [or replace] view MYVIEW
    | create [or replace] [temporary] sequence [if not exists] NAME [{MYSEQOPTION | MYTABLEOPTION}]*
    | create [or replace] {database | schema} [if not exists] NAME REST
  }`,
  MYSTATEMENT_alter: `{
      MYALTERTABLE
    | alter view NAME [NAMELIST] as QUERY
    | alter sequence [if exists] NAME [MYSEQOPTION]*
  }`,
  MYSTATEMENT_drop: `{
      drop [temporary] {table | tables} [if exists] NAMES [{wait LIT | nowait}] [{restrict | cascade}]
    | drop view [if exists] NAMES [{restrict | cascade}]
    | drop {database | schema} [if exists] NAME
    | drop [{online | offline}] index [if exists] NAME on NAME [{wait LIT | nowait | algorithm [=] {default | inplace | copy | instant | nocopy} | lock [=] {default | none | shared | exclusive}}]*
    | drop {trigger | function | procedure | event} [if exists] NAME
    | drop [temporary] sequence [if exists] NAMES
    | drop prepare NAME
  }`,
  MYSHOWFILTER: `[{like LIT | where ANYEXPR}]`,
  MYSTATEMENT_show: `show {
      [{full | extended}]* {tables | columns | fields} [{from | in} NAME] [{from | in} NAME] MYSHOWFILTER
    | {databases | schemas} MYSHOWFILTER
    | [{global | session | local | all}] {variables | status} MYSHOWFILTER
    | create {table | view | database | schema | procedure | function | trigger | event | sequence} [if not exists] NAME
    | {index | indexes | keys} {from | in} NAME [{from | in} NAME] [where ANYEXPR]
    | [full] processlist
    | {warnings | errors} [limit LIT [{, | offset} LIT]]
    | count ( * ) {warnings | errors}
    | [storage] engines | plugins | privileges | authors | contributors | master status | binary log status | binary logs | master logs | replica status | slave status | replicas | slave hosts
    | table status [{from | in} NAME] MYSHOWFILTER
    | open tables [{from | in} NAME] MYSHOWFILTER
    | {collation | charset | character set} MYSHOWFILTER
    | {procedure | function} status MYSHOWFILTER
    | {events | triggers} [{from | in} NAME] MYSHOWFILTER
    | grants [for {current_user [GROUP] | LIT [@ LIT]}]
  }`,
  MYSTATEMENT_call: `call NAME [GROUP]`,
  MYSTATEMENT_do: `do ANYEXPR`,
  MYSTATEMENT_execute: `{execute immediate ANYEXPR | execute NAME [using ANYEXPR]}`,
  MYSTATEMENT_prepare: `prepare NAME from {LIT | VAR}`,
  MYSTATEMENT_deallocate: `deallocate prepare NAME`,
  MYSTATEMENT_truncate: `truncate [table] NAME [{wait LIT | nowait}]`,
  MYSTATEMENT_rename: `rename {table | tables} [if exists] NAME [{wait LIT | nowait}] to NAME [, NAME to NAME]*`,
  MYLOCKED: `NAME [[as] BARENAME] {read [local] | [low_priority] write}`,
  MYSTATEMENT_lock: `{lock {table | tables} MYLOCKED [, MYLOCKED]* [{wait LIT | nowait}] | lock instance for backup}`,
  MYSTATEMENT_unlock: `unlock {tables | table | instance}`,
  MYSTATEMENT_use: `use NAME`,
  MYTABLEADMIN: `[{no_write_to_binlog | local}] {table | tables} NAMES`,
  MYSTATEMENT_check: `check {table | tables | view} NAMES [{for upgrade | quick | fast | medium | extended | changed}]*`,
  MYSTATEMENT_optimize: `optimize MYTABLEADMIN`,
  MYSTATEMENT_repair: `repair MYTABLEADMIN [{quick | extended | use_frm | for upgrade}]*`,
  MYSTATEMENT_analyze: `{analyze MYTABLEADMIN | analyze [format = {json | traditional}] ANYQUERY}`,
  MYSTATEMENT_load: `load {data | xml} [{low_priority | concurrent}] [local] infile LIT [{replace | ignore}] into table NAME REST`,

  // ---- PostgreSQL
  PGINDEXPARAMS: `[include NAMELIST] [with STORAGEOPTIONS] [using index tablespace NAME]`,
  PGNULLS: `[nulls [not] distinct]`,
  PGCONSTRAINTBODY: `{
      check GROUP [no inherit]
    | unique PGNULLS GROUP PGINDEXPARAMS
    | primary key GROUP PGINDEXPARAMS
    | foreign key GROUP REFERENCES
  }`,
  PGCONSTRAINT: `[constraint BARENAME] PGCONSTRAINTBODY DEFERRAL`,
  PGIDENTITY: `generated {always | by default} as identity [GROUP]`,
  PGCOLATTR: `{
      not null | null
    | default PGDEFAULT
    | check GROUP [no inherit]
    | unique PGNULLS PGINDEXPARAMS
    | primary key PGINDEXPARAMS
    | REFERENCES
    | generated always as GROUP stored
    | PGIDENTITY
    | collate NAME
    | compression NAME
    | storage {plain | external | extended | main | default}
    | constraint BARENAME
    | not deferrable | deferrable | initially {deferred | immediate}
  }`,
  PGCOLUMN: `NAME PGTYPE [PGCOLATTR]*`,
  PGLIKE: `like NAME [{including | excluding} {comments | compression | constraints | defaults | generated | identity | indexes | statistics | storage | all}]*`,
  PGELEMENT: `{PGLIKE | PGCONSTRAINT | PGCOLUMN}`,
  PGBODY: `( [PGELEMENT [, PGELEMENT]*] )`,
  PGTABLETAIL: `[{inherits NAMELIST | partition by {range | list | hash} GROUP | using NAME | with STORAGEOPTIONS | without oids | on commit {preserve rows | delete rows | drop} | tablespace NAME}]*`,
  PGBOUND: `{default | for values {in GROUP | from GROUP to GROUP | with GROUP}}`,
  PGCREATETABLE: `create [{global | local}] [{temporary | temp | unlogged}] table [if not exists] NAME {
      partition of NAME [PGBODY] PGBOUND PGTABLETAIL
    | PGBODY PGTABLETAIL
    | [NAMELIST] PGTABLETAIL as ANYQUERY
  }`,
  PGALTERCOLUMN: `{
      [set data] type PGTYPE [collate NAME] [using EXPRCOMMA]
    | set default PGDEFAULT | drop default
    | {set | drop} not null
    | drop expression [if exists]
    | set statistics LIT
    | set STORAGEOPTIONS | reset RESETOPTIONS
    | set storage {plain | external | extended | main | default}
    | set compression NAME
    | add PGIDENTITY
    | drop identity [if exists]
  }`,
  PGALTERACTION: `{
      add PGCONSTRAINT
    | add [column] [if not exists] PGCOLUMN
    | drop constraint [if exists] NAME [{restrict | cascade}]
    | drop [column] [if exists] NAME [{restrict | cascade}]
    | alter constraint NAME DEFERRAL
    | alter [column] NAME PGALTERCOLUMN
    | validate constraint NAME
    | rename constraint NAME to NAME
    | rename to NAME
    | rename [column] NAME to NAME
    | set schema NAME | set tablespace NAME [nowait] | set STORAGEOPTIONS | reset RESETOPTIONS | set {logged | unlogged} | set without {cluster | oids} | set access method NAME
    | owner to NAME
    | {enable | disable} [{replica | always}] {trigger | rule} [NAME]
    | {enable | disable | force} row level security | no force row level security
    | attach partition NAME PGBOUND
    | detach partition NAME [{concurrently | finalize}]
    | cluster on NAME
    | inherit NAME | no inherit NAME
    | replica identity {default | full | nothing | using index NAME}
  }`,
  PGSEQOPTION: `{
      as PGTYPE | increment [by] LIT | minvalue LIT | no minvalue | maxvalue LIT | no maxvalue | start [with] LIT | restart [[with] LIT] | cache LIT
    | [no] cycle | owned by NAME
  }`,
  PGVIEWTAIL: `[NAMELIST] [with STORAGEOPTIONS] as ANYQUERY`,
  PGOBJECTKIND: `{table | foreign table | view | materialized view | sequence | index | schema | type | domain | extension | collation | conversion | statistics | access method | event trigger | foreign data wrapper | server | publication | subscription | language | tablespace | role | database | text search {configuration | dictionary | parser | template}}`,
  PGSTATEMENT_create: `{
      PGCREATETABLE
    | create [unique] index [concurrently] [[if not exists] BARENAME] on [only] NAME [using NAME] GROUP [include NAMELIST] PGNULLS [with STORAGEOPTIONS] [tablespace NAME] [where ANYEXPR]
    | create [or replace] [{temp | temporary}] [recursive] view NAME PGVIEWTAIL
    | create materialized view [if not exists] NAME [NAMELIST] [using NAME] [with STORAGEOPTIONS] [tablespace NAME] as ANYQUERY
    | create [{temp | temporary | unlogged}] sequence [if not exists] NAME [PGSEQOPTION]*
    | create {schema | database | extension} [if not exists] NAME REST
    | create type NAME as enum ENUMLIST
  }`,
  PGSTATEMENT_alter: `{
      alter table [if exists] [only] NAME [*] PGALTERACTION [, PGALTERACTION]*
    | alter index [if exists] NAME {rename to NAME | set tablespace NAME | set STORAGEOPTIONS | reset RESETOPTIONS | attach partition NAME | alter [column] LIT set statistics LIT}
    | alter view [if exists] NAME {alter [column] NAME {set default PGDEFAULT | drop default} | owner to NAME | rename [column] NAME to NAME | rename to NAME | set schema NAME | set STORAGEOPTIONS | reset RESETOPTIONS}
    | alter materialized view [if exists] NAME {rename to NAME | rename [column] NAME to NAME | owner to NAME | set schema NAME | set STORAGEOPTIONS | reset RESETOPTIONS}
    | alter sequence [if exists] NAME {owner to NAME | rename to NAME | set schema NAME | set {logged | unlogged} | [PGSEQOPTION]*}
    | alter type NAME {add value [if not exists] LIT [{before | after} LIT] | rename value LIT to LIT | rename to NAME | owner to NAME | set schema NAME}
    | alter schema NAME {rename to NAME | owner to NAME}
    | alter {role | user} NAME [in database NAME] {set | reset} ANYEXPR
    | alter database NAME {set | reset} ANYEXPR
    | alter system {set | reset} ANYEXPR
  }`,
  PGSTATEMENT_drop: `{
      drop {table | view | materialized view | sequence | index | schema | type | domain | extension} [concurrently] [if exists] NAMES [{cascade | restrict}]
    | drop database [if exists] NAME [[with] GROUP]
    | drop {function | procedure | routine | aggregate} [if exists] NAME [GROUP] [, NAME [GROUP]]* [{cascade | restrict}]
    | drop {trigger | rule | policy} [if exists] NAME on NAME [{cascade | restrict}]
    | drop owned by NAMES [{cascade | restrict}]
  }`,
  PGSTATEMENT_show: `show {all | time zone | transaction isolation level | session authorization | NAME}`,
  PGSTATEMENT_reset: `reset {all | time zone | transaction isolation level | session authorization | role | NAME}`,
  PGSTATEMENT_listen: `listen NAME`,
  PGSTATEMENT_unlisten: `unlisten {* | NAME}`,
  PGSTATEMENT_notify: `notify NAME [, LIT]`,
  PGSTATEMENT_checkpoint: `checkpoint`,
  PGSTATEMENT_close: `close {all | NAME}`,
  PGSTATEMENT_call: `call NAME GROUP`,
  PGSTATEMENT_deallocate: `deallocate [prepare] {all | NAME}`,
  PGSTATEMENT_discard: `discard {all | plans | sequences | temporary | temp}`,
  PGSTATEMENT_do: `do [language NAME] LIT [language NAME]`,
  PGSTATEMENT_execute: `execute NAME [GROUP]`,
  PGCURSORMOVE: `[{next | prior | first | last | absolute LIT | relative LIT | forward [{all | LIT}] | backward [{all | LIT}] | all | LIT}] [{from | in}] NAME`,
  PGSTATEMENT_fetch: `fetch PGCURSORMOVE`,
  PGSTATEMENT_move: `move PGCURSORMOVE`,
  PGSTATEMENT_lock: `lock [table] [only] NAMES [*] [in {access share | row share | row exclusive | share update exclusive | share row exclusive | share | exclusive | access exclusive} mode] [nowait]`,
  PGSTATEMENT_prepare: `{prepare transaction LIT | prepare NAME [GROUP] as ANYQUERY}`,
  PGSTATEMENT_refresh: `refresh materialized view [concurrently] NAME [with [no] data]`,
  PGSTATEMENT_reindex: `reindex [UTILITYOPTIONS] {index | table | schema | database | system} [concurrently] [NAME]`,
  PGSTATEMENT_truncate: `truncate [table] [only] NAMES [*] [{restart | continue} identity] [{cascade | restrict}]`,
  PGSTATEMENT_declare: `declare NAME [binary] [{asensitive | insensitive}] [[no] scroll] cursor [{with | without} hold] for ANYQUERY`,
  PGTABLECOLS: `NAME [NAMELIST] [, NAME [NAMELIST]]*`,
  PGSTATEMENT_analyze: `{analyze | analyse} [UTILITYOPTIONS] [verbose] [PGTABLECOLS]`,
  PGSTATEMENT_vacuum: `vacuum [UTILITYOPTIONS] [{full | freeze | verbose | analyze | analyse}]* [PGTABLECOLS]`,
  PGSTATEMENT_cluster: `cluster [UTILITYOPTIONS] [verbose] [NAME [using NAME]]`,
  PGSTATEMENT_comment: `comment on {
      column NAME
    | {function | procedure | routine | aggregate} NAME [GROUP]
    | {constraint | trigger | rule | policy} NAME on [domain] NAME
    | PGOBJECTKIND NAME
  } is {LIT | null}`,
  PGSTATEMENT_copy: `copy {GROUP | NAME [NAMELIST]} {from | to} {{stdin | stdout} REST | REST}`,

  // ---- SQLite
  SQCONFLICT: `[on conflict {rollback | abort | fail | ignore | replace}]`,
  SQREFERENCES: `references NAME [GROUP] [{on {delete | update} ONACTION | match {full | partial | simple}}]* [[not] deferrable [initially {deferred | immediate}]]`,
  SQCOLATTR: `{
      primary key [{asc | desc}] SQCONFLICT [autoincrement]
    | not null SQCONFLICT
    | null SQCONFLICT
    | unique SQCONFLICT
    | check GROUP
    | default SQDEFAULT
    | collate NAME
    | SQREFERENCES
    | [generated always] as GROUP [{stored | virtual}]
    | constraint BARENAME
  }`,
  SQCOLUMN: `NAME SQTYPE [SQCOLATTR]*`,
  SQELEMENT: `{SQCONSTRAINT | SQCOLUMN}`,
  SQCONSTRAINT: `[constraint BARENAME] {primary key GROUP SQCONFLICT | unique GROUP SQCONFLICT | check GROUP | foreign key GROUP SQREFERENCES}`,
  SQTABLETAIL: `[[,] {without rowid | strict}]*`,
  SQSTATEMENT_create: `{
      create [{temp | temporary}] table [if not exists] NAME {as QUERY | ( SQELEMENT [, SQELEMENT]* [[,] SQCONSTRAINT]* ) SQTABLETAIL}
    | create [unique] index [if not exists] NAME on NAME GROUP [where ANYEXPR]
    | create [{temp | temporary}] view [if not exists] NAME [NAMELIST] as QUERY
    | create virtual table [if not exists] NAME using NAME [( [LIT] )]
  }`,
  SQSTATEMENT_alter: `alter table NAME {rename to NAME | rename [column] NAME to NAME | add [column] SQCOLUMN | drop [column] NAME}`,
  SQSTATEMENT_drop: `drop {table | index | view | trigger} [if exists] NAME`,
  SQSTATEMENT_analyze: `analyze [NAME]`,
  SQSTATEMENT_reindex: `reindex [NAME]`,
  // The SQLite rules in normalize.ts replace every operand of these whatever it holds.
  SQSTATEMENT_vacuum: `{vacuum into ANYEXPR | vacuum [BARENAME] [into ANYEXPR]}`,
  SQSTATEMENT_attach: `attach ANYEXPR`,
  SQSTATEMENT_detach: `detach ANYEXPR`,
  SQSTATEMENT_pragma: `pragma ANYEXPR`,
};

// ---- Compiling the patterns. Once per rule, on first use, into closures.

const compiled = new Map<string, Matcher>();

function compilePattern(pattern: string): Matcher {
  const parts = pattern.replace(/([[\]{}|])/g, ' $1 ').trim().split(/\s+/);
  let p = 0;
  const parseSeq = (): Matcher => {
    const items: Matcher[] = [];
    while (p < parts.length && parts[p] !== ']' && parts[p] !== '}' && parts[p] !== '|') items.push(parseItem());
    if (items.length === 1) return items[0] as Matcher;
    return (c, at) => {
      let k = at;
      for (const item of items) {
        k = item(c, k);
        if (k === -1) return -1;
      }
      return k;
    };
  };
  const undoable = (m: Matcher): Matcher => (c, at) => {
    const r = c.redactions.length;
    const o = c.collapses.length;
    const k = m(c, at);
    if (k === -1) {
      c.redactions.length = r;
      c.collapses.length = o;
    }
    return k;
  };
  const parseItem = (): Matcher => {
    const part = parts[p++] as string;
    if (part === '[') {
      const inner = undoable(parseSeq());
      if (parts[p] !== ']') throw new Error(`clause grammar: expected ] in ${pattern}`);
      p++;
      if (parts[p] === '*') {
        p++;
        return (c, at) => {
          let k = at;
          for (;;) {
            const next = inner(c, k);
            if (next === -1 || next === k) return k;
            k = next;
          }
        };
      }
      return (c, at) => {
        const k = inner(c, at);
        return k === -1 ? at : k;
      };
    }
    if (part === '{') {
      const alternatives = [undoable(parseSeq())];
      while (parts[p] === '|') {
        p++;
        alternatives.push(undoable(parseSeq()));
      }
      if (parts[p] !== '}') throw new Error(`clause grammar: expected } in ${pattern}`);
      p++;
      return (c, at) => {
        for (const alternative of alternatives) {
          const k = alternative(c, at);
          if (k !== -1) return k;
        }
        return -1;
      };
    }
    if (ATOMS[part]) return ATOMS[part] as Matcher;
    if (RULES[part]) return (c, at) => ruleOf(part)(c, at);
    if (/^[A-Z]/.test(part)) throw new Error(`clause grammar: unknown rule ${part}`);
    if (/^[a-z_][a-z0-9_]*$/.test(part)) return (c, at) => (c.lower[at] === part ? at + 1 : -1);
    // Punctuation. "=" also stands for MariaDB's and MySQL's ":=".
    return (c, at) => {
      const t = c.view[at];
      return t?.type === 'punct' && (t.text === part || (part === '=' && t.text === ':=')) ? at + 1 : -1;
    };
  };
  return parseSeq();
}

function ruleOf(name: string): Matcher {
  let m = compiled.get(name);
  if (!m) {
    m = compilePattern(RULES[name] as string);
    compiled.set(name, m);
  }
  return m;
}

const PREFIX = { mysql: 'MYSTATEMENT_', postgres: 'PGSTATEMENT_', sqlite: 'SQSTATEMENT_' } as const;

/** Whether the statement form `head` is listed for this dialect at all. */
export function hasStatementForm(dialect: 'mysql' | 'postgres' | 'sqlite', head: string): boolean {
  return Object.prototype.hasOwnProperty.call(RULES, `${PREFIX[dialect]}${head}`);
}

/** Whether ALL of the statement from `at` is a listed form of statement `head`. Records redactions in `c`. */
export function matchesStatement(c: ClauseContext, at: number, dialect: 'mysql' | 'postgres' | 'sqlite', head: string): boolean {
  if (!hasStatementForm(dialect, head)) return false;
  return ruleOf(`${PREFIX[dialect]}${head}`)(c, at) === c.view.length;
}

/** Compiles every rule, so that a mistake in a pattern fails a test rather than a statement in production. */
export function compileAllRules(): number {
  for (const name of Object.keys(RULES)) ruleOf(name);
  return compiled.size;
}

/**
 * R-3. Where IF [NOT] EXISTS stands outside any parentheses, the engine may not read what follows the name after it: the table exists, or does not, and it
 * reports success without looking. So nothing there is known to be what a form says it is, and a bare word in it has not been checked by anyone. Where the rest
 * of the statement starts, or -1. Parentheses are jumped, so one pass.
 */
export function conditionalTailAt(c: ClauseContext, at: number): number {
  const n = c.view.length;
  for (let k = at; k < n; k++) {
    if (isPunct(c.view[k], '(')) {
      const end = c.close[k] as number;
      if (end === -1) return -1;
      k = end;
      continue;
    }
    if (c.lower[k] !== 'if') continue;
    const after = c.lower[k + 1] === 'exists' ? k + 2 : c.lower[k + 1] === 'not' && c.lower[k + 2] === 'exists' ? k + 3 : -1;
    if (after === -1) continue;
    const name = nameAt(c, after);
    if (name === -1) return after;
    // CASCADE or RESTRICT alone is a closed word, whatever the engine did with the statement.
    return name === n - 1 && (c.lower[name] === 'cascade' || c.lower[name] === 'restrict') ? -1 : name;
  }
  return -1;
}

export const nameOnlyAt = (c: ClauseContext, at: number): boolean => nameAt(c, at) === c.view.length;
export const utilityOptionsEnd = utilityOptionsAt;
