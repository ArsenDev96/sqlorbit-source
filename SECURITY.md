# Security

SQLOrbit is a **development diagnostics tool**. It holds normalized SQL of the running process in
memory and exposes it through an HTTP dashboard inside your application. Treat the dashboard as
an administrative surface. Internal records named here (for example
the release criteria, REMEDIATION.md and the SRC-01 reports) are not published ([README.md](README.md#documentation)).

> SQLOrbit undergoes automated security testing, database integration testing and AI-assisted adversarial review. Its initial release has not received an independent human security audit.
>
> Status: experimental alpha. This text is for `0.1.0-alpha.2`.
> SQLOrbit has not had an independent security review. Do not
> enable it on production systems or systems with real personal data unless you have reviewed
> this document and the code yourself.

**Not verified for 0.1.0-alpha.2.**
- No human outside the project re-tested the SRC-01 fixes, confirmed K-1's removal or verified the dashboard's lockout
  conditions (SA-02) for this release. The release policy assigns those checks to a separate-context AI-assisted
  assessment, and a version is not released while such an assessment is missing, failed or inconclusive for what changed.
  The assessments of earlier candidates for this version ended INCONCLUSIVE and are not used as a pass. SA-02's checks from
  a second machine and behind a real nginx are not performed.
- **SQL confidentiality on MariaDB and MySQL is assessed for a narrow scope only:** utf8mb4 connections to four server
  versions, through one driver version. The wider claim was not established. For any other connection to these servers, use
  `capture: "restricted"`: see [SQL confidentiality: protections and assurance](#sql-confidentiality-protections-and-assurance).
- No heap-snapshot test runs through the NestJS middleware: see "Memory is the trust boundary".
- K-1: see "What is stored, and redaction".
- swe7 connections, and DEL directly after `--`: see "MariaDB and MySQL: the connection's character set is not used".
- The dashboard's network-exposure conditions: see "Availability trade-off of that policy (SA-02)".
- Retired development values: see "Retired development values".

## Correction of statements made for 0.1.0-alpha.1

This document, as published with 0.1.0-alpha.1, made two statements that were not true
of the process's memory. They are withdrawn.

1. **"Retained events do not keep raw SQL text reachable (checked with a heap snapshot in the unit tests)."** The SQL
   that SQLOrbit stored was a separate string, but in 0.1.0-alpha.1 raw statement text could stay reachable in the
   process after the application had dropped it:
   - the last raw MariaDB or MySQL statement containing a non-ASCII character, the last paged `SELECT` with literals,
     and on Node.js 22 some MySQL `SET` statements, kept as the subject of the process-wide RegExp legacy statics
     until the next regular-expression match anywhere in the process;
   - with `@sqlorbit/typeorm`, the raw SQL text **and the parameter array, with its values,** of each query that had
     started, until the query completed, its entry was released or SQLOrbit was detached. A query whose completion
     never reached SQLOrbit (for example after another subscriber's `beforeQuery` failed, or on some driver failures)
     kept them for as long as its query runner lived, which for the SQLite drivers is the life of the DataSource;
   - with `@sqlorbit/knex`, the SQL text of each statement waiting for completion, on the same terms.

   The heap-snapshot tests of that version did not cover these paths.
2. **"The query string is always dropped."** It was never stored or shown, but in 0.1.0-alpha.1 the whole request URL,
   query string included, could stay reachable in the process: as the last RegExp subject with `@sqlorbit/http` and
   the NestJS middleware, and, for as long as the request record was retained, through a path kept under a learned
   route word of 13 or more characters, or (Express) the template of a router mounted at one literal segment of 13 or
   more characters.

**What it took to read this data.** Access to the process's memory: a heap dump, a crash or core dump, a debugger, or
code running in the process. No path was found that exposed it through the dashboard, the APIs, a log or any
persistence; SQLOrbit wrote it nowhere, and it was data the application itself had handled. If heap or crash dumps of a
process running 0.1.0-alpha.1 with SQLOrbit enabled left the host (support uploads, monitoring tools, core dumps),
treat them as possibly containing raw SQL statements, TypeORM parameter values and request URLs with their query
strings, beyond what the application itself kept. Whether any such dump left a host or was read is not known to the
project. It has not been ruled out, and no claim is made that this data was never exposed.

**Availability (`@sqlorbit/nestjs`).** In 0.1.0-alpha.1 the request-tracking middleware did not isolate SQLOrbit's own
failures. An internal error while opening a request's scope could make the application answer that request with an
error, and one in the response's `finish` or `close` listener would be thrown from an event listener, where it is
uncaught and, by default, ends the process. No input is known that causes such an error.

**Fixed in** 0.1.0-alpha.2: see "Memory is the trust boundary" under "Known residual risks"
for what SQLOrbit keeps now and what remains, and the NestJS middleware now leaves a request untracked when SQLOrbit
fails, without affecting the request or the response. Upgrading is the remedy; there is no configuration that removed
these effects in 0.1.0-alpha.1 other than disabling SQLOrbit.

**What is guaranteed now, and what is not.** Once a statement is recorded or a request has ended, SQLOrbit's retained
state (events, rows, request records, analysis, and the adapters' entries for queries in flight) keeps none of its raw
SQL text, parameter values or request URL reachable, and SQLOrbit leaves none of it as the RegExp subject. Entries for
queries in flight hold a seeded, non-cryptographic hash and lengths instead of the text. This is checked with heap
snapshots in the unit tests for the cases named in this document, on Node.js 22 and 24; it is not a proof that no other
path exists. It is not a guarantee about process memory: statements and URLs still pass through SQLOrbit transiently, a
heap dump also contains the application's and the driver's own copies and freed strings the garbage collector has not
yet reclaimed, and with `@sqlorbit/nestjs` the path of a request to the dashboard itself can stay the RegExp subject
until the next match. Anyone who can inspect the process can read raw data there; neither restricted capture nor any
other setting is a defence against that.

## Production use

SQLOrbit is a development diagnostics tool. Production use is **limited and experimental**: it is supported only as a
deliberate experiment with `profile: "production"` (restricted capture, sampling, overload protection) and no
dashboard, enabled on purpose and preferably on a subset of instances, with CPU headroom, while watching
`resources()` and the process's own CPU and memory. That profile was measured under load with one stack on one machine
(LIMITATIONS.md, "Production profile under local load (M5)"); it is not qualified for continuous production use, and
no independent human security audit has taken place.

## SQL confidentiality: protections and assurance

These are two different things: what SQLOrbit does on every connection, and for which connections a separate-context
AI-assisted assessment examines whether that works.

**Protections, on every connection:**
- Parameter values are never stored or shown.
- No text of a failed statement is kept.
- String literals, numbers, comments, and every unquoted `TRUE`, `FALSE` and `NULL` are removed, the last three also where they are
  no value, as in `NOT NULL`. Other names are kept by design, and so are the words of a fixed list in SET
  statements ([LIMITATIONS.md](LIMITATIONS.md), "Text in name positions").
- Text that SQLOrbit cannot read safely is withheld: engines without verified rules, statement forms it does not know, and what
  follows an ambiguity. On MariaDB and MySQL that includes everything from the first non-ASCII character on.
- `capture: "restricted"` keeps no SQL text at all.

**Assurance on MariaDB and MySQL, for 0.1.0-alpha.2.** The assessment of this version covers only connections for
which all of this is true:

| Item | Scope |
|---|---|
| Server | MariaDB 10.11.19 or 11.4.13, or MySQL 8.0.46 or 8.4.13: exactly the four Docker image builds below, for linux/amd64, with their default settings and the server character set `utf8mb4` |
| Client character set | `utf8mb4`, the default of mysql2 |
| `sql_mode` | The image's default, or set to `ANSI_QUOTES` or `NO_BACKSLASH_ESCAPES`; on MariaDB also to `ORACLE` or `MSSQL` |
| Driver and adapter | mysql2 3.27.0, through `@sqlorbit/mysql2` |
| Changes | None of the character set or `sql_mode` while earlier statements still wait in the driver's queue |

The four server builds, each an official Docker image, named by its digest:

| Server | Image |
|---|---|
| MariaDB 10.11.19 | `mariadb@sha256:0d0945c57f75b3a3b9ebe71aedaaad005fa5305054e8fca3d2e42a8c92b43b5e` |
| MariaDB 11.4.13 | `mariadb@sha256:d1891ede5a559f1086f55053bb8cc1569b0298338c4d72d71725a7f74f6ba620` |
| MySQL 8.0.46 | `mysql@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b` |
| MySQL 8.4.13 | `mysql@sha256:76f0358884cb92d9a086d24e5671c38048d3fef40f2588703d73eb55392d6b69` |

Any other build is outside this scope, an official one with the same version number included.
`docker image inspect --format "{{.RepoDigests}}" <image>` shows the digest of an image.
`SELECT VERSION(), @@character_set_client, @@sql_mode` shows the values of a connection.

**Everywhere else on MariaDB and MySQL, it is not established that the protections hold.** That means every other client
character set, server version or build, SQL mode and driver version, and the other SQLOrbit adapters on these servers. The
range of mysql2 versions that SQLOrbit supports is wider than the one version assessed. SQLOrbit cannot see a
connection's character set and gives no warning. No exposure is known there in this version. That does not show that there is none.

**Recommended there: `capture: "restricted"`,** and wherever a value from an SQL statement on the dashboard would be
unacceptable. It keeps no SQL text, so a statement that SQLOrbit reads differently from the server leaves no text
behind. You lose the SQL of each row: rows show a fixed label, the statement type and a fingerprint ("Restricted capture
(M4)" below). It is the default of `profile: "production"`.

**The wider claim was not established, and the scope was narrowed after that.** The goal for this version was a claim for every
client character set these four servers accept: that no output shows text the server reads as a value or a comment. Every
assessment of it, the last on 2026-12-26, ended inconclusive. None confirmed an exposure in the code of this version. But
0.1.0-alpha.1 and an earlier candidate did show a number on swe7 connections, and a large test run without a reported problem
had missed it. The owner then limited the scope for alpha versions to the table above. The rule for releases did not
change: a confirmed exposure on any connection, inside that scope or outside it, blocks a release.

**Assurance on PostgreSQL and SQLite, for 0.1.0-alpha.2.** The assessment covers exactly these two configurations:

| Engine | Version | Driver |
|---|---|---|
| PostgreSQL | 17.11 (tested in the official Docker image `postgres:17` with its default settings) | `pg` 8.23.1 |
| SQLite | 3.53.2, the version built into the driver | `better-sqlite3` 12.11.1 |

**For any other version or driver of these two, it is not established that the protections hold,** and `capture: "restricted"` is recommended.
`SHOW server_version` and `SELECT sqlite_version()` show the version. The list "Versions verified" in
[LIMITATIONS.md](LIMITATIONS.md) says where SQLOrbit was tested to work. It is not a list of what this assessment covers.

**The first assessment of the narrow scope, on 2026-12-26, ended FAIL.** A Boolean parameter was kept and shown as `TRUE` or `FALSE` when
the driver or ORM writes values into the SQL text: `query()` of mysql2, Drizzle on it, Sequelize on MariaDB, MySQL and
PostgreSQL, and MikroORM when its query logging shows parameters (`debug: true`).
While correcting it, the development side found the same for `null`, shown as `NULL`. 0.1.0-alpha.1 has both errors.

**The second, on 2026-12-27, ended FAIL too.** That correction kept `NULL` where it took it for a part of a table definition. In
`CREATE TABLE t AS VALUES (NOT NULL)` it is a value, and it was kept and shown. The code of this version has no such
exception any more: an unquoted `TRUE`, `FALSE` or `NULL` is `?` everywhere.

**The third, also on 2026-12-27, ended INCONCLUSIVE for SQL confidentiality and FAIL for resource limits.** It confirmed no exposure. These
documents did not say which builds of the four server versions are meant; the table above now does. And the limit of 100,000 tokens
for one statement could be passed, by up to almost twice, through an executable comment (`/*! … */`) on MariaDB and MySQL when
`maxInputLength` was raised well above its default. The limit now covers a statement and its comments together.

**The fourth, also on 2026-12-27, ended PASS for SQL confidentiality in this scope and FAIL for resource limits.** On SQLite the same limit
could be passed by two tokens, by a `CREATE VIRTUAL TABLE` statement that ends at the `(` before its arguments. They were fixed text, not text of the
statement. Such a statement is now withheld if it does not fit.

**The fifth, also on 2026-12-27, ended PASS for SQL confidentiality in this scope and FAIL for resource limits.** Two documented bounds on
SQLOrbit's own work did not hold: building a snapshot could take time in the square of the number of endpoints with unfinished requests only, and
very large `BigInt` values, very long parameter names and very long parameter lists were read or copied beyond the fixed bounds. The first was
corrected, the second only in part (next paragraph). Checking all other documented bounds, the development side found
one more: on SQLite, reading a statement with a long run of `:` took time in the square of its length. It is corrected too. None of these exposed
a text or value.

**The sixth, also on 2026-12-27, ended PASS for SQL confidentiality in this scope and FAIL for resource limits and for the release checks.** The
bounds on parameters limited what went into a digest, not what was taken from the application's list: a few values were taken before
the bounds were checked, or twice, and all keys of a class instance passed as parameters were listed. The bounds are now checked before a value is
taken, and [LIMITATIONS.md](LIMITATIONS.md) states them. The release tool's table of which files can affect which property missed three files. They
were added, and a new source file that the table does not name now stops a release. None of these exposed a text or value. The correction of the bounds
was again incomplete (next paragraph).

**The seventh, also on 2026-12-27, ended PASS for SQL confidentiality in this scope and for the release checks, and FAIL for resource limits.**
Comparing parameters with the numbers of a paging clause read text that was not counted towards the 256 KB, and all keys of a proxy passed as parameters could
be listed, even twice. Near the bounds, executions with the same values could also count as different. The reading of parameters was then
rewritten around one budget and one classification instead of being corrected case by case. It no longer looks into a proxy,
and findings use only parameters read in full. [LIMITATIONS.md](LIMITATIONS.md) says what this costs. None of these exposed a text or value. The
rewritten reading was still incomplete (next paragraph).

**The eighth, on 2026-12-28, ended PASS for SQL confidentiality in this scope and FAIL for resource limits and for capture attribution.** Reading an
empty place in a list searched its prototypes and could run a proxy there, and a getter in a list that is referenced more than once ran more than once.
Module namespaces were taken for plain objects, comparing the names of named parameters was not counted towards the 256 KB, and an execution with unknown
parameters could still help to make a possible N+1. SQLOrbit now takes own data properties only and runs no getter, counts each pass over the
names, and leaves such executions out of every threshold. None of these exposed a text or value. This correction was incomplete as well (next paragraph).

**A source review of that correction, also on 2026-12-28 and before any further assessment, found nine more defects.** It read the code and was not an
assessment. Code of the application could still run in two ways if the application had added getters to built-in prototypes, and what such a getter returned
could be shown as the number of parameters. A `Map` or another built-in object whose prototype had been replaced was taken for a plain object. Writing
numbers out and hashing them was counted once instead of twice, a list referenced more than once was read more than once, and a large `BigInt` was
refused although it fitted. Pagination could hide a possible N+1 in two cases, and an execution with unknown parameters could change which of many equal
findings was shown. The reported cases were corrected except one, but similar ones remained (next paragraph).

**A second source review, on the same day, found nine points, one of them about confidentiality.** The code of a failed statement's error (such as
`ER_NO_SUCH_TABLE`) was checked against a fixed list, but the string that came with the error was then kept. If a driver or application had cut it out of a
longer text, Node.js could keep that whole text in memory with it, the failed statement included. It was in no output. SQLOrbit now keeps
its own copy of the listed value. 0.1.0-alpha.1 has this defect. The other points: hashing binary data could run a getter that the application had added to a
built-in constructor, and so could reading the fields of an error; a statement was not recorded if its `parameters` field could not be read;
a `WeakRef` whose prototype had been replaced was taken for named parameters (now a documented limit, like other such objects); `:id` and `@id` were taken for one placeholder in SQLite; cutting long strings was not counted, and one comparison was counted too high; and strings that differ
only in half of a surrogate pair counted as equal. The third review (next paragraph) confirmed the correction of the error code and found related points.

**A third source review, on the same day, found 14 points. None is a known exposure in an output. Two are about text kept in memory.** If code of the application ran a
regular expression while SQLOrbit was recording, the text it matched could stay reachable in Node.js as the last one matched. SQLOrbit now clears it when its work on a statement that
it admits for recording ends, also if that fails. (For a statement that is sampled out or dropped, SQLOrbit matches nothing and clears nothing; the fixed log line about a failed recording is written after the clearing.) The
engine and source names of a successful statement were kept as given, so a name cut out of a longer text could keep that text in memory, with `capture: "restricted"` too; they
are copied now, as those of a failed statement were already. Also corrected: a statement recorded by code that ran during another recording could be counted twice in the memory
estimate; parameters or an error number inherited from `Object.prototype`; three mistakes about paging clauses that could hide a possible N+1; and the part that is read of a very large
negative `BigInt`. A check added for `WeakRef` objects could prolong the life of their target and was removed. The rest are limits, described in
[LIMITATIONS.md](LIMITATIONS.md) ("Parameter values are read within fixed bounds"). The owner accepted two of them: code of native objects that the application
passes as named parameters or as an error can run when SQLOrbit reads them (P-1), and SQLOrbit empties the last-match properties of `RegExp` (P-2).

**The assessment of that code, on 2026-12-28, passed SQL confidentiality, in the scope above, and resource limits, and failed on two effects on the application.** Neither exposes SQL or
values. SQLOrbit changed the `lastIndex` of a regular expression that the application had configured in `ignoreQueries` or `nPlusOne.ignore`. And if such a
pattern threw a `Proxy`, writing the log line about it could run code of that `Proxy`. The kind of a thrown value is
named without running its code now.

**The assessment of the first correction, on the same day, again passed SQL confidentiality and failed on patterns.** Patterns with a matching method of their own, and some `Proxy`
objects, could still be changed, or run code of the application without a bound on its work. Neither exposes SQL or values. Such patterns are refused at startup now. SQLOrbit
copies an ordinary regular expression when it starts and matches with the copy only.

**The assessment of the final code, also on 2026-12-28, passed SQL confidentiality, in the scope above, resource limits and capture attribution.** It confirmed no
violation and left two small points: these documents did not say that a few unusual patterns stop the startup with another error than
`SQLOrbitConfigError` ([LIMITATIONS.md](LIMITATIONS.md) now does), and one test could cover more. The assessor read the code and the saved records of
earlier runs, and ran no tests. The other four properties passed in earlier assessments, and nothing that belongs to them has changed since.

All these assessments were made by an AI model in a separate context. They rest on tests and code reading, and are not a proof
or an independent audit. The test method was itself tested with deliberately broken builds, and it noticed all five. Those trials
tested other character sets, not utf8mb4. They do not by themselves show that it would notice every such error on utf8mb4.

## Safe defaults

| Concern | Default |
|---|---|
| Enablement | Enabled by default only when `NODE_ENV` is exactly `development` or `test`. Unset or any other value → disabled. |
| Production-like environments | Whenever `NODE_ENV` is not exactly `development` or `test` (`production`, `prod`, `staging`, unknown values, empty, **unset**), `enabled: true` is **not enough**: `allowInProduction: true` is also required. A refused `enabled: true` and an intentional opt-in both log one startup warning; the `NODE_ENV` value appears in it only if it is a short plain label. Both switches must be booleans. The decision is made once per SQLOrbit instance, and every integration (the nine database adapters, `@sqlorbit/http`, the NestJS module) installs nothing when it is off. |
| When disabled | No routes are registered (dashboard URLs return the app's normal 404), no middleware is installed, the TypeORM subscriber has no hooks, `record()` returns immediately. |
| Allowed hosts | The dashboard answers only when the `Host` header names an allowed host: by default `localhost`, `127.0.0.1` or `[::1]` (any port). `allowedHosts` replaces that list with exact names and optional ports (no wildcards). Checked before anything else; `X-Forwarded-Host` is never read. See "Host header and DNS rebinding" below. |
| Network access | **Local connections only**, in every integration: the separate server (`listen()`, which also binds `127.0.0.1`), the `@sqlorbit/http` middleware and the NestJS module. A dashboard request must arrive over a connection whose peer address is loopback (`127.0.0.0/8`, `::1`, `::ffff:127.x.x.x`) and carry no proxy forwarding header; anything else gets 403 `remote_access_disabled` before the Host check, guards, authentication or the login limiter (security assessment SA-02). No header can make a request local. `allowRemote: true` on the integration opts in to remote clients. See "Network exposure and remote access" below. |
| Authentication | Required whenever the dashboard is served, even in development. Startup **fails** if neither `auth.token` nor `auth.authorize` is configured. There is no default password. With `dashboard: false` in `@sqlorbit/http` or the NestJS module (and by default under `profile: "production"`), no dashboard handler, route, server, session or limiter exists, so there is nothing to authenticate to and no `auth` is required (M4, PRD-05). (Changed from "required whenever enabled" in M4, when the dashboard became optional.) |
| Dashboard under the production profile | **Not served** unless `dashboard: true` is set explicitly (M4). Then every check in "Access control" applies unchanged, and it shows the same restricted data as `snapshot()`: the profile's `capture: "restricted"` is applied when data is recorded, so the dashboard cannot show more. There is no public or unauthenticated mode. |
| Restricted capture | `capture: "restricted"` (the production profile's default): no SQL text, no deterministic fingerprint and no request path is retained; fingerprints are keyed per process; failed queries keep only their error category. See "Restricted capture (M4)" below. |
| Token strength | `auth.token` must be 24–1 024 characters. Placeholders, low-variety values, repeated units (`Password1Password1…`), keyboard or alphabet walks and common words (`password`, `secret`, `sqlorbit`…) are rejected at startup. These checks cannot measure randomness, and a hand-made passphrase can still pass: **generate the token** (32 random bytes). Generated tokens (hex, base64, base64url) are rejected about once in 10⁷ by chance, in which case startup fails and a new one must be generated. |
| Parameter values | Never collected. Only the parameter count and an in-memory keyed hash (see below). |
| SQL literals | Removed before storage by the tokenizer (strings, numbers, hex/bit literals, dollar-quoted strings, comments). |
| EXPLAIN / arbitrary SQL | The dashboard never executes SQL. There is no EXPLAIN button, no query console. |
| Telemetry | None. No network calls; no external assets; no CDN. |

## Access control

Every dashboard route (HTML, JS/CSS assets, JSON API, reset, logout), whether served through
NestJS, the `@sqlorbit/http` middleware or its separate server, goes through a single function,
`DashboardHandler.handle()` in `@sqlorbit/core`. The UI and the API therefore cannot
be protected differently, and no asset or endpoint is reachable around it. Tests enumerate every
route and assert that unauthenticated access is rejected.

Order of checks for each request:

0. **Network access** (unless `allowRemote: true`): the connection's peer address must be loopback
   and the request must carry no proxy forwarding header. Otherwise 403 `remote_access_disabled`.
   It runs where the Host check runs, before it (in NestJS, in SQLOrbit's dashboard middleware,
   before any guard). See "Network exposure and remote access" below. Once `sqlOrbit.close()` has
   run, every dashboard route answers 404 instead (G1 verification G1-07).
1. **Host** (always): exactly one `Host` header naming an allowed host. Otherwise 400
   `invalid_host` (missing, repeated, malformed, absolute-form target) or 403 `host_not_allowed`.
   An absolute-form target reaches this check only where the framework resolves the path (NestJS); the
   node:http integration does not route it at all and answers 404 `not_found`, which serves nothing either
   (fresh assessment of an unpublished development commit, F-3).
   In NestJS this runs in SQLOrbit's dashboard middleware, which the module binds to its own
   dashboard controller, so Nest applies it to exactly that controller's routes, with any global
   prefix and upper-case variants such as `/__SQLORBIT/api/snapshot` included, before any guard
   (security assessment SA-10, G1-06). See "Host header and DNS rebinding" below. Then browser
   requests from another origin are refused: reads of a page or data (SA-03), and state changes
   (login, logout, reset), before any token is compared or counted (G1-01; see "Cross-site
   protections").
2. **Application authorization** (`auth.authorize(req)`, optional): your own check, e.g. on
   `req.user` set by your session/passport middleware. Applied to *every* route, including the
   login page. Only an exact `true` allows; a thrown error denies (and is logged).
3. **Application guards** (`guards: [...]`, optional): Nest guards applied to the dashboard
   controller. Your global guards (`APP_GUARD`) also apply automatically. If they require a
   bearer token the browser cannot send, use `decorators: [Public()]` (your own marker) and
   `auth.authorize` instead.
4. **Token login** (`auth.token`, optional): a login form exchanges the token for a session
   cookie; API clients may send `Authorization: Bearer <token>`.

If both `authorize` and `token` are set, both must pass.

### Sessions

- Random 256-bit session ids; only their SHA-256 is kept server-side, in a bounded in-memory map
  (50 sessions, oldest dropped). Default lifetime 8 h. Logout destroys the session server-side.
- Options are validated at startup (security assessment SA-04): `auth.sessionTtlMs` must be an
  integer number of milliseconds from 1 000 to 604 800 000 (7 days), `auth.maxFailedLogins` an
  integer from 1 to 1 000, and `auth.cookieSecure` `"auto"`, `true` or `false`. Anything else,
  such as a string read from an environment variable, `NaN` or `Infinity`, throws
  `SQLOrbitConfigError` instead of silently disabling expiry or the limiter.
- Options are read as the object's own properties only (SA-05). A polluted `Object.prototype`
  (for example `{"__proto__": {...}}` through a vulnerable merge elsewhere in the application)
  cannot switch SQLOrbit on outside development, supply a token or loosen any setting. This applies
  to `createSQLOrbit` / `new SQLOrbit` (including `NODE_ENV` in an explicit `env` object),
  `createSQLOrbitHttp`, `listen()`, `SQLOrbitModule.forRoot` and the dashboard handler. Pass plain
  objects: values on a prototype, such as getters of a configuration class, are ignored.
- List options are read as their own, dense elements and copied (G1-I4): `allowedHosts`,
  `ignoreQueries`, `nPlusOne.ignore`, and the NestJS `guards`, `decorators` and `imports`. A
  sparse array such as `[, 'localhost']` is refused at startup, because reading the missing entry
  would fall through to `Array.prototype`, where a polluted prototype (or an array given its own
  prototype) could add a host nobody configured. Later changes to the caller's array do not apply.
  `ignoreQueries` and `nPlusOne.ignore` entries must be non-empty strings or ordinary RegExps; an empty
  string would match, and so silently drop, every statement, and a custom matcher would run its code
  while SQLOrbit records.
- Options that requests call are type-checked at startup (G1-I5): `clientAddress`, `secure`,
  `route`, `logger` (`warn` and `error` functions, optional `info`) and `assets` in
  `createSQLOrbitHttp`; `path`, `guards`, `decorators`, `imports` and `assets` in
  `SQLOrbitModule.forRoot`; the callbacks, `now`, `assets` and `apiRateLimit` of the core
  `DashboardHandler`. The checks of `createSQLOrbitHttp` and `forRoot`, like the `path` check, run
  also while SQLOrbit is disabled. A wrong type fails at startup instead of with a 500 per request, or by silently dropping
  SQLOrbit's warnings. Whether SQLOrbit is enabled is decided as before; a disabled instance still
  needs no `auth`.
- Cookie: `HttpOnly; SameSite=Strict; Path=<dashboard path>`; `Secure` when the request is HTTPS
  as the framework reports it (Express's `req.secure`, which honours your `trust proxy` setting, in
  both the NestJS and the `@sqlorbit/http` integration), or forced with `auth.cookieSecure: true`.
- Several `sqlorbit_session` cookies in one request are all checked, and any valid one counts
  (SA-08). Another port of the same host shares the browser's cookies, since ports do not separate
  cookies. What a page or service on that port can still do differs by technique:
  - **Shadowing no longer locks the user out.** A planted cookie with a longer `Path` is sent
    first, but the real session is still among the values checked, so it keeps working. At most 16
    values are checked per request; Chromium kept 8 planted cookies besides the real one (G1
    verification).
  - **Overwriting still signs the user out once.** A cookie with the same name and `Path` replaces
    the real one in the browser, and the next dashboard request gets 401. Logging in again sets a
    new cookie and works. Each overwrite is one sign-out; it recurs only while code on that port
    keeps setting the cookie in the browser (for example a page left open there), so close or stop
    it. This is not a lockout: the login form and the limiter are unaffected.
- Token comparison is constant-time (SHA-256 digests + `timingSafeEqual`).
- Failed logins: 10 per client address per 15 minutes, then locked for the rest of the window
  (429 with `Retry-After`). Wrong tokens on the login form and wrong `Authorization: Bearer`
  tokens on any route count against the same budget, and a locked address is refused before its
  token is compared. A successful login does not clear the counter. IPv6 clients are counted per
  /64; IPv4-mapped addresses as IPv4. Every loopback address (127.0.0.0/8, `::1`,
  `::ffff:127.x.x.x`) is one address: a local process can bind any of 16.7 M loopback source
  addresses, which would otherwise each have a budget (G1-02). A missing client address, or a
  `clientAddress` value longer than 64 characters, counts as one address, "unknown".
- The limiter is bounded and never drops an entry before its 15-minute window ends (SEC4-06), so
  failing from many other addresses cannot unlock an address or refresh its budget. It has three
  levels, each with the same budget (`maxFailedLogins`, 10 by default):
  1. Up to 1 000 addresses (IPv4 address, IPv6 /64) have an entry of their own.
  2. While those 1 000 entries are all in their window, an address without one counts against its
     **network**, the IPv4 /24 or IPv6 /48, up to 4 096 networks (security assessment SA-02). An
     attacker's addresses use up only their own networks' budgets; a client in any other network
     still logs in with the right token. Identifiers that are not IP addresses (a custom
     `clientAddress`) share one network.
  3. While both tables are full, every remaining address shares one budget, as all untracked
     addresses did before SA-02.
  In one window an attacker can make at most (1 000 + 4 096 + 1) × `maxFailedLogins` guesses
  (50 970 at the default), however many addresses they control. Memory is 5 097 small entries at
  most. The limiter's own work per attempt is bounded, however many entries are stored or have
  expired: no table is iterated. One limiter call removes at most two expired entries per table one
  by one (the oldest, and the one it looks up), or replaces a table whose windows have all ended.
  An attempt makes at most two calls and removes at most three expired entries per table one by
  one, because the entry looked up can be removed only once. This bounds SQLOrbit's operations,
  not execution time: the JavaScript engine can resize a map or collect garbage, a replaced table
  included, during an attempt, so no constant time is promised. In 0.1.0-alpha.1 one attempt
  could remove every expired entry at once (at most 5 096), although this document said that each
  attempt does constant work. (Measured, not guaranteed: 200 000 attempts from new addresses in
  well under a second.) Tokens are at least 24 random characters, so this bound is not what protects a
  generated token.
- **Availability trade-off of that policy (SA-02).** The owner accepted it for 0.1.0-alpha.0 on
  five conditions, and on 2026-11-01, after G1-01 and G1-02 were fixed, re-confirmed the acceptance
  of the remaining local and network-level login lockouts below for the development-first alpha.
  For 0.1.0-alpha.1 these conditions were checked by automated tests on the release candidate, including connections
  from a non-loopback address to applications listening on every interface, and by an AI-assisted assessment. They
  were not independently verified, and they are results for 0.1.0-alpha.1 only: for 0.1.0-alpha.2, whose limiter
  implementation changed, see "Not verified for 0.1.0-alpha.2" above. Tests from a second machine and behind a real nginx were not run; the documented
  limitation for a same-host proxy that adds no forwarding header stands. This accepts these limitations; it does not claim that
  they are prevented. In particular, processes on this machine, and clients of a same-host relay
  that adds no forwarding header, are not kept out. See
  REMEDIATION.md, section 4.
  - **Who can attack:** only clients that can reach the login form, which by default means
    processes on this machine. They are one client (G1-02): a local process has 10 guesses per
    window and can lock out new local logins for 15 minutes, as anything on the same address
    always could, but cannot fill the tables. A web page in the developer's browser cannot spend
    the budget: cross-origin state changes are refused before any token is checked (G1-01). A
    relay on this machine that adds no forwarding header makes every client it serves local, so
    all of them share that one identity and can lock out the developer's new logins (G1-10). With
    `allowRemote: true`, it is everyone who can reach the dashboard.
  - **Same address, NAT:** clients behind one NAT gateway (an office, a home router, CGNAT) share
    one address. Ten wrong tokens from any of them lock the others' new logins out for 15 minutes.
  - **Same network:** while the address table is full, clients that share an IPv4 /24 or IPv6 /48
    with an attacker share that network's lockout.
  - **NAT64 and other shared keys:** the limiter key is derived from the address SQLOrbit is given,
    so these clients share one key, and with it one budget, at all times, not only while the table
    is full:
    - IPv6-only clients that reach an IPv4 server through a NAT64 gateway arrive from the gateway's
      IPv4 address: one key, as behind any NAT;
    - addresses in the NAT64 well-known prefix `64:ff9b::/96`, as an IPv6 server sees translated
      IPv4 clients, lie in one /64 and are one key;
    - IPv6 link-local clients (`fe80::/64`) are one key, whatever their interface;
    - `::`, IPv4-compatible (`::1.2.3.4`) and hex-mapped (`::ffff:102:304`) spellings share one
      key. Sockets report mapped addresses in dotted form (`::ffff:1.2.3.4`, keyed as IPv4), so
      these arrive only through a `clientAddress` or `trust proxy` value.
  - **Distributed saturation:** locking every new client out needs failed logins from more than
    4 096 distinct /24 or /48 networks within 15 minutes, instead of 1 001 addresses (which one
    IPv6 /48 provides). Loopback addresses count as one network (G1-02). It also works with
    values forged through a `clientAddress` or `trust proxy` setting that believes
    `X-Forwarded-For`. The 50 970-guess bound applies per fixed 15-minute window; across a
    window boundary, up to twice that fits into a short time.
  - **What is not affected:** the limiter signs nobody out (cookie overwriting, under "Sessions"
    above, is a separate browser issue). Existing sessions keep working, and tracked
    addresses keep their own remaining budget.
  - **No oracle:** SQLOrbit does not check a token while its address or network is locked.
    Answering a correct guess would turn the limit into an oracle.
  - **If the dashboard must stay reachable during such an attack,** restrict who can reach it:
    SSH tunnel, VPN or an authenticated reverse proxy ("Network exposure and remote access" below).
- An existing session is never throttled: a lockout caused by someone else on the same address
  blocks new logins and bearer clients from that address, not users who are already signed in.
- Client address (NestJS): Express's `req.ip`, which follows your `trust proxy` setting. Set
  `trust proxy` to exactly your proxies' addresses so each client is limited separately.
  SQLOrbit uses the connection address instead, and logs a warning once, when the value Express
  reports could have been chosen by the client (SA-07, G1-05):
  - the setting accepts addresses that cannot be your proxies (it is tested with the
    documentation ranges 192.0.2.0/24, 198.51.100.0/24, 203.0.113.0/24 and 2001:db8::/32): `true`,
    a list covering a whole address family such as `0.0.0.0/1, 128.0.0.0/1`, or a function that
    returns `true`. A client could otherwise stop Express's walk with a value of the other family,
    or one that is not an address;
  - the reported value is not an IP address;
  - Express's walk ran out of entries, so the value is the left-most one, which the client wrote.

  Three misconfigurations cannot be detected: a hop count larger than the number of proxies
  actually in front of the app; a setting that trusts the client's own network (a client there
  can write an address of its choice for the walk to stop at); and a client that can connect from
  a trusted proxy's address (for example from the proxy host itself). The trusted-proxy boundary
  is the deployer's. Behind a reverse proxy without
  `trust proxy`, all clients share the proxy's address, and a wrong-token flood can lock new logins
  out of the dashboard (not out of your app) for up to 15 minutes.

### Dashboard without NestJS (`@sqlorbit/http`)

The same core `DashboardHandler` serves the dashboard, so authentication, sessions, the login
limiter, CSRF checks, CSP and the other headers are identical to the NestJS integration. Differences:

- **Mount path** is matched at the *start* of the URL only (`/__sqlorbit` or below). Paths that
  merely contain the segment elsewhere are ordinary application requests.
- **Client address** for the limiter defaults to the TCP peer address, never a forwarded header.
  Behind a reverse proxy, pass `clientAddress` (e.g. Express's `req.ip` with `trust proxy` set to
  your proxy's addresses); otherwise every client shares the proxy's budget (see "Sessions" above).
- **`Secure` cookie flag** (SA-06) defaults to the framework's own `req.secure` where it defines one
  (Express: computed from `trust proxy`, so only a trusted proxy's `X-Forwarded-Proto` counts),
  else to "TLS socket". A raw `X-Forwarded-Proto` header is never believed. A login that carries
  `X-Forwarded-Proto: https` without being treated as HTTPS logs one warning. Production
  configuration behind a TLS-terminating proxy:
  - Express: `app.set('trust proxy', '<proxy address>')` (never `true` unless only the proxy can
    reach the app). The cookie then gets `Secure` automatically.
  - Plain `node:http`, Fastify (`request.raw` has no `secure`), or any proxy the framework does not
    know about: `auth: { cookieSecure: true }`. Or pass `secure: (req) => …` built on your own
    proxy validation.
- **`authorize(req)`** receives the Node.js `IncomingMessage` (Express/Fastify add their own fields).
- **Separate server** (`listen()`): binds to `127.0.0.1` by default. Any other host requires
  `allowRemote: true` in the `createSQLOrbitHttp()` options, the same switch that lets the
  middleware serve remote clients; `listen()` has no network option of its own and refuses one.
  It then logs a warning and accepts logins from anyone who can reach it under a name in
  `allowedHosts` (default: loopback only, so remote clients need it configured). It serves only
  dashboard routes (everything else is a 404) and is closed by `sqlOrbit.close()`.
- **Disabled** (production default): nothing is served; dashboard URLs reach your application as
  any other URL, and no authentication configuration is required.
- **`dashboard: false`** (M4; the default under `profile: "production"`): requests are tracked, nothing is served
  and no dashboard state is created. URLs below `path` are ordinary application requests (and are recorded like any
  other). `listen()` starts no server. The NestJS module behaves the same way and registers no controller.

### Host header and DNS rebinding

DNS rebinding lets any web page a developer visits send requests, through the developer's
browser, to a server that only their machine or network can reach. The page's own host name now
resolves to that server's address, and the page can read the answers. The request really comes
from the developer's machine, so network-origin restrictions do not stop it.

| Access path | Without a Host check | With the Host check |
|---|---|---|
| Token login (session cookie) | Not exposed: the cookie belongs to the real origin and is not sent to the rebound name; the page does not know the token. | Same, plus the page cannot spend the login limiter's budget and lock out the developer's address. |
| Bearer token | Not exposed: the page does not know the token. | Same, plus no lockout. |
| `authorize` based on identity (`req.user`, roles, the app's own session) | Not exposed: the app's cookies are not sent to the rebound name. | Same. |
| `authorize` or guards based on the client address (`req.socket.remoteAddress === '127.0.0.1'`, `req.ip` in an office range) | **Exposed:** the request really comes from that address. | Refused (403) before `authorize` runs. |
| Loopback binding as the only protection (`listen()` with an `authorize` that always allows) | **Exposed.** | Refused. |
| Non-browser client sending its own `Host` | Host is no barrier. | Host is no barrier: authentication decides. |

Policy:

- **Default: loopback only** (`localhost`, `127.0.0.1`, `[::1]`, any port). These names cannot
  be rebound: a page cannot be served from them by an attacker.
- **Anything else must be listed** in `allowedHosts`, including the public name of the
  application the dashboard is mounted in. Entries are exact host names, IPv4 or bracketed IPv6
  addresses, each with an optional port. A port, when given, must match exactly.
- **Exact comparison of parsed values.** Matching is case-insensitive, with no wildcards,
  suffixes or subdomains. A list with an invalid entry, or with a missing entry (a sparse array,
  G1-I4), fails at startup. The list is copied, so later changes to the array do not apply.
- **Malformed values are refused.** This covers userinfo, lists, trailing dots, zone ids,
  non-ASCII names, short or numeric IPv4 forms (`127.1`, `2130706433`) and ports with leading
  zeros or out of range. A repeated `Host` header (read from `rawHeaders`) and an absolute-form
  request target are refused too (the node:http integration answers 404 to an absolute-form target before this
  check runs; see the ordered list above).
- **`X-Forwarded-Host` is never read,** whatever `trust proxy` is set to, so it cannot be used to
  claim an allowed name.
- **Each dashboard handler keeps its own frozen copy** of its list. Changing the array later, or
  configuring another SQLOrbit instance, does not affect it.
- **Refusals keep the dashboard's security headers.** The first 403 per integration is logged
  with the parsed host name (malformed values are never logged).

Behind a reverse proxy the check sees the `Host` the proxy sends. Use one of these setups:

- The proxy forwards the browser's `Host` (nginx: `proxy_set_header Host $host;`) and the public
  name is listed.
- The proxy itself answers only for the dashboard's name (an explicit `server_name` and a default
  server that refuses others), and the name it sends upstream is listed.

A proxy that forwards any `Host` while rewriting it to a fixed upstream name defeats the check;
SQLOrbit cannot detect that. Even so, base `authorize` on identity, not on the client address.

### Network exposure and remote access

**By default the dashboard serves local connections only, however it is served** (security
assessment SA-02, owner decision option A):
- the separate server (`listen()`);
- the `@sqlorbit/http` middleware in Express, Fastify or plain `node:http`;
- the NestJS module.

**What counts as local.** The connection's own peer address (`req.socket.remoteAddress`) is a
loopback address:
- IPv4 `127.0.0.0/8`;
- IPv6 `::1`;
- IPv4-mapped loopback such as `::ffff:127.0.0.1`, which a dual-stack listener reports for IPv4
  clients.

**What is refused**, with 403 `remote_access_disabled`:
- a non-loopback peer, whatever `Host`, `Origin`, `X-Forwarded-For`, `Forwarded` or `X-Real-IP`
  it sends. These headers are written by the client, so none of them can make a request local;
- a request carrying any proxy forwarding header (`Forwarded`, `X-Forwarded-For`,
  `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP`, `Via`), even from a loopback peer. A proxy
  or tunnel on this host relayed it, and it may be relaying anyone. Headers can therefore only make
  a request remote, never local;
- a connection without an IP peer address (a Unix socket or named pipe).

**Where it is checked.** Before the Host check, application guards, `authorize`, sessions and the
login limiter, so a refused client spends no one's login budget. The first refusal per
integration is logged once, with the reason and without the address.

**This is not the same as binding your application to loopback.** A mounted dashboard still
inherits the application's listener:
- `app.listen(port)` in Express and NestJS, and `server.listen(port)` in Node, bind every
  interface, and your application keeps answering there;
- SQLOrbit refuses only its own dashboard requests, at the request layer;
- network clients can still open TCP connections to the port and reach your application's routes.

Binding the application to loopback (`app.listen(port, '127.0.0.1')`) or a firewall rule
additionally keeps them from reaching the port at all.

Measured before and after the change, with Express and NestJS apps bound to every interface and a
client on the machine's network address
(exposure-probe-before-fix.out.txt,
exposure-probe.out.txt):
- before, that client reached the login form by sending `Host: localhost`;
- now it gets 403 with any `Host` and any forwarding header, and local logins still work.

**Remote access needs `allowRemote: true`.** It is one switch per integration:
- `createSQLOrbitHttp(sqlOrbit, { allowRemote: true, … })`, which covers the middleware and every
  `listen()` server;
- `SQLOrbitModule.forRoot({ allowRemote: true, … })`.

`listen()` has no option of its own. With `allowRemote: true`, everything else still applies:
- the Host check (list the names clients use in `allowedHosts`);
- authentication, session expiry, CSRF and origin checks;
- the login and API limiters;
- the `Secure` cookie rules.

Forwarding headers are still never trusted. `X-Forwarded-For` affects the limiter only through
your `clientAddress` or Express `trust proxy` setting (SA-07), and `X-Forwarded-Proto` affects the
cookie only through Express's `req.secure` (SA-06).

**Deployments that need `allowRemote: true`:**
- **Docker and other containers.** A port published as `-p 127.0.0.1:3000:3000` is reachable
  only from the host. Inside the container, though, the host's connection arrives from Docker's
  network, not from loopback, so the dashboard refuses it.
  - Measured with `node:24-bookworm`: 403 by default, 200 with `allowRemote: true`
    (container-probe.out.txt).
  - With `allowRemote: true`, publish the port on the host's loopback only (`127.0.0.1:` prefix,
    never a bare `-p 3000:3000`), and keep the container off shared networks you do not control.
- **Reverse proxies, tunnels and port forwarding** (nginx, Caddy, Traefik, a cloud load
  balancer, ngrok, cloudflared, VS Code or Codespaces port forwarding). They add
  `X-Forwarded-For` or `Forwarded`, or connect from another address. Then restrict who reaches the
  proxy (option 3 below).
- **A development proxy in front of the dashboard** that adds forwarding headers, such as
  Next.js rewrites or `http-proxy-middleware` with `xfwd: true`. Open the dashboard on the
  backend's own port instead, or opt in.
- **An application listening on a Unix socket or named pipe.**

**What the check cannot see, and the deployment policy for it (G1-10):**

The connection's peer address says where the *connection* comes from, never who the person behind
a proxy is. SQLOrbit refuses connections from other machines and requests that a proxy marks as
relayed: `Forwarded`, `Via`, any `X-Forwarded-*` header SQLOrbit lists, `X-Real-IP`, and the
client-address headers of common CDNs and load balancers (`True-Client-IP`, `CF-Connecting-IP`,
`Fastly-Client-IP`, `X-Client-IP`, `X-Cluster-Client-IP`, `X-Envoy-External-Address`). A
program on this machine that relays requests *without* marking them extends "local" to everyone
who can reach that program, and SQLOrbit cannot detect it. No reliable detection exists: such a
request is byte-for-byte a local request, and SQLOrbit does not guess. The policy:
- **Every proxy, tunnel or port forwarder in front of an application with SQLOrbit enabled** must
  either listen on loopback only, or add `X-Forwarded-For` (or `Forwarded`). Marked requests are
  refused until you set `allowRemote: true`, and then the restrictions below apply.
- **Known unmarked relays:**
  - nginx `proxy_pass` without `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`;
  - `http-proxy` and `http-proxy-middleware` with their default `xfwd: false`, as used by
    webpack-dev-server and Vite's `server.proxy`;
  - `socat`, `ssh -R` and other TCP forwarders.

  A dev-server proxy with `changeOrigin: true` also rewrites `Host` to the target, so the
  DNS-rebinding Host check passes too. Keep such dev servers on `localhost` (Vite's default; do
  not use `--host`), or set `xfwd: true`.
- **Tunnels** (ngrok, cloudflared) add forwarding headers, so they are refused by default.
- **Authentication still applies** to every relayed request: the token or `authorize` decides.
- **Other processes and users on the same machine.** On a shared host they connect from loopback.
  So does a server-side request forgery bug in your application, which makes it fetch its own
  dashboard. Authentication still applies to them.

**Everyone who can reach the login form can spend the login limiter's budget** (SA-02). By
default, that is processes on this machine. With `allowRemote: true`, it is everyone who can reach
the dashboard:
- a client in your network, or behind the same NAT, can lock out new logins from that network
  for 15 minutes;
- clients in more than 4 096 networks can lock out all new logins.

Sessions that are already signed in keep working. The restrictions below limit that group to
people you have already authenticated.

**If the dashboard must be reachable from another machine,** prefer option 1, which needs no
`allowRemote`. With option 2 or 3, set `allowRemote: true` and never bind the dashboard, or an
application that mounts it, to a public interface.

1. **SSH tunnel** (nothing exposed; the simplest):
   - On the server: `const dashboard = await so.listen({ port: 41231 })` (loopback).
   - On your machine: `ssh -N -L 41231:127.0.0.1:41231 user@server`.
   - Then open `http://127.0.0.1:41231/__sqlorbit/`.

   The tunnel's connection to the dashboard comes from loopback and the browser sends a loopback
   `Host`, so neither `allowRemote` nor `allowedHosts` needs a change, and the limiter sees only
   people with SSH access. This also works for a mounted dashboard: tunnel to the application's
   port.
2. **VPN** (WireGuard, Tailscale, a company VPN):
   - Opt in, and list the name or address clients use:
     `createSQLOrbitHttp(sqlOrbit, { allowRemote: true, allowedHosts: ['<VPN address or VPN DNS name>'], … })`.
   - Bind only to the VPN interface: `so.listen({ host: '<VPN address>', port })`.

   Nothing outside the VPN can reach the port. Never use `0.0.0.0` or `::` here.
3. **Authenticated reverse proxy** (SSO through `oauth2-proxy` or nginx `auth_request`, client
   certificates, or the proxy's own login). The dashboard stays on loopback behind it, with
   `allowRemote: true`, because the proxy's requests carry forwarding headers.
   - The proxy authenticates every request before forwarding it. Its login comes **in addition
     to** the SQLOrbit token, not instead of it.
   - The proxy terminates TLS and forwards `Host` (nginx: `proxy_set_header Host $host;`); list
     that name in `allowedHosts`.
   - Set `auth: { cookieSecure: true }`. With Express mounting and `trust proxy` set to the
     proxy's address, `req.secure` sets the flag instead.
   - Unauthenticated clients never reach SQLOrbit, so they cannot spend the limiter's budget.
     Authenticated users share the proxy's address, and so its budget, unless `clientAddress`
     returns the address the proxy reports. Read that address only from the proxy (SA-07).

Firewall rules or `authorize` checks based on the client address can supplement these. On their
own they are weaker: the Host check is what stops DNS rebinding from turning a developer's browser
into an allowed client.

### Cross-site protections

- State-changing routes (`POST login`, `logout`, `api/reset`) reject requests that are not
  same-origin (`Sec-Fetch-Site`, else `Origin`) with 403 `csrf_check_failed`. That check runs
  before `authorize`, any token comparison and the login limiter (G1 verification G1-01), whatever
  CORS headers the application sends. An application whose CORS answers every preflight, as the
  `cors()` and `enableCors()` defaults do, would otherwise let a page on another site, or another
  localhost port, spend the user's login budget with `Authorization: Bearer` attempts. `logout`
  and `api/reset` also require the custom header `x-sqlorbit-csrf: 1`.
- Reads are isolated by Fetch Metadata (security assessment SA-03): a browser request from another
  origin (`Sec-Fetch-Site` other than `same-origin` or `none`) to a page, asset or API route gets
  403 `cross_origin_refused`, before `authorize` runs. A top-level navigation to the dashboard or
  login page from a link elsewhere is still allowed; framing is not. Without Fetch Metadata (older
  browsers), a request whose `Origin` names another host or port is refused. This matters because
  ports do not separate sites: a page on `http://localhost:4000` is same-site with a dashboard on
  `http://localhost:3000`, so the `SameSite=Strict` cookie is sent with its requests.
- No CORS headers are ever sent, and `Access-Control-*` headers that application middleware set
  before SQLOrbit (for example `cors({ origin: true, credentials: true })`) are removed from every
  dashboard response, so the application's CORS policy never grants another origin access to the
  dashboard. Responses carry `Vary: Origin, Sec-Fetch-Site, Sec-Fetch-Mode, Sec-Fetch-Dest`,
  `Cross-Origin-Resource-Policy: same-origin`,
  `Cross-Origin-Opener-Policy: same-origin`, `X-Frame-Options: DENY`,
  `Content-Security-Policy` with `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `Cache-Control: no-store`.
- Dashboard CSP: `default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; …`.
  No inline scripts. The login page uses a hash-pinned inline stylesheet and no script.
- The UI renders all data with `textContent` / DOM APIs; `innerHTML` is never used with data. A
  test runs SQL containing `<img src=x onerror=…>` in an identifier and checks it renders as text.
- Asset names are validated against `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` and served only from an
  in-memory map loaded from the package's `dist/` at startup (no filesystem paths from requests).

## Database driver instrumentation

| Adapter | What it changes in your process | Risk and mitigation |
|---|---|---|
| `@sqlorbit/mysql2` | Subscribes to mysql2's `diagnostics_channel` channels; binds SQLOrbit's own `AsyncLocalStorage` to the pool-checkout channel and to the start of query and execute callbacks (mysql2 runs those in the context of whichever request opened the connection). Nothing is patched. | Channels are process-wide: every mysql2 connection is recorded (use `filter`). With *any* subscriber attached, mysql2 itself adds an internal `error` listener to event-style queries (`conn.query(sql)` without callback); an unhandled query error then no longer throws from the emitter. This is mysql2's behaviour with tracing enabled (the same happens with APM tools). |
| `@sqlorbit/pg` | Defines an own `query` property on each instrumented client instance and an own `connect` on the instrumented pool. Prototypes and the `pg` module are untouched. | The wrapper sees the SQL text and parameter values in memory (as the driver does) and passes them to the normalizer and the keyed hash; neither is stored raw. Restored on dispose; if another library wrapped the method later, SQLOrbit's wrapper stays in place and passes everything through. Pool-checkout and query callbacks run in the caller's async context (intended; pg runs them in the context of whichever request opened the connection; see ARCHITECTURE.md). |
| `@sqlorbit/knex` | Adds three listeners (`query`, `query-response`, `query-error`) to the Knex instance; removes them on dispose. Nothing is patched. | The listeners receive the SQL text and `bindings` in memory (as Knex's own listeners do) and pass them to the normalizer and the keyed hash; neither is stored raw. Knex appends the SQL **with bindings filled in** to the message of every driver error (`err.message`); SQLOrbit never stores error messages (only the classified code, errno and SQLSTATE), so these values do not reach the dashboard. In-flight entries hold timing and the request context, never bindings; since M2 they hold the hand-off offer, with its SQL text, only until the offer has expired (before M2, for as long as the statement waited for completion, PRD-09). They are bounded per instance (1 000) and, together with every other adapter's, by `maxPendingQueries`. |
| `@sqlorbit/sequelize` | Adds one `beforeQuery` hook to the Sequelize instance and, per query, an own `run` property on the `Query` object that hook receives; removed on dispose. No prototype, module or `Sequelize` class is changed; logging settings are not read or changed. | The wrapper sees the SQL text (Sequelize writes most values into it as escaped literals) and bind parameters in memory and passes them to the normalizer and the keyed hash; neither is stored raw. Sequelize's errors carry the SQL, the bind parameters and the driver's message (`sql`, `parameters`, `original`); SQLOrbit takes only the classified code, errno and SQLSTATE from the driver error. |
| `@sqlorbit/mikro-orm` | Nothing until you pass its `loggerFactory` to `MikroORM.init()`; then the logger MikroORM gets is your own logger inside a `Proxy` that intercepts `logQuery` only. MikroORM, its prototypes and your logger are not changed; your logger's output and settings (`debug`, `logger`, highlighting) are untouched. | The wrapper reads `query`, `params`, `took` and `level` from each `logQuery` call in memory and passes SQL and parameters to the normalizer and the keyed hash; neither is stored raw. MikroORM 6 writes the parameter values into the logged SQL as literals; they are removed like any literal, and with the mysql/mariadb engines a value with a quote or backslash cuts the stored statement (fail closed). Failures arrive without an error object, so no driver text can be stored. Whatever your own logger prints (for example with `debug: ['query-params']`) is your logger's behaviour, unchanged by SQLOrbit. |
| `@sqlorbit/prisma` | Nothing until you pass `so.adapter(…)` to `new PrismaClient()` and `$extends(so.extension)`; then Prisma gets your driver adapter inside a `Proxy` that intercepts the statement methods, and the extension only records which requests started operations when. Prisma, the adapter, its pool and your client options (`log`, `$on`) are not changed. | The wrapper sees each statement's SQL (placeholders) and its argument array in memory, as the driver does, and passes them to the normalizer and the keyed hash; neither is stored raw. A failed statement is classified from the database code in `DriverAdapterError.cause.originalCode` only; the error's `originalMessage`, which can contain values, is never read into the record. The scoped hand-off holds the SQL text and the decided request for one statement, in its async context only. Prisma's CLI (a peer dependency of `@prisma/client`, installed also in production) checks for updates and sends usage data unless `CHECKPOINT_DISABLE=1`; SQLOrbit's own scripts set it, SQLOrbit itself never runs the CLI. |
| `@sqlorbit/drizzle` | Nothing until you call `instrumentDrizzle(db, lens)`; then the pg or mysql2 adapter above is attached to the driver behind `db.$client` (with their effects), or, for better-sqlite3, `prepare` on that one `Database` instance is replaced and its statements are handed out inside a `Proxy`. Drizzle and its options (logger, cache, casing) are not changed. | The same as `@sqlorbit/pg` / `@sqlorbit/mysql2`. better-sqlite3: the wrapper sees each statement's SQL (`stmt.source`, placeholders) and its argument array in memory, as better-sqlite3 does, and passes them to the normalizer and the keyed hash; neither is stored raw. Failures are classified from the SQLite result code only; the message, which can contain values, is not stored. SQLite SQL is normalized with a double-quoted token kept only where SQLite accepts a name and never a string value (LIMITATIONS.md, "SQLite double-quoted tokens"). |
| `@sqlorbit/kysely` | Nothing until you pass a dialect through `instrumentKysely(lens).dialect(…)`; then Kysely gets that dialect inside a `Proxy`, and the drivers and connections it creates are proxied to time `executeQuery` / `streamQuery`. Kysely, its plugins and `log` option, the dialect, the driver and the pool are not changed. | The wrapper sees each compiled statement's SQL (placeholders) and parameter array in memory, as the driver does, and passes them to the normalizer and the keyed hash; neither is stored raw. Failures are classified from the driver's code only; the message is not stored. The hand-off offers hold the SQL text and the request for one statement, in its async context or until the next microtask. |
| `@sqlorbit/typeorm` | Adds a subscriber to the DataSource. | Unchanged. |

All adapters capture the same data as before: normalized SQL, timing, a keyed hash of parameters
for SELECTs, and classified error metadata. For mysql2's `query()`, the channel carries SQL with the
values already interpolated by the client; the tokenizer removes every literal, and a value
containing a quote or backslash makes the rest of the statement ambiguous, so it is cut at that point
(fail closed). When Knex and the mysql2 adapter are attached to the same SQLOrbit, the mysql2
adapter records Knex's queries with Knex's SQL text (placeholders, no values) instead.

The hand-off between adapters (`sqlOrbit.handoff`) holds an offered SQL string until the next
microtask, keyed weakly by the parameter array object or, for a query without parameters, by its
SQL text, or (Prisma) by the async context of one statement. It never holds or copies parameter values. (A Sequelize query without bind parameters can
have values written into its SQL text; that offer is withdrawn as soon as Sequelize's synchronous driver
call returns, so the text is held only for that call.) An offer is only ever taken by a driver adapter
on the same SQLOrbit; taking one changes which adapter records the statement (and, for mysql2,
stores the builder's placeholder SQL instead of mysql2's interpolated text); it never adds values.

## What is stored, and redaction

- **SQL**: normalized by a single-pass tokenizer. All literals become `?`; comments are dropped;
  an unterminated literal or comment swallows the rest of the statement. Long statements are only
  tokenized up to `maxInputLength` and stored up to `maxQueryLength`. A fuzz test embeds random
  secrets in many positions and asserts none survive.
  - **Statement recognition is separate from literal redaction (SRC-01).** The policy recognizes DML by its statement head after any applicable wrapper and executable-comment checks. Literal redaction still applies. For forms covered by the clause grammar, an unlisted clause or option withholds the statement and the remaining input.
    On MySQL and MariaDB, an executable comment before the statement head, one holding `;`, or one holding more than approved modifier words with visible tokens after it also withholds the statement. A withheld statement shows a fixed label, such as `CREATE ROLE /* statement withheld: not a recognized form */`,
    built from constants and never from the input, and that label also stands for the rest of the input. **An engine with no verified policy keeps nothing:** every statement is one constant, `/* statement withheld: unsupported engine */`, and the input is not read at all. Supported: `mysql`, `mariadb`, `postgres`, `postgresql` and the SQLite labels. SQL Server, Oracle, Redshift, CockroachDB, Aurora, TiDB and any other label are unsupported.
    A withheld statement adds only its label to the fingerprint, so a fingerprint cannot confirm a guessed value in it. Recognized statements before it in the same input stay in front of the label, with their literals redacted, and are part of the fingerprint: `SELECT 'x' FROM t; CREATE ROLE a` is stored as `SELECT ? FROM t; CREATE ROLE /* statement withheld: not a recognized form */`. The raw SQL is never the fallback, and no digest of a withheld statement is kept, keyed or not. A recognized `SELECT` whose whole structure is known keeps a process-keyed HMAC of its literals and parameters for query analysis. The in-process event API can expose this digest. Dashboard HTTP responses omit it.
    The design history and threat model are in internal records that are not published. Some of those records describe earlier rules: a review found the first version of this design bypassable (see "Known residual risks"), and later corrections changed parts of it. The published tests that pin the resulting rules include `fail-closed-policy`, `clause-level-policy`, `unsupported-engine` and `src-01-r1-d1` in `packages/core/test`.
  - Where a string ends can depend on server settings SQLOrbit cannot see (`NO_BACKSLASH_ESCAPES`
    in MySQL/MariaDB, `standard_conforming_strings` in PostgreSQL), e.g. `'C:\'`. When the two
    readings disagree, everything after that literal is replaced by
    `/* rest redacted: ambiguous quoting */` and the statement is marked truncated.
  - In MySQL/MariaDB, SQLOrbit reads `--` followed by whitespace or an ASCII control character other
    than DEL as the start of a comment, as the servers do. Directly before DEL, the servers start a
    comment in most client character sets and none in eight. So nothing after such a `--` is read: the
    rest is replaced by the same marker. See the bullet "MariaDB and MySQL: the connection's character
    set is not used" below.
  - For engines other than MySQL/MariaDB/PostgreSQL/SQLite, `"…"` is treated as a string and `#` as a
    comment.
  - Where the server may end a comment elsewhere than SQLOrbit, or not read a comment at all, the
    dropped text could open a literal that continues after it. Then everything after the comment
    is replaced by the same marker if the comment contains a quote or `$` (unknown engines: `#`,
    `--` not followed by whitespace, and any block comment containing `/*`, which PostgreSQL and SQL
    Server nest; MySQL/MariaDB: executable comments `/*! … */` and optimizer hints `/*+ … */`, which
    are lexed as SQL). In SQLite `#name` is a parameter, not a comment. On MySQL/MariaDB,
    nothing after a `--` directly followed by DEL is kept, whatever it contains.
  - Outside MySQL/MariaDB, a number followed by letters or `_` (`1_000_000`, `0o17`, `123and`) is
    one literal; MySQL/MariaDB identifiers may start with a digit (`1st_table`) and are kept. A
    MySQL/MariaDB number with a fraction or exponent ends at the first letter, as on the server:
    `31337.5AND` is `? AND` (security assessment SA-01).
  - Engine-specific lexing confirmed on the real servers (SA-01): PostgreSQL ends `--` comments at
    `\r` as well as `\n`, reads `@` as an operator (`@31337` is `@ ?`) and `` ` `` as an operator
    character, and allows `$` inside identifiers (`a$b$`, which is why a dollar quote must follow
    whitespace); MySQL/MariaDB start a `--` comment before DEL too, except in the eight
    client character sets listed below, and lex MariaDB's `/*M! … */` like `/*! … */`. An executable comment or optimizer hint holding a quote, `#`, `--` or `/*`
    redacts the rest, since those can hide its `*/`. SQLite reads `[…]` as an identifier and
    `$name`, `@name`, `:name` and `?NNN` as parameters, and has no dollar quoting. U+00A0 is an
    identifier character on PostgreSQL, SQLite, and MariaDB and MySQL on UTF-8, not whitespace. On another MariaDB or MySQL client character set it can be whitespace, and a statement's reading depends on the connection: see below.
  - **MariaDB and MySQL: the connection's character set is not used, and two differences in how servers read ASCII are known (SRC-01, R-1 and K-1).** This code reads characters and the server reads bytes, in a client character set a driver's events do not show and that can change during a connection's life without any statement showing it. ASCII does not mean exactly the same in every client character set the servers allow; two differences are known. The development side looked for others on four server versions and found none (below). That is a test result, not a proof, and it covers no other version. What this bullet says about client character sets other than utf8mb4 describes the code and what tests showed. An assessment has not established it ("SQL confidentiality: protections and assurance" above). **swe7,** a 7-bit Swedish character set: on a swe7 connection the servers read `[ ] ^ { } ~`, and on MySQL also a `\` outside a string, as letters, so `not~null` is one word, and at the root of a SET value one word is a text value. In the name of a user variable (`@a|b`) they read `|`, `\`, `` ` `` and `@` as letters too. **A `` ` `` or a second `@` in such a name:** on a swe7 connection `` @a`b `` is one variable, so in `` SELECT @a`b, 42 AS c, @d` `` the 42 is a value. 0.1.0-alpha.1 read a quoted name between the two `` ` `` and **showed the number** on the dashboard and in the API. This was found on 2026-12-24 and confirmed on the four server versions named below. It needs a swe7 connection, a variable whose name contains a `` ` `` and is written without quotes, and another `` ` `` later in the statement; string literals and comments in the same place were withheld in the cases tested. Since 0.1.0-alpha.2, on any MariaDB or MySQL connection, nothing is kept from an `@` on when the longest name a server could read after it contains a `` ` `` or a second `@`: the rest is `/* rest redacted: ambiguous quoting */`. A quoted variable (`` @`a` ``), a system variable (`@@a`) and an account (`'u'@'h'`) are read as before. Apart from this, string literals, numbers and comments are removed on swe7 connections as on others. Since 0.1.0-alpha.1, a SET statement that contains any of these characters is recorded as `SET ?`: nothing after `SET` is kept, neither its words nor its punctuation. The same applies to a SET statement in which SQLOrbit stops reading (at a non-ASCII character, a `[` or a control character, or at the length limit), because the last word read may continue on the server. Development builds before 0.1.0-alpha.1 could show parts of such values. **DEL (0x7F) directly after `--`:** in cp1251, cp1257, cp852, cp866, keybcs2, latin2, macce and macroman the servers start no comment there; in the other sets they do. SQLOrbit cannot see which set a connection uses, so since 0.1.0-alpha.2 it reads nothing after `--` and DEL on any MariaDB or MySQL connection: the rest is `/* rest redacted: ambiguous quoting */`. **You lose** the rest of such statements, which are rare. 0.1.0-alpha.1 read a comment there on every connection, removed the rest of the line and read on. In the eight sets, text that is inside a string literal for the server could then be read as names. It stayed out of the outputs only because the servers tested refused such statements, and SQLOrbit no longer relies on that. The SECURITY.md of 0.1.0-alpha.1 also named swe7 as the only exception. **How the SET rule was checked, before 0.1.0-alpha.1:** the development side wrote the fix and checked it with regression tests and a comparison of the old and new output on over 500,000 synthetic statements, in which no output kept more than before. The fix was not confirmed by a separate-context assessment, and no independent review took place. What SQLOrbit displays for swe7 statements other than SET statements, and how it groups them, can differ from the server's reading; a name such as `a~b` is shown as `a ~ b`. *(The servers' reading of swe7 was first taken from their published source code. On 2026-12-23 the development side tested it, and the reading of ASCII in general, on MariaDB 10.11.19 and 11.4.13 and MySQL 8.0.46 and 8.4.13, through mysql2 3.24.6. In every client character set these servers accept (36 on MariaDB, 37 on MySQL), it put every ASCII byte, one at a time, in 23 kinds of place, in the default SQL mode, `ANSI_QUOTES`, `NO_BACKSLASH_ESCAPES` and `ANSI`, and on MariaDB also `ORACLE` and `MSSQL`, and compared the values, names and errors the servers returned with those for utf8mb4. It found the two differences above and no other; it missed that `` ` `` and `@` are letters in the name of a user variable on swe7, which a corrected check found on 2026-12-24. Regression tests check the role of each character SQLOrbit relies on from the values the servers return, DEL after `--` in ten character sets and six kinds of statement, and swe7 in statements other than SET. Those tests kept mysql2 from following the change of character set. **Once mysql2 follows a change to armscii8,** it sends `(`, `)`, `,`, `-` and `.` as other bytes, so `-- ` starts no comment for the server, and SQLOrbit's reading of such a statement can differ from the server's. The four servers refuse every such statement tested that has one of these characters outside a literal, a comment or a quoted name, and SQLOrbit keeps no text of a statement that failed. That, and not its own reading, is why no value was found in an output there. The regression tests ran again on the four servers on 2026-12-23 through mysql2 3.27.0, also with the driver following the change in every accepted set. This covers no other server version, driver or SQL mode. It is not a proof that no other difference exists, and it was not independently reviewed.)* So on these engines the normalization, which makes the SQL text that is kept, shown and grouped by, reads nothing after a statement's first non-ASCII character, on any connection; the rest is the fixed text `/* rest redacted: encoding not verified */`, and the row is marked withheld. The limit is on the normalization only: while recording is active, the TypeORM integration reads the whole text to pair a completion with its start, and keeps a hash and lengths of it in memory, not the text. There is no way to declare or verify UTF-8: the option and functions that did (`mysqlClientEncoding`, `declareMysqlClientEncoding`, `verifyMysql2ClientEncoding`) were removed before 0.1.0-alpha.1 and throw `SQLOrbitConfigError`, because a declaration could become wrong unseen (K-1). The claim R-1 replaced, that U+00A0 is an identifier character "on all three", was false on non-UTF-8 connections: in development builds before 0.1.0-alpha.1, comment text and string literals reached every output.
  - **MariaDB and MySQL: no reading depends on `sql_mode` (SRC-01, X-1).** A server-wide default or `init_connect` shows in no statement, so no mode is assumed. MariaDB's `MSSQL` mode reads `[…]` as a quoted identifier; in every other mode, and on MySQL in every mode, a `[` outside a literal is a syntax error. The two readings agree up to the first one, and nothing after it is read. A `[` in an executable comment or hint withholds it, since it can hide the comment's end. The other flags those lexers read do not add a delimiter (read in `sql_lex.cc` of MariaDB 10.11 and 11.4 and MySQL 8.0 and 8.4; each flag run live). Those lexers also read other session settings: the client character set, above, and, on MySQL 8.0, `option_bits`. What `option_bits` changes was not traced, and this list is not claimed to be complete. A live test fails if MariaDB lists a flag it was not read for.
  - **PostgreSQL: a name is one lexeme, not one token (SRC-01, X-2).** `U&"…"` with an optional `UESCAPE '…'` is one identifier to the server and three to five tokens to this code. SQL/XML names, which the server writes into its result, are found with the same `nameEnd` as `ALTER ROLE` names, and leave one `?`. It is the only name of more than one token in `scan.l`.
  - **PostgreSQL: no reading depends on the client encoding where backslashes escape (SRC-01, X-3).** `pg` sends UTF-8, but a server with a client-only `client_encoding` (SJIS, BIG5, GBK and the like) reads the bytes in that encoding, and the bytes of a non-ASCII character can then take the byte after them. A backslash after a non-ASCII character in a literal is therefore not known to escape anything, and nothing after that literal is read (`/* rest redacted: ambiguous quoting */`). The server's default `backslash_quote = safe_encoding` refuses the case the review found; this rule does not rely on it.
  - **K-1: removed; accepted for 0.1.0-alpha.1, not independently verified.** The UTF-8 declaration that K-1 showed could be invalidated unseen no longer exists, so no route can invalidate it. The source shows this: `mysqlClientEncoding` and `declareMysqlClientEncoding` throw `SQLOrbitConfigError`, `verifyMysql2ClientEncoding` rejects with it, and on MariaDB and MySQL the normalization reads nothing after a statement's first non-ASCII character. Whether that closes K-1 is for an outside reviewer. For 0.1.0-alpha.1 the owner accepted K-1 as a Medium finding. The removal is covered by regression tests, on real MariaDB and MySQL servers among others. Regression tests of the four routes the original review confirmed were added on 2026-12-23, after 0.1.0-alpha.1: a prepared statement on MariaDB and MySQL, and `EXECUTE IMMEDIATE`, `BEGIN NOT ATOMIC` and `IF … THEN` on MariaDB (MySQL refuses these three). In them the marker text placed after a statement's first non-ASCII character reached no output. The development side wrote and ran them. The separate-context AI-assisted assessment of 2026-12-25 read the removed paths and ran these tests. K-1 belongs to SQL confidentiality, and that property did not pass: its result was INCONCLUSIVE in every assessment up to 2026-12-26, and FAIL in the one of 2026-12-26 for the narrower scope, because of Boolean parameters and not of K-1 ("SQL confidentiality: protections and assurance" above). No independent review confirmed the removal. The assumption that ASCII means the same in every character set was found false for swe7, and the word just before the first non-ASCII character was found to be kept in SET values although the server may read it as part of a longer word. For SET statements, the development side corrected how SQLOrbit handles both before 0.1.0-alpha.1 was published, without a separate-context confirmation. The assumption is also false for DEL directly after `--` in eight other character sets, which was documented after 0.1.0-alpha.1 and which 0.1.0-alpha.2 handles by reading nothing after it. What was to be claimed instead, for the four server versions tested only, is that no output shows text those servers read as a value or a comment, in any client character set. The assessments did not establish that, and 0.1.0-alpha.2 does not claim it. Its narrower scope, utf8mb4 connections only, is in "SQL confidentiality: protections and assurance" above. See the bullet "MariaDB and MySQL: the connection's character set is not used". K-1 is assessed again whenever a later release changes what it rests on.
  - Fail-closed rules where engines may disagree: a control character outside a literal or comment,
    a quoted identifier holding another quote character, `--` or `/*`, and, for unknown engines, a
    lone `\r` in a line comment, a `[` whose `]` comes after a quote, a dollar-quoted body holding a
    quote, and a string literal directly followed by an identifier character (`'''…'''`) all
    redact the rest. Unknown engines also read Oracle's `q'[…]'` as a literal.
  - A differential test (`tests/integration/redaction-differential.test.ts`) runs each of these
    constructs on PostgreSQL, MariaDB and SQLite, checks that the server reads the marker as a
    literal or comment, and that SQLOrbit keeps none of it.
  - The stored SQL is a fresh string: it never shares memory with the raw statement, so retained
    events do not keep raw SQL text reachable (checked with a heap snapshot in the unit tests). A
    statement longer than `maxQueryLength` is stored as a copy of its first `maxQueryLength`
    characters, which keeps nothing else of it reachable. Up to 0.1.0-alpha.1 that cut kept the
    whole normalized statement (no literals) reachable until a snapshot read it (production
    readiness finding PRD-01).
- **Failed statements**: no text of the SQL is stored, and nothing derived from it but its statement
  type. Every event recorded as failed (any `error` other than `undefined` / `null`), in every dialect
  and whatever the error, is stored with the fixed text `/* failed statements: SQL withheld */`
  (`sqlWithheld: true`) and joins a **failure group**, not a per-statement row. A failure group is
  identified only by three fixed, validated labels: the dialect (`mysql`, `postgres`, `sqlite`,
  `generic`), the statement type (one of 11 fixed values, from the first word; otherwise `OTHER`) and
  the error category (one of 9 fixed values). Its fingerprint is `x` + 32 hex digits: the first 128
  bits of HMAC-SHA256 over the label `sqlorbit/failed-group/v2` and those three labels, keyed with 32
  random bytes generated per process (separate from the parameter-hash key) and never exposed. No
  text of the SQL, normalized SQL, parameter, endpoint, request, adapter, raw engine label or driver
  error metadata enters it (F-1). Statements that differ only in a value therefore always share a
  group: a chosen value that matches a secret and one that does not produce the same fingerprint, row
  and counts, so the dashboard offers no equality test of values, online or offline, and requests
  cannot be linked by the values they sent. A value can still change the group only by changing the
  statement type (a secret written as the first word) or the error category (e.g. "syntax error"
  instead of "unknown column"), and both are shown on the event anyway. A statement the database
  rejected can hold a value where a name belongs (`WHERE api_key = sk_live_…` fails as an unknown
  column, `VACUUM INTO backup_path` as well), and once a statement is malformed no tokenizer rule can
  tell names from values; earlier successes of the same SQL, constraint errors and error codes are
  deliberately not treated as proof that a failed statement is safe to show. Failed executions get no
  keyed parameter hash and never feed the N+1 or repeated-query heuristics (F-6). SQL that cannot be
  read or normalized, an ignore pattern that throws, an engine or source that is no string and an
  error that cannot be classified all leave the event recorded and counted (statement type `OTHER`,
  engine `unknown`, category `unknown` as applicable), never with any text of the SQL (F-5). Failed
  and successful executions never share a row; request, endpoint, timeline and summary error counts
  are unchanged. See LIMITATIONS.md, "Failed statements", for what this costs diagnostically and what
  is still derived from a failed statement.
- **Parameters**: never stored. For SELECT statements SQLOrbit keeps a 16-hex-character
  HMAC-SHA256 over the statement with its comments removed and its literals in place, and the parameter values, keyed with 32 random bytes generated per
  process and never exposed. SQLOrbit uses the digests to compare executions for query diagnostics.
  In-process consumers can see `paramHash` and, when available, `rowKeyHash` on the events returned by
  `record()` and `store.getEvents()`. Dashboard HTTP responses omit both fields. Values are read within fixed bounds, and a value
  that is an object, a `Map`, a `Set`, a class instance or a proxy only by its kind. Reading them runs no getter and no trap of a proxy. Native
  callbacks of an object that Node.js or an add-on made can run (LIMITATIONS.md, P-1, accepted by the owner), and their time and memory are not counted. SQLOrbit's own work per
  execution is bounded, except that the keys of an object of named parameters are listed once, in time linear in their number (accepted as A-2). What the
  JavaScript engine does within one operation is not counted. No value is read beyond
  what the hash needs (A-2, LIMITATIONS.md). Anyone who can read process memory
  could still try to brute-force low-entropy values (e.g. small integers) from it, but they could
  equally read your application's own memory.
- **Errors**: a category and a **fixed description** chosen by SQLOrbit from the error number or
  code (e.g. `Duplicate entry for a unique key`), plus the code, errno and SQLSTATE **only when each is
  a known value** from reviewed lists in `errors/classify.ts`: Node.js network codes, SQLite result
  code names (an unknown extended code is reduced to its primary code), the MySQL/MariaDB error names
  and numbers SQLOrbit classifies, SQLite primary result numbers, and standard SQLSTATE values
  (PostgreSQL's error codes and those MySQL/MariaDB report). A `SIGNAL` statement can raise any error
  number and SQLSTATE with a `MESSAGE_TEXT` built from row data, PL/pgSQL `RAISE … USING ERRCODE` any
  five characters, and any adapter or application can throw an object with any `code`: a well-formed
  value can still carry data, so anything else is left out and only the category remains. What is kept is SQLOrbit's own
  copy of the listed value, not the string of the error. A field of the error is read only if it is plain data, its own or on one of the next seven prototypes: a getter is not run,
  and the field then counts as missing. Native callbacks of such an object are part of P-1. The
  driver's own message is never stored. The category is always one of the 9 fixed values: a classifier
  registered with `registerErrorClassifier()` that answers anything else, or throws, is treated as
  having no answer (F-3), and classifiers are kept in a `Map`, so labels such as `constructor` or
  `__proto__` are ordinary labels.
- **SQLOrbit's own log lines** contain fixed text only. When recording a query, a teardown, a dashboard
  request or an `auth.authorize` callback throws, the line names the built-in class of what was thrown
  (`Error`, `TypeError`, …) and never its message, name or stack, which can carry data from a custom
  classifier, a parameter object or the application (F-4). This applies to the default logger
  (`console`) and to a configured one.
- **Requests**: method, route template (e.g. `/users/:id`) once Express has matched it. A router
  prefix in that template is rebuilt from the mount pattern, not taken from the request
  (G1-04): under `app.use('/:key', router)` the template is `/:key/...`, never the key. A RegExp
  mount, or a router SQLOrbit cannot inspect (Express 4, other frameworks), becomes `:param` per
  segment. Before
  that, or for requests that never match a route (e.g. rejected by middleware), no path segment
  from the request is kept unless the application declared it (security assessment SA-09): the
  first segment is kept only when it is the first segment of a route template the framework
  reported earlier in this process (`/users/:id` makes `users` known; at most 256 such words).
  Otherwise it becomes `:param`, and later segments always become `/…`
  (`/reset-password/<token>` → `/reset-password/…` once a `/reset-password/...` route exists, else
  `/:param/…`; `/deadbeefcafe` → `/:param`). NestJS 11 reports its catch-all 404 route as
  `/{*path}`, NestJS 10 as `/*`. The query string is always dropped, and the stored path and the stored route template
  are strings of their own, so neither keeps the request URL reachable. Up to 0.1.0-alpha.1 both
  could, though neither was ever stored as text or shown: a path kept under a learned route word of
  13 or more characters (`/notifications/…`, PRD-07), and, with Express, the template of a router
  mounted at one literal segment of 13 or more characters (`app.use('/organizations', router)`)
  once the instance had learned its 256 route words (finding F1 of the M1 verification). Each kept
  the whole URL, query string included, reachable for as long as the request record was retained.
  Headers, cookies and bodies are never read (except the login form's `token` field).

### Restricted capture (M4)

`capture: "restricted"` (experimental, the default of `profile: "production"`) limits what is **retained**:

- **SQL text:** every successful statement is stored under a fixed label (`/* restricted capture: SQL not retained */`)
  and its statement type. Table, column and other identifiers therefore appear nowhere in the snapshot, the details
  APIs, `resources()` or the dashboard.
- **Fingerprints:** the deterministic fingerprint (a hash of the normalized SQL, the same in every process) is not
  retained or shown. Rows are identified by `"r"` and 16 hex digits of HMAC-SHA256 under a random key generated per
  process and never serialized or logged. Without the key, a guessed statement cannot be confirmed by computing its
  fingerprint, as it can with a deterministic one. They are stable only within the process: they cannot be compared
  across processes or restarts.
- **Request paths:** not read; a request is grouped by the route template its framework reports (`/users/:id`), or
  under a fixed label. Route templates come from the application's code and are retained. Request ids are
  generated by SQLOrbit (a random per-process prefix and a counter) and contain no application data.
- **Errors:** a failed query keeps only its error category and the fixed description; not the driver's code, errno or
  SQLSTATE. Failed statements' SQL was already withheld in every mode.
- **Unchanged:** parameter values are never collected; parameter digests stay internal and are never exposed.

What it does not change: each statement is still read and normalized **transiently** while it is recorded (to
classify it, find pagination and compute digests), and `ignoreQueries` and `nPlusOne.ignore` are matched then. Someone
who can inspect the process (a debugger, a heap dump, the process's memory) can see statements in flight, as with
any code that handles them; restricted capture is not a defence against privileged inspection of the host process.
What a keyed fingerprint does not hide: it is still an identifier. Within one process, equal fingerprints mean equal
normalized statements, and what is retained beside it (statement type, route template, counts, timings, N+1 and
repeated-query findings) is observable to whoever can read the diagnostics. Someone who can also send requests to the
application, or who knows its code, may link a fingerprint to an endpoint or a statement by correlating their own
traffic with these figures. Restricted capture prevents the statement text from being retained and read back; it does
not prevent inference from behaviour. Access to the diagnostics should be treated as access to the application's
query structure.

Heap-retention tests (`packages/core/test/profile.test.ts`) check that the statement text, table names and request
paths of recorded queries are not reachable from retained state once the application has dropped them.

## Known residual risks

- **Identifiers are not redacted in recognized statements.** Table, column and alias names are kept, since they are what makes
  the dashboard useful. If your schema encodes sensitive data in identifiers (e.g. per-tenant
  table names), it will be visible to dashboard users. A value written where the engine reads a name is kept with it.
- **The clause grammar can be wrong.** A listed form with a value position nobody found would keep that value. A mutation walk on real servers found none in the forms it covered, which does not prove there are none, and no one independent has read the grammar against each engine.
  An earlier version of this design claimed to fail closed and did not: the review of that version found bypasses at clause level, in executable comments and on unknown engines.
  SQLOrbit makes no claim of complete confidentiality. The mutation walk is a historical test: it ran on 2026-11-05 on an earlier version of this code, on MariaDB 10.11.19 and 11.4.13, MySQL 8.0.46 and 8.4.13, PostgreSQL 17 and SQLite 3.51.3, and there is no record of it on this version. Later corrections have regression tests of their own, which do not repeat the walk. It says nothing about other database versions, and naming MySQL here does not make it a supported database. What CI ran, and on which commit, is in [LIMITATIONS.md](LIMITATIONS.md), "Versions verified".
- **The engine label is the application's statement about the server (X-5).** `@sqlorbit/pg` defaults to `postgres` and `@sqlorbit/mysql2` to `mysql`, and neither can see which server answers: pg keeps no server identity, mysql2's tracing events carry no connection, and SQLOrbit sends no query of its own. A server that speaks PostgreSQL's or MySQL's protocol with a grammar of its own (CockroachDB, Redshift, YugabyteDB, TiDB, Vitess, SingleStore and the like) is read with rules never verified on it unless the application labels it as itself, which withholds its statements whole. Contract tests pin both defaults and the withholding of 16 such labels; nothing was run on those servers.
- **Unsupported engines lose all SQL text.** No value can leak through a statement on such a label, because nothing of it is read. Passing `engine: 'postgres'`, `'mysql'` or `'sqlite'` for another engine brings back that dialect's rules, and with them the risk that this engine's grammar differs: on SQL Server `INSERT t EXEC p word` and `SELECT 1 CREATE ROLE word` keep their text under them, confirmed on a real server.
- **A server's acceptance is not a check of what it skipped.** The grammar treated a bare word in an expression as safe because "a statement the engine rejects is withheld anyway". Under `IF [NOT] EXISTS` the engine may read none of it and succeed, and MariaDB and MySQL parse and ignore a column's own `REFERENCES` (R-3). Those now keep only the name, or are withheld. Other clauses a server ignores may exist. The rule also assumes a server version that reads the clause: MySQL 5.7 parses and discards `CHECK (…)`, so a word in one survives there (fresh assessment of an unpublished development commit, F-2, on 5.7.44); it holds on MySQL 8.0.16 and later and MariaDB 10.2.1 and later, which enforce `CHECK`. MySQL 5.7 (end of life October 2023) is not a supported server.
- **The tokenizer's tokens are assumed to be the server's tokens.** The clause grammar checks tokens, so it cannot catch a reading that is already wrong. That reading depends on session state this code cannot see, and three cases have been found so far: a client character set (R-1; its UTF-8 declaration, K-1, removed), `sql_mode=MSSQL` (X-1, fixed) and PostgreSQL's `backslash_quote` with a client-only encoding (X-3: a backslash after a non-ASCII character in a literal now ends what is read, whatever the settings; the server case itself was not run again). A later server version can add another, and so can a setting nobody traced. The lexer reading behind X-1 covered the release series MariaDB 10.11 and 11.4 and MySQL 8.0 and 8.4, and did not trace `option_bits`, which MySQL 8.0's lexer reads.
- **DML is not clause-checked.** A bare word in DML is a column or alias on the listed engines, with the exceptions in [LIMITATIONS.md](LIMITATIONS.md) (SQLite `CAST` type names, ODBC escapes and SQL/XML names were found this way). This was tested less than DDL.
- **Text in statements the server rejects.** The SQL of every statement recorded as failed is
  withheld (see "Failed statements" above). This depends on the adapter reporting the failure: a
  rejected statement an adapter records as successful is normalized like any other, and text the
  engine reads as an identifier or keyword is kept (`SELECT 1 /* /* */ x */` on MySQL/MariaDB, which
  do not nest comments; `SELECT$q$ '…'`, which PostgreSQL reads as the identifier `select$q$`). The
  bundled adapters report every failure they observe (TypeORM, pg, mysql2, Knex, Sequelize, Prisma,
  Drizzle, Kysely; MikroORM without a reason), including a rejection or throw whose value is `null`
  or `undefined`, which is recorded with a fixed sentinel (F-2). In pg's callback form only a `null`
  or `undefined` `err` is a success; any other value, falsy ones included, is recorded as a failure
  (R-3). A synchronous throw of pg's `client.query()` itself (a null query, a callback that is no
  function) is not recorded. An application calling `record()` directly with
  `error: undefined` or `null` records a success.
- **Engines SQLOrbit does not map to SQLite.** The SQLite rules (double-quoted strings, `VACUUM INTO`
  and `ATTACH` / `DETACH` operands, …) apply only to engine labels that name the SQLite library:
  the verified TypeORM drivers, `node:sqlite` and `sqlite3` (F-7). `libsql`, `d1`, `bun:sqlite`,
  `better-sqlite` and any other label are unsupported, so nothing of their statements is kept.
  Pass `engine: 'sqlite'` for a SQLite-derived engine, accepting that its grammar is not verified here.
- **Quoting of engines SQLOrbit does not know** does not arise: their statements are not read.
  Only PostgreSQL, MySQL/MariaDB and SQLite are verified against real servers; SQLCipher in evidence scripts rather than in CI.
  MySQL 8.0 and 8.4: the integration and encoding suites passed on the project's self-hosted CI runner
  (two self-hosted workflows, which are not published, 2026-11-15); the
  GitHub-hosted MySQL jobs in `ci.yml` passed on the published 0.1.0-alpha.1 snapshot (commit `6da6534`,
  2026-12-12; until then they had never run).
  MariaDB 11.4 remains the supported MySQL-protocol server
  (the release criteria, an internal record, section 4). *(Updated 2026-11-17; this sentence previously read "MySQL and SQLCipher
  in evidence scripts rather than in CI".)*

- **Normalization is a tokenizer, not a parser.** Dialect features outside MySQL/MariaDB/PostgreSQL
  basics (e.g. MySQL with `ANSI_QUOTES`, where `"…"` is an identifier, is treated as a string and
  redacted, which is the safe direction) may produce odd-looking SQL. The design errs toward
  removing text. SQLite: a double-quoted token can be a string value (`SQLITE_DQS`), so it is kept
  only in positions where SQLite accepts a name and never an expression, and replaced by `?`
  elsewhere; an unterminated quoted identifier in any dialect swallows the rest of the statement.
- **Memory is the trust boundary.** Raw SQL and parameters pass through SQLOrbit functions
  transiently (as they pass through your ORM). Heap dumps of the process contain whatever the
  application itself holds. Once a statement is recorded or an application request has ended,
  SQLOrbit's retained state (events, rows, request records, analysis) keeps none of its raw text
  reachable, and SQLOrbit leaves none of it as the subject of the RegExp legacy statics
  (`RegExp.input`, `$_`), which every successful match in the process sets and keeps until the next
  one. This is checked with heap snapshots in the unit tests for the cases named here, on Node.js 22
  and 24; it is not a proof that no other path exists. No heap-snapshot test runs through the NestJS
  middleware. For `@sqlorbit/nestjs` this statement rests on reading its code, which takes the path of a request
  from the same `requestPathname()` as `@sqlorbit/http` (it uses no RegExp), and on ordinary tests of that
  integration. One exception remains: with `@sqlorbit/nestjs`,
  the path of a request to the dashboard itself can stay the RegExp subject until the next match. Up to
  M1 there was a second one (production readiness finding PRD-09): the TypeORM integration held each
  started query's SQL text and parameter values, and the Knex integration the SQL text of each statement
  waiting for completion, until the query completed, was released or SQLOrbit was detached, so a query
  that never completed kept them reachable. Since M2 those entries hold a seeded 53-bit hash and the length
  of the text and a number standing for the parameters object (TypeORM), or only whether a driver
  integration took the statement over (Knex). The hash is not cryptographic and is not meant to resist
  anyone who can read the process memory: such a reader can read the seed, and the statements in flight,
  as well. The mysql2 integration keeps the statement it is timing with the driver's own query object,
  which the driver holds while the query runs; it is released with that object. Since M3, a query that
  SQLOrbit drops because collection is suspended, or because the budget of slow and failed queries from
  unsampled requests is spent, is dropped before its SQL is read; with `alwaysCaptureSlowAndFailed: false`
  the TypeORM and Knex integrations keep no entry at all for queries of unsampled requests; and the overload
  monitor's timer runs in the async context of the instance's construction, never in a request's, so it keeps
  no request reachable. Its status and the new counters hold numbers and fixed labels only. Up to 0.1.0-alpha.1 the
  statics could also keep the last raw statement (MariaDB and MySQL statements with a non-ASCII
  character, paged SELECTs with literals, and on Node.js 22 some MySQL SET statements) or the last
  request URL reachable until the next match anywhere in the process (PRD-07). None of this is a
  guarantee about memory the garbage collector has not yet reclaimed: until it runs, a heap dump can
  contain freed strings, and always contains the application's and the driver's own copies. Anyone
  who can take a heap dump, attach a debugger or run code in the process can read raw data there.
- **Your application's own logs are out of scope.** For example, NestJS's default exception logging
  prints TypeORM's `QueryFailedError` including the raw SQL and parameter values (observed with
  the example app). SQLOrbit's redaction applies only to what SQLOrbit stores and serves.
- **In-memory sessions** are per process: in a cluster each worker has its own dashboard data and
  sessions.
- **Availability**: the snapshot endpoint analyses the retained events in O(n log n) on the host's
  event loop. At default limits a build takes about 5 ms (200 shapes) to 25 ms (5 000 distinct
  ≈ 2 000-character statements under live traffic) on the reference desktop, and p95 up to ≈ 50 ms
  with one 131 ms outlier on GitHub's shared Linux runners (PERFORMANCE.md; release criterion P1, an internal record;
  an earlier figure of ≈ 90 ms predates the analysis optimisations). It is only reachable after authentication. The response is capped (≈1.7 MB in that
  worst case). Two limits bound what authenticated clients can cost the application (SEC4-07):
  - **Snapshot reuse.** A snapshot is built at most once per `snapshotMaxAgeMs` (default 1 s) per
    dashboard handler and served to every authenticated request in between. Data shown can therefore
    be up to 1 s old; a reset is always reflected immediately. Fingerprint details use the same
    analysis. The cache belongs to one SQLOrbit instance, is checked only after authentication and
    authorization, and is dropped on `sqlOrbit.close()`. Responses keep `Cache-Control: no-store`.
  - **Rate limit per principal.** The snapshot and details endpoints allow 20 requests at once, then
    2 per second, per login session; for bearer tokens and `authorize`-only access, per client
    address (`clientAddress` / `trust proxy`, as for the login limiter). Beyond that the answer is
    `429` with `Retry-After`. Only authenticated requests count, so nobody can use up another user's
    budget without credentials. Clients behind one proxy address share a budget unless
    `clientAddress` tells them apart. At most 1 000 principals are tracked (least recently used
    dropped). Pages, assets, login, logout and reset are not limited by it.
  - **Reset is an authenticated state change, by design (fresh assessment of an unpublished development commit, F-5).** `POST api/reset`
    (and only POST: GET, HEAD, PUT and DELETE do not reach the route) clears the process's one store: events,
    requests, fingerprints and counters, for every viewer at once, and the next snapshot is rebuilt empty. It is
    reached only after the network-locality check, the Host allow-list, the same-origin check, `auth.authorize` when
    configured, and a valid session or bearer token, and it requires `x-sqlorbit-csrf: 1`; a wrong bearer token on it
    spends the login budget like a wrong login. It is not under the diagnostic API's rate limit because that limit
    protects the three routes whose cost grows with the store, and a reset costs less than the snapshot it invalidates
    (about 0.03 ms on an empty store and 0.2 ms with 5 000 events, against about 25 ms for one snapshot build); a limit
    would not change what a credentialed user can do, since one request suffices. A reset refills no budget, lifts no
    login lockout and ends no session. An application that wants to restrict who may reset can deny `POST …/api/reset`
    in `auth.authorize`, which sees the framework's request (method and URL); reads are unaffected. Accepted as
    designed on the technical side (an internal validation record, 6 tests in
    `f5-reset/`); that disposition is not independent security sign-off. The owner accepted it as designed for
    0.1.0-alpha.1 on December 12, 2026 (OWNER_DECISIONS.md).
  - A build still blocks the event loop once per second while a dashboard is open under traffic
    (P1). Connection-level floods are not SQLOrbit's to stop: put the dashboard behind your
    reverse proxy's limits if it is reachable by many clients.

### Retired development values

Historical development tokens of unknown use exist: five values generated as dashboard tokens
while SQLOrbit was developed. Whether any of them was ever used to protect a running dashboard
is unknown. For some of these values, copies of unknown origin were found in unused space on the disk
of a private development machine. Whether they come from test builds or from configuration is not known.
That machine is kept unchanged. None of them occurs in this repository or in the published packages. `validateToken`
refuses all five as dashboard tokens, whatever their strength, by comparing a SHA-256 digest of the
configured value. Development builds before `0.1.0-alpha.1` accepted all five. If you ran a pre-release build of SQLOrbit, generate a new token.

## Dependency advisories

**multer GHSA-q7qp-rjg7-q26m (CVE-2026-113872, high).** A request aborted while an asynchronous
multer `fileFilter` is pending can crash the process. Affected: `multer` 2.0.0–2.4.0; fixed in
2.5.0 (GitHub advisory: `>= 2.0.0, < 2.5.0`, first patched 2.5.0).

**Current state (2026-11-11): remediated in this repository's lockfile; a fix exists for NestJS 11.**

- **NestJS 11 now has a fixed release.** `@nestjs/platform-express` 11.2.9 (published 2026-11-09, npm
  dist-tag `legacy`) pins `multer` 2.5.0; its other dependencies are unchanged from 11.2.8. 11.2.6–11.2.8
  pin the vulnerable 2.4.0. The statements below that 11.2.8 is the last NestJS 11 release, and that only
  NestJS 12 fixes it, are **superseded**.
- **This repository:** the lockfile resolves `@nestjs/platform-express` 11.2.9 and `multer` 2.5.0, a
  single copy (previously 11.2.8 and 2.4.0). Exactly those two lockfile entries changed; no
  `package.json` range changed (`^11.0.0` peer, `^11.1.0` development and example). `@nestjs/common` and
  `@nestjs/core` stay at 11.2.8, inside 11.2.9's peer range `^11.0.0`. `npm audit` no longer reports
  the advisory, and `tests/security/multer-advisory-regression.test.mjs` fails if a multer in the
  vulnerable range is resolved again. Record: multer-ghsa-q7qp-remediation.
- **Reachability, unchanged:** SQLOrbit does not use multer and does not depend on it.
  `@sqlorbit/nestjs` lists `@nestjs/platform-express` as a *peer* dependency, so your application's own
  version is used. No source file under `packages/`, `examples/` or `tests/` uses multer or the NestJS
  upload interceptors, so the vulnerable path was not reachable through SQLOrbit before the update either.
- **If your NestJS 11 application accepts uploads:** use `@nestjs/platform-express` 11.2.9 or later. If
  you cannot, use a synchronous `fileFilter`, or add `"overrides": { "multer": "2.5.0" }` and regenerate
  the lockfile, as below.
- **The CI gate's exception** for this advisory (below) is **closed**: it is no longer applied, and the
  owner closed it without renewal in G12's release-date re-assessment on 2026-12-10.

**Earlier assessments, kept as recorded (superseded where they say 11.2.8 is the last NestJS 11 release):**

- `@nestjs/platform-express` 11.2.6–11.2.8 pin `multer` to exactly 2.4.0. 11.2.8 is the last NestJS 11
  release (checked 2026-10-30); the first fixed release is 12.3.0, which requires NestJS 12. SQLOrbit
  is tested with NestJS 11 only.
- In this repository multer is installed only through that peer dependency (development and test);
  no route uses file uploads, so the vulnerable code path is not reachable. `npm audit` still reports
  it, and the CI gate below accepts it only under the assessed conditions.
- **If your NestJS 11 application uses file uploads with an asynchronous `fileFilter`**, use a
  synchronous `fileFilter`, or add `"overrides": { "multer": "2.5.0" }` to your `package.json` and
  regenerate the lockfile (npm 11 does not apply an override to an existing lock entry). With the
  override, `npm ls` reports multer as "invalid" because platform-express pins 2.4.0. SQLOrbit's
  suites pass with 2.5.0 (tested 2026-10-30 in an isolated copy; see the internal security audit, DEP-01).
- **Re-assessed 2026-11-08** (not the release-date re-assessment G12 requires):
  - 11.2.8 is still the last NestJS 11 release (npm dist-tag `legacy`) and still pins multer 2.4.0.
    `latest` is 12.4.0; 12.3.0 is the first release with 2.5.0.
  - The override path holds: a fresh install with npm 10.8.2 of `@nestjs/platform-express` 11.2.8
    with `"overrides": { "multer": "2.5.0" }` installs 2.5.0, `npm ls` reports it as "overridden" and
    exits 0, platform-express loads, and `npm audit` no longer reports multer.
  - **NestJS 12 is not supported:** it is ESM-only (`"type": "module"`), while `@sqlorbit/nestjs` is
    CommonJS. With NestJS 12.4.0, SQLOrbit's NestJS tests fail at start-up: Nest cannot load its HTTP
    driver. Its declarations type-check. The peer range stays `^11` until that is solved and tested;
    widening it would only silence the audit.

**uuid GHSA-w5hq-g745-h8pq (moderate; below the gate threshold).** `uuid` before 11.1.1 lacks a
bounds check in `v3`, `v5` and `v6` when a caller passes an output buffer. In this repository
`uuid` 8.3.2 is installed only through Sequelize 6 (`"uuid": "^8.3.2"`), which `npm audit` therefore
also reports (moderate). SQLOrbit does not use `uuid`, and `@sqlorbit/sequelize` has Sequelize as
a peer dependency only, so your application's own Sequelize and `uuid` are used. Sequelize 6.37.8
calls only `v1()` and `v4()`, without a buffer (checked 2026-10-30), so the affected path is not used.
The gate reports both entries as notices and does not fail on them.

**semver GHSA-rfgr-cjwv-66j6 (moderate; below the gate threshold).** `semver` 7.0.0 to 7.8.5 can spend
excessive time parsing a crafted version range (regular-expression denial of service); 7.8.6 fixes it.
This repository's lockfile resolves `semver` 7.8.5, marked development-only (`devOptional`). It is reached
through `node-abi` (via `prebuild-install`, used when `better-sqlite3` is installed) and through `fastify`
and `sequelize`, both development dependencies here. No published `@sqlorbit/*` package depends on it:
their only runtime dependencies are other `@sqlorbit/*` packages. That does not make it harmless. It
runs in this repository's development, test and CI tooling, whose inputs were not reviewed for this
advisory; and an application that uses Sequelize or Fastify installs `semver` through
them itself, in the version its own lockfile resolves. Exploiting it needs an attacker-controlled range
string. This repository's lockfile has not been updated to 7.8.6. If your application resolves `semver`
7.0.0 to 7.8.5, update it in your own lockfile. The gate reports it as a notice and does not fail on it.

### Peer dependency floors

SQLOrbit's packages have no third-party runtime dependencies. The libraries they instrument are
**peer** dependencies: your application installs them, and their advisories are in your
application's dependency tree, not in SQLOrbit's. The lower bound of each peer range nevertheless
excludes the published high and critical advisories of that library itself (npm advisory database,
checked 2026-11-01):

| Library | Floor | Excluded below it |
|---|---|---|
| mysql2 | 3.25.0 | GHSA-f763-mv98-7rv9 (high, <= 3.24.6, published 2026-12-21); GHSA-3f6p-5ww8-9rcr (high, < 3.22.0) |
| Sequelize | 6.37.8 | GHSA-6457-6jrx-69cr (high, <= 6.37.7); GHSA-v8fg-2rw7-q452 (critical, Oracle only, < 6.37.4) |
| MikroORM | 6.6.14 / 7.0.14 | GHSA-gwhv-j974-6fxm, GHSA-qpfv-44f3-qqx6, GHSA-cfw5-68c4-ffqp (LIMITATIONS.md) |
| Drizzle | 0.45.2 | GHSA-gpj5-g38j-94v9 (high) |
| Kysely | 0.28.17 / 0.29.0 | GHSA-wmrf-hv6w-mr66, GHSA-8cpq-38p9-67gx, GHSA-fr9j-6mvq-frcv, GHSA-pv5w-4p9q-p3v2 (high, 0.28.0–0.28.16) |

pg, Knex, Prisma, TypeORM, NestJS, reflect-metadata and rxjs have no high or critical advisory in
their supported ranges (NestJS 10.4.17 to 10.4.22 checked 2026-12-19). npm does not enforce peer ranges strictly, and the adapters still run with
older mysql2 (from 3.20.0) and Sequelize (from 6.29.0) releases; npm then reports the peer mismatch.
**If you use mysql2 3.24.6 or older, upgrade it to 3.25.0 or later**, with or without SQLOrbit. On a server session with the
`NO_BACKSLASH_ESCAPES` SQL mode (not a default), values passed to `query()` can be read as SQL. SQLOrbit sends no
statement of its own and neither causes nor prevents this. MikroORM and Prisma's CLI pin affected versions (LIMITATIONS.md).
Moderate advisories inside the ranges, for your own assessment: `@nestjs/common` < 11.0.16 (GHSA-cj7v-w2c7-cp7c) and
`@nestjs/core` <= 11.1.17 (GHSA-36xv-jgw5-4q75).

### Advisories in the application's dependencies

Some peers pin vulnerable versions of their own dependencies. These come with the library at any
version SQLOrbit supports or none; SQLOrbit neither installs nor fixes them:

- **NestJS 11** (`@sqlorbit/nestjs`, checked 2026-11-01 with `npm audit` on isolated installs):
  - 11.0.0–11.1.17: `@nestjs/core` pins `path-to-regexp` 8.2.0 or 8.3.0 (GHSA-j3q9-mxjg-w52f,
    GHSA-27v5-c462-wpq7, high); fixed from 11.1.18 (8.4.2). 11.0.0–11.0.1 also pin `body-parser`
    1.20.3 (high, through `qs`).
  - `@nestjs/platform-express` pins `multer`: 1.4.5-lts.x up to 11.1.1, then 2.x. Every pinned
    multer has high advisories; from 11.2.6 only GHSA-q7qp-rjg7-q26m remains (above). For 1.4.5-lts.x,
    GHSA-g5hg-p3ph-g8qg and GHSA-fjgf-rc76-4x9p name ranges from 1.4.4-lts.1, but `npm audit` does not
    match these pre-release-tagged builds, so it reports nothing for them.
  - Recommendation: NestJS 11.2.9 or later, which also pins the patched `multer` 2.5.0 (11.2.6 to 11.2.8
    pin the vulnerable 2.4.0; recommendation updated 2026-11-11, previously "11.2.6 or later").
- **NestJS 10** (`@sqlorbit/nestjs` from 10.4.17, checked 2026-12-19 with `npm audit` on isolated installs of
  each release from 10.4.17 to 10.4.22, the last NestJS 10 release):
  - `@nestjs/platform-express` pins `multer` exactly: 1.4.4-lts.1 (10.4.17), 2.0.0 (10.4.18), 2.0.1
    (10.4.19) and 2.0.2 (10.4.20 to 10.4.22). Each has high advisories (denial of service), including
    GHSA-q7qp-rjg7-q26m for the 2.0.x releases. Multer is reached only through file uploads.
  - It also pins `body-parser` 1.20.3 (10.4.17 to 10.4.21) or 1.20.4 (10.4.22): GHSA-27r3-jxmh-p828
    (high, < 1.20.9, denial of service through trailing bytes after a compressed request body) and
    GHSA-v422-hmwv-36x6 (low). NestJS registers body-parser for every application on the Express
    platform unless it is created with `bodyParser: false`.
  - 10.4.17 to 10.4.20 pin Express 4.21.2, whose `path-to-regexp` 0.1.12 has GHSA-37ch-88jc-xwx2 (high,
    regular-expression denial of service with several route parameters); 10.4.21 and 10.4.22 pin
    Express 4.22.1 (`path-to-regexp` 0.1.13, not affected).
  - Moderate, for your own assessment: `@nestjs/core` GHSA-36xv-jgw5-4q75 (every 10.x release),
    `file-type` 20.4.1 through `@nestjs/common` (GHSA-5v7r-6r5c-r473, GHSA-j47w-4g3g-c36v) and `qs`.
  - No NestJS 10 release pins a patched `multer` or `body-parser`; npm's only proposed fix is a newer
    NestJS major. Recommendation: NestJS 11.2.9 or later. An application that stays on NestJS 10 has
    these advisories with or without SQLOrbit: `@sqlorbit/nestjs` installs neither package, uses no
    upload interceptor and does not change body parsing.
- **MikroORM 6** pins drivers with high advisories for MySQL/MariaDB (LIMITATIONS.md, "MikroORM").

### CI dependency gate

`npm run audit:gate` (`tests/security/audit-gate.mjs`) runs `npm audit --json` in CI, over every dependency
type whatever `NODE_ENV` or npm configuration would omit, and fails on any High or Critical advisory.

**Status of the exception (2026-12-10): closed by the owner, not renewed** (G12's release-date
re-assessment; superseded since 2026-11-11). With multer 2.5.0 in the
lockfile, npm audit no longer reports GHSA-q7qp-rjg7-q26m, so the exception is not applied: the gate
reports 0 blocking and 0 accepted advisories. Its code and tests are unchanged. It would still match only
the exact old chain below (platform-express 11.2.8 with multer 2.4.0); the separate regression test
`tests/security/multer-advisory-regression.test.mjs` fails on that chain. Removing its code needs a new
release candidate, because a release commit changes no script. The conditions, as assessed:

The only exception is GHSA-q7qp-rjg7-q26m, and only while all of the following still hold; otherwise the gate
fails until the assessment is redone:

- the advisory data is unchanged (package `multer`, severity high, range `>=2.0.0 <2.5.0`);
- `multer` 2.4.0 is installed once, at `node_modules/multer`, required only by
  `@nestjs/platform-express` 11.2.8 (which pins `2.4.0`);
- `@nestjs/platform-express` is used only by the private example app (`dependencies`),
  `@sqlorbit/nestjs` (`devDependencies` and `peerDependencies`, never `dependencies`) and
  `@nestjs/core` (optional peer);
- npm audit reports exactly the `multer` and `@nestjs/platform-express` entries for it;
- no source file under `packages/`, `examples/` or `tests/` uses multer or the NestJS upload
  interceptors (the affected `fileFilter` feature), and the whole tree could be scanned.

Another advisory in `multer` or `@nestjs/platform-express` is not covered. When the exception applies,
the gate prints a warning naming the advisory; when the gate fails for another reason, a notice still names
it. The gate also fails if npm audit cannot run, exits unexpectedly, reports an error, or returns output it
cannot interpret, including entries whose severity their advisories do not explain. It fails too if npm audit
does not report the advisory while `multer` 2.4.0 is installed: the audit data is incomplete or the advisory
has changed. Moderate and lower advisories are reported but do not fail CI.

## Independent review

SQLOrbit has not had an independent security review yet (release gate G1). The material prepared for
one is an internal review brief and
a set of internal records: a threat model, the claimed invariants
with what tests them, and an audit of the Git history before publication. A pre-release assessment
(ASSESSMENT.md) found ten issues
(SA-01 to SA-10). Their remediation, with before-and-after evidence, is in
REMEDIATION.md. That assessment
was not independent either: it was made in the same AI session that developed SQLOrbit.
The later SRC-01 reviews, retests and reports, including some first recorded as independent, were
also performed by AI agents working for the development team (corrected 2026-11-08). The current
handoff for an outside reviewer is
G1_REVIEWER_HANDOFF.md.
Everything in this document was written by the development team.

**Assurance for the initial prerelease (EBSA-001, adopted 2026-11-08 on the owner's instruction).**
- **The policy:** EBSA-001 replaces the independent-human review as a release prerequisite for the first publication only, which was 0.1.0-alpha.1. Its ten evidence gates, E1 to E10, must all be PASS on the release candidate. Critical and High findings must be fixed, and the owner must accept the residual risk by name.
- **What it is not:** an independent review, and none of SQLOrbit's reviews so far has been one.
- **How SQLOrbit's assurance is described:** "SQLOrbit undergoes automated security testing, database integration testing and AI-assisted adversarial review. Its initial release has not received an independent human security audit."
- **Claims not made:** independent certification, comprehensive security assurance, or freedom from vulnerabilities (EBSA-001, section 1).

**Assurance for 0.1.0-alpha.2 and later.** No independent human security audit or review has taken place for any version.
- **What is checked:** each release needs a separate-context AI-assisted assessment of every security property that its
  changes touch, regression tests, one full CI run on the published commit, a privacy scan, and the owner's signature.
  Evidence for unchanged code is carried over from earlier assessments. The release tool names the touched properties it can
  find from the changed files, the dependencies in the lockfile and the build settings. That is a help, not a proof that
  every effect is found. The owner has to state what it cannot see, such as a new database server version or what a changed
  compiler setting does to the published code. This replaced the ten evidence gates above.
- **What was confirmed for 0.1.0-alpha.2, and what was open:** the assessments of 2026-12-25 passed six of the seven
  properties. The first one passed request attribution, dashboard access, input and output safety, resource limits, and the
  switch for use outside development. The release checks did not pass in the first two, because the release tool had gaps,
  and passed in the third after it was corrected.
- **SQL confidentiality was inconclusive in all three,** and again on 2026-12-26, when an assessor evaluated all saved evidence. No
  assessor ran the full test matrix for MariaDB and MySQL. The development side ran it and found no statement value in an
  output; that is its own result, and the last assessor found that it does not establish the wide claim. The owner then
  narrowed the scope for alpha versions ("SQL confidentiality: protections and assurance"). In that scope, and only there, it
  passed for the final code on 2026-12-28. Resource limits and request attribution, which had failed in between, passed in the same assessment.
- **What is not:** SA-02's second-machine and real-nginx checks are not performed. Whether the retired development values
  were ever live is unknown. One person, the owner, approves a publication; two-person approval is not met.
- **MariaDB and MySQL character sets:** SQLOrbit does not assume that ASCII means the same in every client character set,
  because it does not. The assurance for this version is limited to utf8mb4 connections in the named configurations. It rests on
  tests and code reading, not on a proof.

## Reporting a vulnerability

**Status: configured on December 2, 2026; delivery not tested.** Private vulnerability reporting is
enabled on https://github.com/ArsenDev96/sqlorbit-source, and the maintainer checks its private reports
at least every week. No test report from an account outside the project has been sent, so it has
not been tested end to end that a report reaches the maintainer (release gate G12).

Do not report a suspected vulnerability in a public issue, pull request or discussion.

**Report it privately on GitHub: open the Security tab of https://github.com/ArsenDev96/sqlorbit-source and choose "Report a
vulnerability".** You need a GitHub account, and your account name is visible to the maintainer. Include:
- a description of the vulnerability;
- steps to reproduce it, with a minimal example if you can;
- the affected versions: the SQLOrbit packages and versions, or the commit, plus the integration
  and database;
- the potential impact: what an attacker could read, change or prevent, and under which
  configuration.

Do not include real credentials or personal data from a live system in the report.

**Coordinated disclosure.**
- Please do not disclose an unresolved vulnerability publicly, or to anyone else, until a fix or
  mitigation is available and the timing of disclosure has been agreed with the maintainer.
- SQLOrbit is maintained by one person, and no response or remediation time is promised.
