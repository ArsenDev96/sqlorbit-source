# Known limitations

SQLOrbit 0.1.0-alpha is a working first version, **not production-ready**. This page lists what
it does not see, does not do, or does imperfectly. Items marked *(tested)* are pinned by a test so
that a change in behaviour is noticed. Internal records named here (for example
the release criteria and the SRC-01 reports) are not published ([README.md](README.md#documentation)).

## What instrumentation misses

- **Queries outside an HTTP request** are captured but have no request: startup/seed queries,
  migrations, cron jobs, queue consumers, `setTimeout`/`setInterval` callbacks scheduled at
  startup, WebSocket and microservice handlers (only HTTP requests are scoped). They
  appear in the totals and the query list as "outside a request" and are **excluded from N+1
  analysis** and endpoint ranking. *(tested)*
- **Work detached from the request's async context**, e.g. a query triggered by an event emitter or
  a shared in-process queue created outside the request, is attributed to whatever context was
  active where the callback runs (often none). Ordinary `await` chains, `Promise.all`, timers
  started inside the request and TypeORM transactions are correlated correctly. *(tested)*
- **`QueryRunner.stream()`** does not fire TypeORM's query hooks, so streamed queries are not
  captured. *(tested)*
- **TypeORM queries TypeORM gives no identity to.** TypeORM's hooks carry no identity beyond the query runner, the
  SQL text and the parameters reference, which every driver passes to both hooks except sql.js. sql.js passes
  `afterQuery` a copy, or the original array when `prepare()` fails, so on sql.js the reference is not used: a
  completion is identified by runner and SQL text only. SQLOrbit cannot always tell executions apart. Within the
  supported callback behaviour, where each execution gets at most one `afterQuery` (see "Duplicate completions"
  below), it attributes a request only to a completion whose start it can identify, or when every start it could
  be belongs to the same request. *(tested with synthetic runners, real better-sqlite3, and TypeORM 1.1.2's sql.js
  query runner over a stub database; the sql.js package itself is not tested. Verified with real MariaDB 11.4.13,
  mysql2 3.24.6 and TypeORM 0.3.31 and 1.1.2, see "Versions verified")*
  - Several matching starts of different requests on one runner (no parameters, one parameters array reused by
    the application, sql.js with the same SQL, or events without a runner): recorded without a request, with
    TypeORM's `executionTime` as the duration (on failure, the time since the latest matching start, a lower
    bound) and counted in `ambiguous`.
  - A query whose pending entry was evicted by `maxPendingPerRunner` or released by `maxPendingQueries`: recorded without a request, with
    TypeORM's `executionTime` (0 on failure, which has none) and counted in `ambiguous`. Queries it cannot be
    told apart from are recorded the same way.
  - `maxPendingPerRunner` is an integer from 1 to 100 000, default 1 000, per query runner. Any other value,
    `null` included, throws `SQLOrbitConfigError` from `createSQLOrbitSubscriber()`, `instrumentDataSource()`
    and `new TypeOrmInstrumentation()`, also while SQLOrbit is disabled. Since M2 the SQLOrbit option
    `maxPendingQueries` (default 10 000) bounds the pending entries of all runners, DataSources and adapters
    together (see "Memory"); a start released by it is handled like one evicted here, and counted in the
    SQLOrbit counter `pendingEvicted` instead of `dropped`. Both bounds count entries; neither is a memory
    budget, and the maximum is a validation bound, not a value tested as safe for every workload. Since M2 an
    entry holds no SQL text and no parameter values (PRD-09): a seeded 53-bit hash and the length of the text, a
    number standing for the parameters object, its start times and its request. Two different statements of
    equal length in flight on one runner with one parameters pool would pair as one if their hashes collided
    (the hash is not cryptographic, and is not claimed to resist chosen input). Heap held by 100 000 starts that never complete, 500-character statements with five
    parameters, after forced garbage collection (Windows 11, Node.js 22.22.3, 3 runs, spread under 0.1 MB):
    about 19 MB with `maxPendingQueries` raised to 100 000, 3.2 MB at its default (10 000 kept); up to M1 about
    82 MB on one runner and 80 MB over 100 runners of 1 000, because each entry held its statement and values.
    Up to M1 there was no bound across runners. Up to 0.1.0-alpha.1 the value was used as given: `NaN` or
    `Infinity` kept every query that never completed, a larger number up to that many, and 0 or a negative
    number tracked none (production readiness finding PRD-08).
  - **Executions in flight per parameters object.** Apart from the pending entries, SQLOrbit counts the
    executions in flight on each query runner by parameters object: numbers only, no SQL and no values. Some
    never complete (TypeORM 0.3.31 reports no failure of a better-sqlite3 query). At most
    `maxPendingPerRunner` numbers, never fewer than 1 000, and one more are kept per runner; past that the
    oldest is forgotten, and a completion that could belong to it is recorded without a request where it
    cannot be told apart. The bound is per runner: there is none over all runners. The 0.1.0-alpha.2
    candidate assessed in December 2026 had no such bound. *(tested, TypeORM 0.3.31 and 1.1.2)*
  - Queries whose start was never seen are recorded without a request (`unpaired`).
  - **Early sampling (M3).** With `alwaysCaptureSlowAndFailed: false`, a query started in a request that was
    not sampled keeps no pending entry and no hash of its text: it is counted in flight (by runner and
    parameters pool, as every start is) and as `sampledOut`, and its completion is recognized from those
    counts, not from the async context it runs in, and is not recorded. When requests sampled differently
    share one runner and pool and both a skipped and a tracked start can be the one completing, the
    completion's own request decides; if that request's context was lost by the driver, it is treated as a
    tracked one. A tracked start whose entry was released (age, `maxPendingPerRunner`, `maxPendingQueries`)
    in a pool that also holds a skipped start is counted out as the skipped one: one of the two completions
    is then recorded without a request instead of the other. Both need one runner shared by requests
    with different sampling decisions.
  - **Age limit (M3).** An entry older than `maxPendingAgeMs` (default 15 minutes) is released and counted
    in `pendingExpired`, like one released by `maxPendingQueries`: the query keeps running, and its
    completion, if it ever comes, is recorded without a request (`ambiguous`), never paired with another
    start. A query that legitimately runs longer than the limit therefore loses its request. There is no
    timer per entry: expired entries are released when a new entry is admitted (by any TypeORM or Knex
    query of the same SQLOrbit instance) and, only while the overload monitor runs (`overload.enabled`, on
    with `profile: "production"`, **off by default**), at its once-per-second check. With the monitor off, a
    process that stops issuing such queries keeps its expired entries, each with its request reference,
    until the next one starts.
  - **Duplicate completions and failing subscriber callbacks: not supported, and not detected.** The
    application's other TypeORM subscriber callbacks must not throw synchronously or return rejected promises.
    What TypeORM does when one fails depends on its version and driver. Duplicate completions and failing
    application subscribers are outside SQLOrbit's request-attribution guarantee.
    - **A synchronous exception in a successful `afterQuery`, TypeORM 1.1.2.** The query runner catches it in the
      query's own `try`/`catch` and dispatches `afterQuery` a second time, as a failure, for the same execution.
      The query then rejects with the subscriber's error, and subscribers after the thrower miss the success
      dispatch. Where this is known:
      - **Observed:** MariaDB 11.4.13 with mysql2 3.24.6 (`type: 'mariadb'`); TypeORM 1.1.2's sql.js query runner
        (over a stub database) and real better-sqlite3.
      - **Same structure in the source, not run:** TypeORM 1.1.2's PostgreSQL runner, and 0.3.31's sql.js runner.
      - **Not characterized:** other drivers. TypeORM 0.3.31's better-sqlite3 runner sends no failure
        `afterQuery`.
    - **The same exception, TypeORM 0.3.31 with MariaDB 11.4.13 and mysql2 3.24.6.** No second `afterQuery`.
      The MySQL runner dispatches the success `afterQuery` from mysql2's result callback, outside TypeORM's
      `try`, so the exception escaped from that callback and terminated the test process under default Node.js
      settings. With an `uncaughtException` handler installed, the query's promise had not settled after the
      2–3 seconds the test waited. Subscribers after the thrower miss the dispatch.
    - **A rejected promise is not a safe substitute** across the supported versions. On TypeORM 1.1.2 (MariaDB
      and sql.js) it caused no second `afterQuery`: one dispatch, then the query rejected. On TypeORM 0.3.31 with
      MariaDB nothing awaits it, because the runner waits for its subscribers' promises before mysql2 delivers
      the result. The unhandled rejection terminated the test process under default Node.js settings.
    - **A rejecting `beforeQuery`** loses the `afterQuery` (see "A `beforeQuery` with no `afterQuery`" below).

    The consequences of a duplicate completion:
    - The execution is recorded twice, as a success and as a failure, which inflates execution and failure counts.
    - SQLOrbit cannot tell the duplicate from another execution in flight that it cannot be told apart from: same
      runner and SQL, and no parameters or one reused parameters array; on sql.js, any parameters. The duplicate
      can take that execution's start. Its real completion can then be paired with a later identical start and
      recorded **with that later query's request**: incorrect attribution. Observed on MariaDB with TypeORM
      1.1.2: queries of requests R1 and R2 start on one runner (same SQL, no parameters or one shared array); R1's
      completion is duplicated; a query of R3 starts; R2's query is then recorded with R3's request.
    - Where each call passes its own parameters array (TypeORM 1.1.2 better-sqlite3, and MariaDB with a new array
      per query), the duplicate is recorded without a request and the other executions keep theirs.
    - Nothing flags these events. Confidentiality is unchanged: a duplicate is normalized and hashed like any other
      event, and no SQL or binding is retained longer.

    *(characterized, not fixed: `packages/typeorm/test/lifecycle.test.ts`, "Step 239"; real MariaDB: see "Versions
    verified")*. Supported callback behaviour means that other subscribers' callbacks neither throw nor return
    rejected promises (see "TypeORM attachment lifecycle").
- **TypeORM attachment lifecycle.** *(tested with synthetic runners and real better-sqlite3 on TypeORM 1.1.2;
  verified with real MariaDB 11.4.13 on TypeORM 0.3.31 and 1.1.2, see "Versions verified")*
  - **Supported:** register the subscriber before the DataSource runs queries: `createSQLOrbitSubscriber()` in
    the `subscribers` option, or `instrumentDataSource()` right after `initialize()` and before serving. Detach
    with the returned function, or with `sqlOrbit.close()`. Re-attach only once the queries that were running at
    the detach have completed, with no database activity between the detach and the re-attachment. Other
    subscribers' callbacks on the DataSource neither throw synchronously nor return rejected promises (see
    "Duplicate completions" above; a rejecting `beforeQuery` loses a completion, see below). SQLOrbit cannot
    enforce this.
  - **Enforced by SQLOrbit:** detaching releases all pending SQL, bindings and request references at once and
    stops recording. If queries it saw start are still running, the detached subscriber stays registered,
    holding counts only, and removes itself once they have completed. Their completions are not recorded, and
    a later attachment is not misled by them. A new attachment made before that replaces it and continues its
    counts. `sqlOrbit.close()` removes it at once.
  - **Removal during a dispatch.** A removed subscriber does nothing from that moment and leaves
    `dataSource.subscribers` once the current dispatch has ended (a microtask later). TypeORM dispatches every
    event by iterating that array, so detaching or calling `close()` from another subscriber's hook never makes
    TypeORM skip a subscriber. Code that inspects the array right after a detach can still see the inert entry.
  - **Restart.** `destroy()`, then `initialize()`, replaces the DataSource's subscribers list and its query
    runners. An attachment made before that no longer receives events once `initialize()` has replaced the list.
    Before that, it still receives the query TypeORM runs while connecting (`SELECT version()` on MariaDB) and
    records it like any other query (observed on MariaDB 11.4.13, TypeORM 0.3.31 and 1.1.2, through both
    registration paths). The next `instrumentDataSource()` call
    attaches anew and releases the earlier attachment, including a detached one still counting. Counts from
    before the restart are dropped: their executions ran on runners that no longer exist. A `QueryRunner` kept
    by the application across a restart is not supported.
  - **Re-attaching while those queries still run** (outside the supported lifecycle): the new attachment does
    not record a completion that may belong to one of them (`discarded`), at most one per such query. A later
    query it then cannot tell apart from them is recorded without a request. If one of them completes after
    that, it is recorded too, without a request. Within the supported callback behaviour, no event takes another
    query's request.
  - **Not detectable, not supported:**
    - A query already running when the subscriber is registered.
    - A query started after a detach has completed and before the re-attachment.

    No SQLOrbit hook saw these start. Without parameters, with a reused parameters array, or on sql.js, such a
    query can be paired with a later query of the same SQL on the same runner, and take that query's start and
    request. That later query is then recorded without a request (`unpaired`).
  - **A `beforeQuery` with no `afterQuery`.** This happens when another subscriber's `beforeQuery` rejects
    (any version), and on failed queries of better-sqlite3 in TypeORM 0.3.31. Nothing in the hooks tells such a
    start apart from a query that is still running, so SQLOrbit keeps treating it as running:
    - Later queries on that runner that it cannot be told apart from are recorded **without a request**
      (`ambiguous`), never with another query's request, and are not discarded. That means queries with the
      same SQL and no parameters, or with the same reused parameters array; after an eviction, any query of the
      same kind on that runner.
    - The entry stays until the runner ends, unless `maxPendingQueries` or `maxPendingAgeMs` releases it
      first (see "Age limit" above). Since M2 it holds no SQL text and no parameter values: a seeded hash and
      the length of the text, a number standing for the parameters object, its start times and, until the
      first ambiguous completion, its request reference. MySQL, PostgreSQL and others use a runner per
      operation or transaction; the sqlite family uses one per DataSource until `destroy()`. (Up to
      0.1.0-alpha.1 the entry kept the start's raw SQL text and parameter values.)
    - A detach then leaves the counting subscriber registered, holding numbers only, until the next attachment,
      `close()`, or a restart followed by an attachment. That next attachment, without a restart, discards one
      later completion for it. **This is a limit of the supported lifecycle:** a detach waits only for queries
      that complete, so a setup that loses callbacks (a rejecting `beforeQuery`; better-sqlite3 failures on
      TypeORM 0.3.31) keeps that inert subscriber until one of those three. *(tested: rejected `beforeQuery`)*
    - With TypeORM 1.1.2 better-sqlite3, every call passes a new parameters array, so no later query is
      affected *(tested: rejected `beforeQuery`)*.
    - To start over, detach, `destroy()` and `initialize()` the DataSource (new runners), then attach again: no
      subscriber or count of the earlier initialization is left *(tested)*.
  - **Counters** on `TypeOrmInstrumentation`:
    - `unpaired`: start never seen; recorded without a request.
    - `ambiguous`: recorded with `executionTime` because its start cannot be identified; with a request only
      if every possible start has that request.
    - `discarded`: not recorded, may belong to a query of an earlier attachment.
    - `dropped`: evicted pending entries.
- **Only instrumented paths are captured.** Each adapter covers one library, and only after it is
  attached explicitly (`instrumentPg`, `instrumentMysql2`, `instrumentKnex`, `instrumentSequelize`,
  `instrumentMikroOrm`, `instrumentPrisma`, `instrumentDrizzle`, `instrumentKysely`, the TypeORM subscriber). Other ORMs, query
  builders that bring their own driver, and stored procedures' inner statements are not captured.
- **pg** (`@sqlorbit/pg`): only the pools and clients passed to `instrumentPg` are recorded.
  Objects with a `submit()` method (pg-query-stream, pg-cursor, `new pg.Query()`) are passed through
  unrecorded and counted (`pgInstrumentationStats`). A client that is checked out at the moment of
  instrumentation is recorded from its next checkout. `pg-native` is untested. If another library
  replaces `client.query` after SQLOrbit, SQLOrbit's wrapper stays below it (both still work); if it
  patches `pg.Client.prototype.query` after SQLOrbit attached to a client, that client keeps calling
  the method it had at attach time, so attach SQLOrbit after other instrumentation.
- **mysql2** (`@sqlorbit/mysql2`): supported from mysql2 3.25.0 (`^3.25.0`). Tested locally: 3.27.0.
  Not yet tested on 2026-12-24: 3.25.0. Its CI compatibility test is mandatory, and no version is released unless it passes.
  3.20.0–3.24.6 work but are outside the range because of high-severity advisories
  (GHSA-f763-mv98-7rv9, SQL injection through `query()` on a server session with `NO_BACKSLASH_ESCAPES`;
  before 3.22.0 also GHSA-3f6p-5ww8-9rcr, cleartext password through an auth-plugin downgrade); versions before 3.20.0
  publish no events and `instrumentMysql2` refuses them when it can resolve the installed version. It records every mysql2
  connection in the process unless `filter` excludes it. `connection.prepare()` +
  `statement.execute()` and non-query commands are not recorded. For `query()`, mysql2 publishes SQL
  with values already interpolated: a string value containing a quote or backslash is escaped with
  backslashes, which SQLOrbit treats as ambiguous, so such a statement is stored only up to that
  value (since mysql2 3.25.0, on a session with `NO_BACKSLASH_ESCAPES`, quotes are doubled instead). `execute()` publishes the SQL with `?` and is unaffected.
- **Knex** (`@sqlorbit/knex`, Knex 3.0.1–3.3.0 tested): records query-builder and `raw` queries
  of the instrumented instance and its transactions. Not recorded, because Knex gives them no
  identifier or no completion event: Knex's own `BEGIN` / `COMMIT` / `ROLLBACK` / savepoint
  statements and schema-builder statements (counted as `untracked` in `knexInstrumentationStats`),
  `.stream()` / `.pipe()`, and queries abandoned by `.timeout(ms)` without `cancel: true` (they keep
  running on the server; Knex reports nothing). Their entries are dropped once 1 000 queries wait
  for completion (counted as `abandoned`, so a stream is only counted when it is dropped). A query
  cancelled with `.timeout(ms, { cancel: true })` is recorded as a timeout error, once the driver's error arrives, which can be after
  the application sees the rejection. If the connection ends before that error arrives (the pool is destroyed, the connection is cut),
  pg reports only that the connection ended, with no code, and Knex writes the SQL into that message: SQLOrbit classifies from codes
  only, so the execution is recorded once, under its request, with category `unknown` and no message text. The client never learned
  whether the server cancelled the statement, so it is not reported as a timeout either (DI-5). *(tested live, with the order forced)*
  A cancelled query is recorded only if the server ends it with an error. On MySQL and MariaDB Knex cancels with `KILL QUERY`, which
  interrupts the statement at once, but some functions then complete normally instead of failing: on MySQL 8.0 and 8.4 `SLEEP()` (it
  returns 1) and `BENCHMARK()`, and on MariaDB `BENCHMARK()` (MariaDB's `SLEEP()` fails with error 1317 and is recorded). No driver error
  arrives, Knex reports nothing for the statement, and SQLOrbit records nothing: the cancelled execution is missing from the dashboard.
  The application still gets the same `KnexTimeoutError`, at the same time, with or without SQLOrbit, and no SQL text reaches any output.
  SQLOrbit records a statement's outcome as the driver reports it; it does not capture application-level timeouts as such. A statement
  the server interrupts with an error, such as one waiting on a lock, is recorded as a `timeout`. *(tested live on MySQL 8.0.44 and 8.4.8,
  MariaDB 11.4.13 and PostgreSQL 17)*
  Duration includes
  Knex's own response processing (`processResponse`, `postProcessResponse`) after the driver
  returned. Tested dialects: `pg` (PostgreSQL 17) and `mysql2` (MariaDB 11.4). `mysql`, `pgnative`,
  CockroachDB, Redshift, SQLite, MSSQL and Oracle use the same Knex events but are untested; their
  engine label only selects SQL normalization and error classification (`engine` option). Knex 2
  is not supported. Instances cloned with `withUserParams()` share the instrumentation (each query is
  still recorded once).
- **Sequelize** (`@sqlorbit/sequelize`): supported from Sequelize 6.37.8 (`^6.37.8`, the only release in
  that range today; tested). 6.29.0–6.37.7 work (6.29.0 was tested before) but are outside the range:
  every one has a high-severity SQL injection advisory (GHSA-6457-6jrx-69cr) and those before 6.37.4 a
  critical one for Oracle (GHSA-v8fg-2rw7-q452). Sequelize 7 (`@sequelize/core`, still alpha) and 6.x
  before 6.29.0 are refused at setup. Records
  everything that goes through `sequelize.query()` (model operations, raw queries, query interface,
  `sync()`, Sequelize's own transaction statements), also with `logging: false` or `hooks: false`.
  Not recorded: statements Sequelize's connection managers send directly on a new connection. The
  mysql dialect's one-time `SELECT VERSION()` on an instance's first connection is recorded like any
  query (attributed to the request that triggered the connection). Duration covers Sequelize's
  `Query.run`: the driver round trip plus Sequelize's processing of that result (row formatting and
  model instances built inside `run`), not pool wait or hooks. Sequelize writes most values into the
  SQL text as escaped literals rather than bind parameters; they are removed by normalization, but
  with the mysql dialect a value containing a quote or backslash is backslash-escaped and the
  statement is stored only up to that value (the same rule as for mysql2's `query()`). Tested
  dialects: `postgres` (pg, PostgreSQL 17) and `mysql` (mysql2, against MariaDB 11.4); the
  `mariadb` dialect (mariadb driver), sqlite, mssql, db2, oracle and snowflake are untested.
- **MikroORM** (`@sqlorbit/mikro-orm`): MikroORM 6 from 6.6.14 and 7 from 7.0.14 (tested 6.6.14,
  6.6.17, 7.0.14 and 7.2.5). Earlier versions are not supported because of MikroORM's own security
  advisories (below); they work technically (6.0.1 and 7.0.1 pass the same suite). SQLOrbit only sees what MikroORM passes to its logger's
  `logQuery`, so:
  - **Error details**: MikroORM passes no error to the logger. A failed query is recorded as failed
    with category "unknown" and no code, errno or SQLSTATE; the dashboard cannot say whether it was
    a syntax error, a constraint violation or a lock timeout. The application still receives
    MikroORM's own exception, unchanged. *(tested)*
  - **Duration precision**: MikroORM's `took`, measured with `Date.now()`: whole milliseconds, so
    a sub-millisecond query is recorded as 0 ms and every value can be off by up to 1 ms; p50/p95 of
    fast queries are correspondingly coarse. *(tested)*
  - **Pool wait is included** (unlike every other adapter): outside a transaction MikroORM starts the
    clock before it acquires a pooled connection, so a fast query that waited for a free connection
    is recorded as slow. Inside a transaction the connection is already held. *(tested)*
  - **Transaction statements**: `begin`, `commit`, `rollback` and savepoints are logged without a
    duration (and only after they succeeded), so they are counted as `untimed` in `stats()` and not
    recorded; the queries inside a transaction are recorded, committed or rolled back. A slow or
    failed `COMMIT` is therefore invisible. *(tested)*
  - **Values in the SQL (MikroORM 6)**: MikroORM 6 logs the SQL with the parameter values written in
    as literals (MikroORM 7 logs placeholders). Normalization removes them like any literal; with the
    `mysql` and `mariadb` engines a string value containing a quote or backslash is backslash-escaped
    and the statement is stored only up to that value (see "Ambiguous quoting"). *(tested: no value
    stored)*
  - Not recorded: `em.stream()` (MikroORM 7), Kysely (`em.getKysely()`) or Knex (`em.getKnex()`)
    used directly, statements drivers send on a new connection, and any query whose `logQuery` call
    throws in the application's own logger. Recorded like any query: MikroORM's own housekeeping
    (the database-existence check — on MikroORM 6 during `MikroORM.init()`, outside any request —
    and MariaDB's `auto_increment_increment` lookup before the first insert).
  - The engine label (`postgresql`, `mysql`, `mariadb`, …) must be given: MikroORM does not tell the
    logger which driver it uses (for SQLite drivers pass `sqlite`: `better-sqlite` and `libsql` select
    the generic rules, see "Other SQLite engine labels"). Tested drivers: `@mikro-orm/postgresql` (PostgreSQL 17)
    and `@mikro-orm/mariadb` (MariaDB 11.4); `@mikro-orm/mysql`, sqlite, libsql and mssql are untested,
    and `@mikro-orm/mongodb` is not supported (not SQL). Only ORMs initialized with
    `so.loggerFactory` are recorded.
  - With the `mysql` or `mariadb` engine, `@sqlorbit/mysql2` cannot be attached to the same
    SQLOrbit (refused at setup, in either order). MikroORM 7 sends those queries through mysql2 and
    there is no per-query hand-off; MikroORM 6's mariadb driver uses the `mariadb` package, but the
    rule applies to it too. *(tested)*
  - MikroORM 7 is ESM-only and requires Node.js >= 22.17 (SQLOrbit itself allows 22.0). The SQLOrbit
    packages are CommonJS and are imported from ES modules by name. *(tested: installed example)*
    With `skipLibCheck: false`, `@mikro-orm/postgresql` 7's dependency `postgres-interval` needs
    `lib: ["esnext.temporal"]` (TypeScript 6) to type-check, with or without SQLOrbit.
  - Version floor and security: the floors exclude every published MikroORM advisory (checked
    2026-10-30 against the GitHub advisory database: GHSA-gwhv-j974-6fxm critical SQL injection and
    GHSA-qpfv-44f3-qqx6 prototype pollution, `@mikro-orm/core` < 6.6.10 / < 7.0.6;
    GHSA-cfw5-68c4-ffqp SQL injection, `@mikro-orm/knex` <= 6.6.13 / `@mikro-orm/sql` <= 7.0.13).
    npm does not enforce peer ranges strictly, so an application can still install an older
    MikroORM; SQLOrbit does not refuse it at runtime.
  - Remaining transitive driver risks (npm audit, 2026-10-30). These are MikroORM's pinned drivers,
    not SQLOrbit dependencies; SQLOrbit neither installs nor fixes them. Every MikroORM 6 release
    (through 6.6.18-dev.2) pins drivers with high-severity advisories for MySQL/MariaDB:
    `@mikro-orm/mariadb` pins `mariadb` 3.4.5 (4 high, 3 moderate: cleartext password to a MitM
    despite `ssl: true`, SQL injection in the text protocol and through SET expansion, memory
    disclosure; fixed in 3.4.7 / 3.5.4), and `@mikro-orm/mysql` pins `mysql2` 3.20.0 (1 high,
    GHSA-3f6p-5ww8-9rcr auth-plugin downgrade, fixed in 3.22.0). Overriding them with npm
    `overrides` is untested. `@mikro-orm/postgresql` 6.6.14 has no advisory. MikroORM 7.0.14 pins
    `mysql2` 3.22.3 (one moderate advisory, GHSA-rgwj-5xj2-c3m3, for `@mikro-orm/mysql` and
    `@mikro-orm/mariadb`), `kysely` 0.28.17 and `pg` 8.20.0 (none); MikroORM 7.2.5 had none on 2026-10-30.
    **Since 2026-12-21** every `mysql2` these versions pin (3.20.0, 3.22.3, and 3.24.5 in MikroORM 7.2.5) is also affected by
    GHSA-f763-mv98-7rv9 (high, SQL injection on servers with `NO_BACKSLASH_ESCAPES`; fixed in 3.25.0). `@mikro-orm/mariadb` 7
    installs `@mikro-orm/mysql` and with it that driver. SQLOrbit's own workspace overrides it with 3.27.0; the integration
    suite runs `@mikro-orm/mariadb` that way, and `@mikro-orm/mysql` itself is untested. Prisma's CLI (7.10.1) pins 3.24.4.
- **Prisma** (`@sqlorbit/prisma`): Prisma 6 from 6.16.0 and Prisma 7 (tested 6.16.0, 6.19.3, 7.0.0
  and 7.10.1), with a SQL driver adapter. SQLOrbit records what Prisma sends through the adapter's
  `queryRaw` / `executeRaw`: one SQL statement per call. The capability matrix is in README.md.
  - **Statements, not operations**: durations are per SQL statement. A Prisma operation can run
    several statements (relation loads, nested writes, upserts); Prisma's own work (query compilation,
    building results) is in no recorded duration, and there is no per-operation timing.
  - **Duration** is measured with `performance.now()` around the adapter call, so it includes the
    adapter's conversion of arguments and results and, for statements outside a transaction, **the wait
    for a pooled connection** (the pg and mariadb adapters acquire it inside the call). *(tested)*
  - **Not recorded**: `BEGIN` and `SET TRANSACTION ISOLATION LEVEL` (sent inside the adapter's
    `startTransaction()`; counted as `transactions` in `stats()`), savepoint statements, `COMMIT` /
    `ROLLBACK` of adapters that send them inside `commit()` / `rollback()` without declaring
    `usePhantomQuery` (the pg adapter sends them through `executeRaw`, the mariadb adapter declares
    `usePhantomQuery`: both are recorded), `executeScript` (migrations, `prisma db execute`), and
    anything Prisma does without a driver adapter. With `@sqlorbit/pg` on the adapter's pool, `BEGIN`
    is recorded by `@sqlorbit/pg`. *(tested)*
  - **Request attribution**: Prisma batches `findUnique` / `findUniqueOrThrow` and all operations in
    transactions through a loader dispatched from a `process.nextTick` callback scheduled by the first
    such operation of a turn, so a batch can run in another request's async context (tested: merged
    statements and statements of a different query shape are both dispatched from the first request's
    context). The query extension groups the operations that start in one batching window (two
    `nextTick` turns); a statement is attributed only if every operation of its window belongs to one
    request, otherwise it is recorded without a request and counted as `unattributed`. *(tested)*
    Consequences: operations of different requests that start in the same turn (for example
    `Promise.all` across requests, or requests resuming from one shared promise) lose their attribution
    although Prisma would not have mixed them; ordinary HTTP requests start in separate turns.
    Residual gap: an operation started from inside a `process.nextTick` callback that runs after
    SQLOrbit closes a window but before Prisma dispatches the same batch can be merged into a
    statement attributed to the window's single request. Statements on a transaction belong to the
    request that started it, whatever context they run in. Without the extension, statements take the
    async context they run in (counted as `unguarded`): batched statements can then be attributed to
    the wrong request.
  - **Prisma promises are lazy**: a query starts where its promise is first awaited (or `.then()` is
    called), so attribution follows that place, not the place the query was built.
  - **Prisma 6 with the default Rust engine**: the engine calls the adapter from native code without
    the caller's async context; statements are recorded without a request (no N+1 or endpoint
    analysis). Use `engineType = "client"` (requires 6.16.0; before it, the `queryCompiler` preview
    feature). *(tested)* Prisma without a driver adapter is not supported at all.
  - **Errors** are classified from `DriverAdapterError.cause.originalCode` (PostgreSQL SQLSTATE,
    MySQL/MariaDB and SQL Server error number). Adapter errors without a database code (connection,
    TLS, socket errors that the adapter maps to a kind) are recorded as "unknown". Prisma's own errors
    raised before a statement is sent (validation) are not statements and are not recorded.
  - **Engine label** from the adapter (`postgresql`, `mariadb` for `@prisma/adapter-mariadb`, `mysql`,
    `sqlite`, `sqlserver`); tested: `@prisma/adapter-pg` (PostgreSQL 17) and `@prisma/adapter-mariadb`
    (MariaDB 11.4). Neon, PlanetScale, libSQL, D1, better-sqlite3 and MSSQL adapters use the same
    interface and are untested. A MySQL adapter other than mariadb or PlanetScale may use mysql2 and
    refuses to run together with `@sqlorbit/mysql2` on one SQLOrbit.
  - **The adapter interface** (`SqlDriverAdapterFactory` from `@prisma/driver-adapter-utils`, which
    describes itself as internal) is what `new PrismaClient({ adapter })` accepts and what custom
    adapters implement; it changed between Prisma 5 and 6. SQLOrbit uses it structurally (no import).
    A future change would most likely stop recording rather than break queries, but that is not tested.
  - **Prisma 7 / Node**: Prisma 7 requires Node.js 22.12 or later. npm's `latest` tag for `prisma`
    currently points at a Prisma 8 release candidate; it is not supported.
  - **Dependencies of the application's Prisma install** (npm audit, 2026-10-30; not SQLOrbit
    dependencies): Prisma itself has no published advisory. `@prisma/adapter-mariadb` pins `mariadb`
    3.4.5 (4 high, 3 moderate advisories) in every release before 7.10.1, which pins 3.5.4.
    `@prisma/client` declares the `prisma` CLI as a peer dependency, so npm installs the CLI also
    in production installs; the application never loads it. The CLI's own tooling has advisories in
    older releases (6.x: `deepmerge-ts`; 6.16.0 also `effect`; 7.0.0: `hono`, `@hono/node-server`,
    `valibot`, `lodash`, `mysql2`, `deepmerge-ts`, `effect`); 7.10.1 has none. The CLI checks for
    updates and sends usage data unless `CHECKPOINT_DISABLE=1` is set (SQLOrbit's own scripts set it).
- **Drizzle ORM** (`@sqlorbit/drizzle`): `drizzle-orm` 0.45 from 0.45.2, and `1.0.0-rc.5` exactly
  (`^0.45.2 || 1.0.0-rc.5`; tested 0.45.2, 0.45.4, 1.0.0-rc.5), with the node-postgres, mysql2 or
  better-sqlite3 driver. Later release candidates, 1.0.0 and the branch builds Drizzle publishes as
  `1.0.0-rc.N-<hash>` are not supported until tested: a caret range on a pre-release would admit those
  builds, because `rc.2-<hash>` sorts after `rc.5` in semver.
  The capability matrix is in README.md.
  - **Recorded at the driver, not by Drizzle.** Drizzle's `logger` is called before a statement runs
    and reports no completion, duration or failure; it is not used. `instrumentDrizzle()` reads the
    database's `$client` and attaches `@sqlorbit/pg` (to that pool or client) or
    `@sqlorbit/mysql2`, or times the better-sqlite3 `Database`'s statements. Everything those
    adapters do not record is not recorded for Drizzle either (see **pg** and **mysql2** above):
    in particular, **mysql2 recording is process-wide** (every mysql2 connection, not only Drizzle's;
    use `filter`) and its interpolated `query()` SQL is stored only up to an ambiguous value.
    *(tested)*
  - **Durations are SQL statements at the driver**: pg from `client.query` to its result, mysql2 from
    its tracing events, both without pool wait *(tested)* and without Drizzle's result mapping;
    better-sqlite3 the synchronous `run` / `get` / `all` call, without compiling the statement
    (`prepare`). A statement that fails to compile (syntax error, missing table) is recorded as a
    failure with its compile time. *(tested)*
  - **better-sqlite3**: `prepare` is replaced on the one `Database` instance (restored on dispose when
    nothing replaced it since) and its statements are returned inside a `Proxy`. Not recorded:
    statements prepared before `instrumentDrizzle()` (prepared queries built earlier with
    `.prepare()`) until prepared again, `iterate()` (counted), `exec()`, `pragma()`, and the
    `BEGIN` / `COMMIT` / `ROLLBACK` of transactions, which better-sqlite3 prepares internally;
    Drizzle's savepoints for nested transactions are recorded. `SQLITE_ERROR` is used by SQLite for
    syntax errors and missing tables alike and stays "unknown". *(tested)*
  - **SQLite normalization** (every adapter with the `sqlite` engine label): see "SQLite
    double-quoted tokens" under "Analysis limits".
  - **Drizzle's queries are lazy**: a query object runs where it is awaited or `.execute()`d, and is
    attributed to the request active there. *(tested)*
  - **Not supported (refused with an error that names the driver)**: every other Drizzle driver
    (postgres.js, Neon HTTP / serverless, Vercel Postgres, PGlite, libSQL / Turso, D1, Bun SQL and
    SQLite, Expo and op-sqlite, sql.js, `node:sqlite`, PlanetScale and TiDB serverless, AWS Data API,
    Gel, SingleStore, MSSQL, CockroachDB, the proxy drivers), and databases created with
    `withReplicas()` (instrument `$primary` and each of `$replicas`). A Drizzle cache hit sends no
    statement and records nothing. Untested: mysql2 streaming (`.iterator()`), Drizzle's migrator,
    `pg-native`, MySQL server in GitHub-hosted CI (since 2026-11 the suite runs on MySQL 8.0 and 8.4 on the
    self-hosted runner only; see **Versions verified**), Drizzle 1.0 relational queries on MariaDB (Drizzle 0.45
    needs `mode: 'planetscale'` there: MariaDB has no `LATERAL` joins).
  - **Sharing**: Drizzle databases on the same pool, connection or `Database` share one driver
    instrumentation per SQLOrbit (each statement once). A `@sqlorbit/pg` or `@sqlorbit/mysql2` the
    application attaches itself, before or after, is shared: Drizzle and the application each hold it,
    and it stays until both released it (or `close()`), so disposing either leaves the other recording
    (fixed in the cross-adapter verification; before, one side's dispose removed it for both). The
    options of whichever was attached first apply. With `@sqlorbit/mikro-orm` (MySQL/MariaDB) or
    a mysql2-based Prisma adapter on the same SQLOrbit, the mysql2 driver is refused at setup.
    *(tested)*
  - **Versions**: `drizzle-orm` 0.45.0 and 0.45.1 and 1.0 betas before beta.20 have a high-severity SQL
    injection advisory (GHSA-gpj5-g38j-94v9) and are outside the supported range. 1.0 is a release
    candidate; its API differs (`drizzle({ client })` only, `defineRelations`); SQLOrbit uses only
    `$client` and Drizzle's entity kind (`NodePgDatabase`, `MySql2Database`, `BetterSQLite3Database`),
    which are the same in both but not a documented contract: if Drizzle renamed them, setup would be
    refused (fail closed) rather than record wrongly. Only 1.0.0-rc.5 is tested and supported.
  - **Dependencies of the application's install** (npm audit, 2026-10-30; not SQLOrbit dependencies):
    `drizzle-orm` 0.45.2+ and `pg` have none. better-sqlite3 12.x downloads its binary at install
    time through `prebuild-install` (deprecated; its `tar-fs` resolves to 2.1.5, after the
    tar-fs fixes); 13.x ships its binaries in the package.
- **Kysely** (`@sqlorbit/kysely`): Kysely 0.28 from 0.28.17 and 0.29 (tested 0.28.17, 0.29.0, 0.29.6, 0.29.7)
  with `PostgresDialect`, `MysqlDialect` and `SqliteDialect`. Only Kysely instances created with a
  dialect from `so.dialect()` are recorded. The capability matrix is in README.md.
  - **Timing** is `performance.now()` around `DatabaseConnection.executeQuery()` on an acquired
    connection: the driver round trip plus Kysely's small result shaping, without pool wait (or, for
    SQLite, Kysely's single-connection queue) *(tested)*, without compiling the query and without
    plugins' `transformResult`.
  - **Streams** are recorded once when the stream ends, fails, or the consumer stops early
    (`break`); the duration runs from the first read and includes the time the application spends
    between chunks. A stream that is never read sends nothing and records nothing. *(tested)*
  - **Cancellation** (Kysely 0.29 `signal`): the caller's promise rejects when the signal fires, but
    the statement is recorded when the driver call settles. With `inflightQueryAbortStrategy: 'cancel
    query'` on PostgreSQL it fails with `57014` ("timeout") *(tested)*; with the default `'ignore
    query'` it runs to completion and is recorded as such. Kysely's cancellation helpers (`select
    pg_backend_pid()`, `select connection_id()`, `pg_cancel_backend` / `kill query` on a control
    connection) are not sent through `executeQuery` of an instrumented connection and are not
    recorded by this adapter (`@sqlorbit/pg` / `@sqlorbit/mysql2` record those that go through
    instrumented pools). MySQL and SQLite cancellation is untested.
  - **Not recorded**: Kysely instances created with `new Kysely({ executor })`, statements a driver
    sends without `executeQuery` (e.g. `MssqlDialect`'s transaction control; MSSQL is refused anyway),
    and anything after `so.dispose()` / `sqlOrbit.close()`. Refused at setup: objects that are not a
    dialect, dialects whose adapter is not Kysely's PostgreSQL, MySQL or SQLite adapter (MSSQL,
    unknown adapters), and a dialect `so.dialect()` already returned for the same SQLOrbit.
    Third-party dialects on those adapters are accepted but untested.
  - **Request attribution** comes from the async context of the `execute()` call; queries are built
    lazily and run where they are executed. Concurrent requests on a 2-connection pool are kept
    apart *(tested)*.
  - **Sharing**: a statement is offered to driver adapters on the same SQLOrbit; `@sqlorbit/pg` (on
    the same pool), `@sqlorbit/mysql2` and `@sqlorbit/drizzle`'s better-sqlite3 recorder (on the
    same `Database`) take it and record it once (mysql2 then stores Kysely's placeholder SQL instead
    of mysql2's interpolated text). Streams through pg-cursor or `iterate()` stay Kysely's. If an
    offer is not matched, the statement is recorded twice, never lost. *(tested)*
  - **SQLite**: the double-quoted identifiers Kysely emits appear as `?` in select lists and
    conditions (`SELECT ? FROM "item" WHERE ? = ?`); see "SQLite double-quoted tokens" below.
  - **Proxies**: the dialect, its drivers and their connections are handed to Kysely inside
    `Proxy` objects that call every other method on the real object; a future Kysely driver that
    relied on the identity of its connection objects in a new way could behave differently. Tested
    with 0.28.17, 0.29.0, 0.29.6 and 0.29.7 (0.29.3 and 0.29.4 by hand).
  - **Query cancellation before Kysely 0.29.4** (a Kysely bug, not SQLOrbit's): with
    `inflightQueryAbortStrategy: 'cancel query'`, Kysely 0.29.0–0.29.3 open the cancel connection without
    the pool's password, so on a password-protected PostgreSQL the cancel fails: Kysely rejects at once,
    the server runs the statement to the end, and SQLOrbit records it then, as completed, with its full
    duration (tested). From 0.29.4 the cancel reaches the server and the statement is recorded as
    failed with category `timeout` (SQLSTATE 57014): there is no separate cancellation category, so a cancelled statement and a timed-out one share it.
  - **Module format**: Kysely 0.29 is published as an ES module only; CommonJS applications load it
    with `require()` from Node.js 22.12 (`ERR_REQUIRE_ESM` before, tested on 22.0.0). Kysely 0.30
    (beta) is not supported.
- **Double instrumentation across adapters** is not detected for TypeORM: attaching `instrumentPg`
  to the pool TypeORM uses, or `instrumentMysql2` in an app that also uses the TypeORM subscriber,
  records each query twice. Use one adapter per connection path. (Registering the TypeORM subscriber
  twice is detected and harmless.) The same applies to **MikroORM on PostgreSQL** with
  `instrumentPg` on MikroORM's own pool: MikroORM claims only the MySQL/MariaDB path, so that
  combination records each query twice and is not detected (an application pool next to MikroORM's
  is fine). **Knex with `@sqlorbit/pg` or `@sqlorbit/mysql2`** on the same
  connections and the same SQLOrbit is handled: the driver adapter records each Knex query once
  (with Knex's placeholder SQL for mysql2, so the interpolation limit above does not apply) and the
  Knex adapter skips it. This relies on Knex passing its `bindings` array object to the driver in the
  same synchronous call, which both tested dialects do; where it does not, queries are recorded
  twice, never lost. With different SQLOrbit instances each records its own copy. **Sequelize with `@sqlorbit/pg`
  or `@sqlorbit/mysql2`** is handled the same way: bind-parameter queries by the array, queries
  without bind parameters by their exact SQL text in the same synchronous call (the offer is
  withdrawn as soon as Sequelize's driver call returns, so an unrelated query with the same text
  cannot take it; before that fix, Sequelize's statement could go unrecorded when its connections
  were not instrumented). If Sequelize rewrites
  the SQL before the driver call (postgres `prependSearchPath`, `minifyAliases`) and the query has
  no bind parameters, it is recorded twice.
- **Several adapters on one SQLOrbit** (verified with real PostgreSQL, MariaDB and SQLite in
  `tests/integration/cross-adapter.test.ts`: Knex, Sequelize, Kysely, Drizzle and Prisma with pg;
  Knex, Sequelize, Kysely and Drizzle with mysql2; Prisma's MariaDB adapter next to mysql2; Kysely
  and Drizzle on one better-sqlite3 `Database`; six adapters behind one HTTP server). Every
  statement is recorded once, for its own request, with 12 concurrent requests on 2-connection pools
  and unrelated queries with identical SQL; disposing any adapter leaves the others recording, and a
  builder whose driver adapter is disposed records its queries itself again. Remaining limits:
  - Statements still in flight when `close()` runs are not recorded (their results are unchanged).
  - Prisma: operations of several requests that start in the same event-loop turn are recorded
    without a request (see the Prisma entry). With 12 requests started in one turn, every Prisma
    statement was unattributed; the same requests started in separate turns were all attributed
    exactly. Never attributed to the wrong request *(tested)*.
  - Request scopes are per SQLOrbit instance: a request opened on one instance is invisible to
    another (its queries are recorded there without a request).
  - The request scope must be active where a query is *executed*. Knex, Kysely, Drizzle and Prisma
    queries are lazy: returning an un-awaited query builder out of `context.run()` /
    `trackRequest()` runs it outside the scope, without a request.
  - `@sqlorbit/pg` takes a hand-off offer before calling `client.query`; if that call throws
    synchronously (pg only does so for a null query or a non-function callback, which no supported
    builder sends) the statement is not recorded.
- **Connection-pool wait time is excluded** for all adapters except MikroORM and Prisma (see above; Drizzle records through pg and mysql2, so it is excluded there too; Kysely times an acquired connection): TypeORM fires `beforeQuery`, pg's
  `client.query` is called, Knex emits `query`, Sequelize runs `beforeQuery` and mysql2 publishes its
  query event only after a connection has been acquired, so a query that waited 2 s for a free connection appears fast. Slow *requests*
  with fast queries can hint at pool exhaustion; SQLOrbit does not measure it directly.
- **Duration** is measured in the application around the driver call. It includes network latency
  and time queued behind other commands on the same connection, and is affected by load, locks and
  GC pauses. It is not server execution time.
- **HTTP integrations**: plain `node:http`, Express 5 and Fastify 5 (through `@sqlorbit/http`) and
  NestJS 10 (from 10.4.17) and 11 on the Express platform are tested. Other servers built on `node:http` (Koa, Hapi, NestJS
  with the Fastify adapter) should work through the raw request/response but are untested. GraphQL
  resolvers are not attributed per field.
- **Route templates** come from Express's `req.route` at response time, or from `setRoute()` /
  the `route` option for other frameworks (the Fastify recipe uses `request.routeOptions.url`). Requests that never match
  a route (middleware-terminated requests) keep their first path segment only when a route
  template the application reported declared it (`/reset-password/…`); any other segment becomes
  `:param` (`/:param`, `/:param/…`), so unmatched paths under unknown prefixes share one row. Plain
  `node:http` without `setRoute()` reports no templates, so all its requests group under `/:param`. NestJS 11
  reports its own 404 handler as `/{*path}`, NestJS 10 as `/*`.
- **Error messages**: the database's own message text is not stored, only a category, a fixed description and
  the code, errno and SQLSTATE when each is a known value (SECURITY.md, "Errors"). Details such as which key was
  duplicated or which table is missing are not shown. Codes SQLOrbit does not list (custom SQLSTATEs, an
  invented `SIGNAL` error number, a fake driver's `EFAKE`, MySQL error numbers outside its table) are left out.
- **Ambiguous quoting**: SQL with a backslash before a closing quote (`'C:\'`) can be read two ways
  depending on server settings. SQLOrbit then shows the statement only up to that literal.

## Analysis limits

- **SQLite double-quoted tokens.** SQLite builds with double-quoted string literals enabled
  (`SQLITE_DQS`, SQLite's own default; the npm `sqlite3` package 6.0.1 has it, better-sqlite3 and
  `node:sqlite` disable it) run `WHERE email = "a@example.com"` with the token as a *string value*.
  For the `sqlite` engine SQLOrbit therefore keeps a double-quoted token only where SQLite's grammar
  accepts a name and never an expression (qualified names `"t"."c"`, FROM / JOIN items and their
  aliases, names after AS, INTO, UPDATE, TABLE, INDEX, VIEW, TRIGGER, REFERENCES, CONSTRAINT and IF
  [NOT] EXISTS, an UPDATE's SET targets, CTE names, and the names of these lists: `INSERT [OR …]
  INTO t (…)` where INSERT starts a statement, `CREATE TABLE t (…)`,
  `REFERENCES t (…)` in a CREATE TABLE body or ALTER TABLE, a table constraint's `PRIMARY KEY
  (…)` / `FOREIGN KEY (…)` inside a CREATE TABLE body (after a comma, or without one once table
  constraints have started), and a join's `USING (…)` after a JOIN or `,`); the fallback to a
  string does not happen there (checked against `sqlite3` 6.0.1 and `node:sqlite` 3.51.3). The
  table or alias before such a list may be a keyword SQLite does not reserve (`INSERT INTO key
  ("a")`, `JOIN u AS key USING ("id")`, a table or column named `if`). Besides double-quoted names a
  list may hold what SQLite accepts there: `'…'` names (`USING ('a', "b")`), `COLLATE 'nocase'`,
  ASC / DESC and, in a PRIMARY KEY, AUTOINCREMENT.
  In every other position (select lists, WHERE, ORDER BY, GROUP BY, VALUES, RETURNING, function
  arguments, ON CONFLICT targets, DDL expressions) the token is replaced by `?`, as a literal. A
  function named `key`, `using` or `if` is a call, not a list: `SELECT key("x")` becomes `SELECT
  KEY(?)` (independent review finding SRC-01). A list keeps its names only while it is well formed:
  a list that holds anything else (a nested group, a value, a query word), is not closed, or is cut
  by `;` gives its names back as `?`, together with those of the lists nested in it and those the
  other keep rules found inside it. A CREATE TABLE body is malformed when it holds a query word, an
  operator (a DEFAULT's sign excepted), a number or parameter as an element, or a column definition
  after a table constraint. Statements SQLite rejects therefore keep no double-quoted values through
  a list (SRC-01 follow-up and stabilization: SRC-01-R, F2 to F5). Remaining: an element holding
  two values in a row (`CREATE TABLE c (a DEFAULT 1 2, "x")`) keeps the next name; the keep rules
  outside any list (FROM items, names after AS, qualified names) apply to statements SQLite rejects
  as well; and a statement cut by `maxInputLength` inside a list or CREATE TABLE body loses that
  body's names (its fingerprint changes; nothing is kept).
  Consequence: unqualified double-quoted column names in those positions appear as `?`
  (`SELECT ?, ? FROM "items" WHERE ? = ?`), so two queries that differ only in such a column share a
  fingerprint; table names, qualified columns and statement shape still separate them. Backticks
  and `[…]` are names in SQLite and are kept, outside the value positions listed below. A name that is itself a secret in a
  syntactically valid name position is kept by the normalizer even when SQLite rejects the statement for a
  missing column (`"t"."hunter2"`, `PRIMARY KEY ("hunter2")` for an undeclared column), as for PostgreSQL
  identifiers; a statement recorded as failed is not shown at all (see "Failed statements"). `CAST(x AS "name")`
  keeps the type name.
  None of the name rules applies to commands whose operands are expressions SQLite evaluates without a table
  (independent review findings C3, C4). Their operands are replaced whole, whatever they hold and whether SQLite
  accepts the statement or not (failed-query confidentiality, layer 1): everything after `VACUUM [schema] INTO` up
  to the end of the statement is one `?` (bare, `[…]`, `` `…` `` and double-quoted operands, expressions, function
  calls); in `ATTACH` and `DETACH` each operand is one `?`, and only `ATTACH` / `DETACH`, `DATABASE` after the
  command, `AS` and `KEY` in their structural positions remain. KEY starts the KEY clause wherever the schema
  expression is complete, including after a collation name that is also an operator (`AS 'a' COLLATE like KEY count`
  is `ATTACH ? AS ? KEY ?`, N1); after an incomplete one it belongs to the schema operand
  (`ATTACH 'f' AS 'a' LIKE KEY count` is `ATTACH ? AS ?`). Attaches therefore share a handful of fingerprints
  (`ATTACH ? AS ?`, `ATTACH ? AS ? KEY ?`, `ATTACH DATABASE ? AS ?`, `DETACH ?`, …) whatever their file, schema and
  key expressions. The `VACUUM` schema name (`main`, `temp`, an attached schema) is a name and is kept. Remaining:
  in a malformed ATTACH whose failure is not reported (see "Failed statements", L-5), whether the words `AS`, `KEY`
  or `DATABASE` stood at those positions is visible (L-7).
  *(tested)*
- **Statements withheld by the statement policy (SRC-01).** The policy recognizes DML by its statement head, and literal redaction still applies.
  For forms covered by the [clause grammar](packages/core/src/sql/clause-grammar.ts), an unlisted clause or option withholds the statement. Withheld statements show a fixed label such as `CREATE FUNCTION /* statement withheld: not a recognized form */`. Withheld on every dialect:
  routines, triggers, events, creating and altering roles and users, grants, servers, foreign objects, aggregates, collations, operators, text search objects, base and composite types, `SIGNAL`, compound statements, table options and clauses no form lists (`SECONDARY_ENGINE`, `TABLESPACE`, MariaDB custom options, subpartitions), and anything else no list knows.
  - **What you lose.** The statement's text, including its object names. Withheld statements of one kind, preceded by the same kept text, share one row and one fingerprint, marked `structureWithheld` and shown with a `text withheld` chip, so its count, timings and slow-query warning describe the kind and not one statement. A label takes the rest of the input with it: `CREATE ROLE a; SELECT 1` shows no SELECT. Recognized statements before the label stay, with their literals redacted, and are part of the fingerprint: `SELECT 1 FROM t; CREATE ROLE a` shows `SELECT ? FROM t; CREATE ROLE /* statement withheld: not a recognized form */`, in a row apart from `CREATE ROLE a` alone.
  - **What still works.** Timing, counts, slow-query detection, request attribution and statement type. The N+1 and repeated-query heuristics do not read these rows.
  - **`ignoreQueries`** matches the normalized SQL, so a pattern on the text of a withheld statement no longer matches it. It matches the label.
  - **Executable comments (MariaDB, MySQL).** A `/*!…*/` or `/*M!…*/` before a statement's head, holding `;`, or holding more than modifier words with visible tokens after it withholds the statement. **mysqldump output is largely withheld for this reason.** `SELECT /*!40001 SQL_NO_CACHE */ a` stays readable, and a comment after the last visible token is dropped. A quote in such a comment still redacts the rest, and the row counts as withheld.
  - **Also reduced in kept statements.** In PostgreSQL storage parameters a word after `=` is `?`. In MariaDB and MySQL a table option keeps a word only from a closed set (`ENGINE = InnoDB`); other values must be literals, or the statement is withheld. `LOAD DATA` keeps its text up to the table name. SQLite column types outside a closed list withhold the statement.
  - **At raised `maxInputLength`.** At most 100,000 tokens are made from one input, those in executable comments included. Beyond that it counts as truncated.
- **Conditional DDL shows only its name (SRC-01, R-3).** Under `IF NOT EXISTS` or `IF EXISTS` the engine may skip everything it would have checked and still report success, so a bare word there was checked by no one. Whatever follows the name is one `?`: `CREATE TABLE IF NOT EXISTS t ?`, `ALTER TABLE t ADD COLUMN IF NOT EXISTS a ?`. `DROP TABLE IF EXISTS t CASCADE` keeps its closed word. **You lose** the column list of those statements in the dashboard. One held in an executable comment (`CREATE TABLE /*!IF NOT EXISTS*/ t …`) withholds the statement. A column's own `REFERENCES` on MariaDB and MySQL, which both parse and ignore, withholds it too. *(tested on PostgreSQL 17, MariaDB 10.11 and 11.4, MySQL 8.0 and 8.4, SQLite 3.51.3, with the skip branch taken)*
- **Confidentiality is assessed for a narrow scope only.** SQLOrbit removes values and comments and withholds what it cannot read safely on every connection. For 0.1.0-alpha.2, whether that works is assessed only for `utf8mb4` connections to four image builds of MariaDB 10.11.19 and 11.4.13 and MySQL 8.0.46 and 8.4.13, in the listed SQL modes, through `@sqlorbit/mysql2` with mysql2 3.27.0. The builds, for linux/amd64, are `mariadb@sha256:0d0945c57f75b3a3b9ebe71aedaaad005fa5305054e8fca3d2e42a8c92b43b5e` (MariaDB 10.11.19), `mariadb@sha256:d1891ede5a559f1086f55053bb8cc1569b0298338c4d72d71725a7f74f6ba620` (MariaDB 11.4.13), `mysql@sha256:7dcddc01f13bab2f15cde676d44d01f61fc9f99fe7785e86196dfc07d358ae2b` (MySQL 8.0.46), `mysql@sha256:76f0358884cb92d9a086d24e5671c38048d3fef40f2588703d73eb55392d6b69` (MySQL 8.4.13). For any other client character set, server version or build, SQL mode, driver version or adapter on these servers it is **not established**. A wider claim, for every client character set, was assessed several times and stayed inconclusive; the scope was narrowed after that. **What to do there:** use `capture: "restricted"`, which keeps no SQL text. On PostgreSQL and SQLite the assessment covers exactly PostgreSQL 17.11 with `pg` 8.23.1, and SQLite 3.53.2 through `better-sqlite3` 12.11.1. For any other version or driver of these two it is not established either, and the advice is the same. The exact scope is in [SECURITY.md](SECURITY.md#sql-confidentiality-protections-and-assurance).
- **MariaDB and MySQL statements are read up to their first non-ASCII character, always (SRC-01, R-1 and K-1).** SQLOrbit reads characters; the server reads the bytes a driver made of them, in a client character set SQLOrbit cannot see, and that can change during a connection's life in ways no statement shows. Reading past a non-ASCII character without knowing the encoding is what let comment text and string literals reach the dashboard on non-UTF-8 connections, so it is not done, on any connection. This is about the normalization, which makes the text that is kept and shown. While recording is active, the TypeORM integration also reads the whole text, to pair a completion with its start, and keeps only a hash and lengths of it.
  - **What you see.** `SELECT a FROM t WHERE b = 'café' AND c = 1` shows `SELECT a FROM t WHERE b = ? /* rest redacted: encoding not verified */`. The row is marked `text withheld`, and the dashboard says why.
  - **What you lose on such statements.** The rest of their text; separate rows for statements that differ only after the character (they share one); and the N+1 and repeated-query findings. **What still works.** Counts, timing, slow-query detection, error categories, request attribution and statement type. Statements in ASCII lose nothing, on any connection, apart from this: a SET statement that contains `[ \ ] ^ { } ~` is recorded as `SET ?`, whatever the connection's character set, and so is a SET statement in which reading stops. A statement with a `--` directly followed by DEL (0x7F) is read up to that `--` only, because eight client character sets read no comment there. A statement in which the name of a user variable is directly followed by a `` ` `` or an `@` is read up to that variable only, because swe7 reads both as part of the name: `` SELECT @a`total` `` and `` SELECT @a|`b` `` show `SELECT /* rest redacted: ambiguous quoting */`. A space before the `` ` `` avoids it: `` SELECT @a `total` `` is shown as before. **You lose** the text after these places, and the variable names and the shape of such statements, which are rare. On a swe7 connection, other statements with those characters can be displayed and grouped differently from the server's reading (see SECURITY.md).
  - **Who loses the most.** Values written into the SQL text. mysql2's `query()` interpolates its values before SQLOrbit sees the statement, and so do ORMs that call it: one non-ASCII value cuts the statement there. In a measured ORM-style workload, every statement with an accented, CJK or emoji value was cut, about a third of its text was withheld, and 14 statement shapes became 12. Server-side prepared statements (`execute()`) keep values out of the SQL text and lose nothing (SRC-01_K1_REMEDIATION.md).
  - **No way to restore it (removed, K-1).** The `mysqlClientEncoding` option, `declareMysqlClientEncoding()` and `verifyMysql2ClientEncoding()` used to declare UTF-8 for the whole process. A declaration could not see later changes (a prepared statement, `EXECUTE IMMEDIATE` and compound blocks on MariaDB, stored routines, `init_connect`), so it could become wrong unseen. **Breaking change:** each now throws `SQLOrbitConfigError` with what to do; the function sends no query. Remove them; nothing replaces them. SQLOrbit never changes a connection's settings.
  - **SQL modes.** See the next item.
  - **Other engines.** SQLite is not affected: it takes UTF-8 in process. On PostgreSQL `pg` always sends UTF-8, and its reading of the bytes did not differ under any of 16 client encodings tried with the server's default settings. With `backslash_quote = on` and a client-only encoding, a same-model review of an earlier commit found an `E'…'` string that this code and the server read differently (X-3). Now a backslash after a non-ASCII character in any PostgreSQL literal ends what is read, whatever the settings: `SELECT E'Ł\\' AS a, 'x' AS b` shows `SELECT ? /* rest redacted: ambiguous quoting */`. **You lose** the rest of such statements, which are rare: pg sends values as parameters. The review's case was not run again on a server for this change; the default-settings case was. *(tested live on MariaDB 10.11 and 11.4, MySQL 8.0 and 8.4, PostgreSQL 17, through the real mysql2 adapter)*
- **`sql_mode` is not read on MariaDB and MySQL, and no mode is assumed (SRC-01, X-1).** A server-wide default or `init_connect` shows in no statement, and SQLOrbit never queries or changes a connection's settings. So the reading has to hold in every mode. `NO_BACKSLASH_ESCAPES` and `ANSI_QUOTES` need no setting: quoting that depends on them redacts the rest. MariaDB's `MSSQL` mode reads `[…]` as a quoted identifier, and a quote inside one used to invert the reading of every later quote, so nothing after a `[` outside a literal is read.
  - **What you see.** `INSERT INTO people ([Owner's Name], api_key) VALUES (…)` shows `INSERT INTO people ( /* rest redacted: ambiguous quoting */`. The row is marked `text withheld`.
  - **What you lose on such statements.** The rest of their text, a fingerprint per statement shape (statements with the same text before the `[` share a row), and the N+1 and repeated-query findings. **What still works.** Counts, timing, slow-query detection, request attribution and statement type.
  - **Who it costs.** Only MariaDB connections in `MSSQL` mode that write brackets. In every other mode, and on MySQL in every mode, the server rejects a `[` outside a literal, so a statement holding one is already withheld as failed. Identifiers in backticks keep their text in `MSSQL` mode, so an application that needs the diagnostics can use those.
  - **The check on a new server version.** The live test fails if MariaDB lists a `sql_mode` flag it was not read for. MySQL has no such list, so a new flag there would go unnoticed by the test. *(tested live on MariaDB 10.11 and 11.4, MySQL 8.0 and 8.4, every flag, through the real mysql2 adapter; also on MariaDB 10.6.28 and 11.8.9, which CI does not run. See SRC-01_X1-X2_REMEDIATION.md)*
- **Unsupported engines (SRC-01, N-4).** Supported: `mysql`, `mariadb`, `postgres`, `postgresql`, and the SQLite labels. **SQL Server is outside the initial release's scope**, as are Oracle, Redshift, DB2, Snowflake, CockroachDB, Aurora, TiDB and any other label. Adapters still accept and record them.
  - **Lost:** all SQL text, the statement type (`OTHER`), and the N+1 and repeated-query findings. All statements share one row, so a slow-query warning describes the engine and not a statement.
  - **Kept:** query counts, timing, slow-query detection on that row, error categories, parameter counts and request attribution.
  - **Adapter defaults (SRC-01, X-5).** `@sqlorbit/pg` labels every server `postgres`, and `@sqlorbit/mysql2` labels it `mysql`, unless told otherwise. Neither can see which server answers, and SQLOrbit sends no query to find out. **Label a wire-compatible server as itself** (`engine: 'cockroachdb'`, `'redshift'`, `'tidb'`, `'vitess'` …): its statements are then withheld whole. Left at the default, they are read with rules verified only on PostgreSQL or MySQL and MariaDB. Knex detects CockroachDB by itself; the other adapters take the label they are given. *(contract tests; no such server was run)*
  - **Override:** `engine: 'postgres'`, `'mysql'` or `'sqlite'` selects that dialect's rules. On SQL Server that leaks: `INSERT t EXEC p word` keeps its text under them, confirmed on a real server. *(tested on SQL Server 2022 through Knex, Sequelize and TypeORM)*
- **Text in name positions (SRC-01, N-8).** A value written where the engine reads a name is kept: table, column, alias, constraint, index, view, channel, cursor, savepoint, prepared-statement, `PRAGMA` and module names, names after `IF [NOT] EXISTS` and `DROP … IF EXISTS`, MariaDB and MySQL user variables (`@word`), JSON_TABLE and XMLTABLE column names, and bare words in a SQLite view's query, which SQLite does not resolve when the view is created. **Some of these no server checks, so a server accepting the statement says nothing about them:** a `REFERENCES` target on SQLite always, and on MariaDB and MySQL under `foreign_key_checks = 0` or MyISAM; `CHECK`, `OPTIMIZE`, `REPAIR` and `ANALYZE TABLE word`, which report a missing table as a result row; constraint, index and partition names; `NOTIFY` and `LISTEN` channels. SQLite column types and `CAST` type names outside a closed list, MariaDB `TABLESPACE`, the word in an ODBC escape (`{word 1}`), SQL/XML names (`xmlelement(name word)`, however spelled, `U&"…"` included: X-2), a setting's name under `RESET` and `ALTER … RESET`, every name in a storage-parameter list under `ALTER TABLE | INDEX | VIEW | MATERIALIZED VIEW … RESET (…)` and `ALTER TABLE … ALTER COLUMN … RESET (…)` (the server removes a parameter the relation holds and ignores any other name; F-1 of the fresh assessment of an earlier development commit), SQLite pragma names outside SQLite's own list, and SQLite collations other than `BINARY`, `NOCASE` and `RTRIM` are not kept (X-4: PostgreSQL accepts `RESET app.word` for any word, SQLite ignores an unknown pragma, and resolves a collation only where it is used). **You lose** the setting's name in `RESET` rows (`RESET ?.?`; `RESET ALL`, `RESET TIME ZONE` and `RESET SESSION AUTHORIZATION` stay), the names in a storage-parameter `RESET` list (`ALTER TABLE t RESET (?)`; `SET (fillfactor = ?)` keeps its name, which the server checks), the names of an extension's pragmas such as SQLCipher's, and the names of collations the application registers. MariaDB and MySQL `ALTER TABLE t ORDER BY word`, which the review listed with these, keeps its name: all four servers reject an unknown column there on InnoDB. Assessed separately from N-1 to N-7 in SRC-01_N1-N7_REMEDIATION.md, section 8. *(tested)*
- **An unquoted `TRUE`, `FALSE` or `NULL` is `?` everywhere, on every engine, with no exception.** Some drivers and ORMs write a Boolean or `null` parameter into the SQL text as that word, and SQLOrbit cannot tell it from one the application wrote: `a IS ?` with `null` is sent as `a IS NULL`. It does not try to tell a value from a part of the statement either, because that once kept a value (`CREATE TABLE t AS VALUES (NOT NULL)`). So table definitions are harder to read: `b INT NOT NULL` shows as `b INT NOT ?`, `b INT NULL` as `b INT ?`, `ON DELETE SET NULL` as `ON DELETE SET ?`. `\N` outside quotes, which MariaDB and MySQL before 8.0 read as `NULL`, is `?` too. **You lose** the difference between statements that differ only in such a word: `a IS NULL` and `a IS TRUE` are both `a IS ?`, and share a row and a fingerprint (`a IS NOT ?` stays apart). An unquoted name spelled `true`, `false` or `null` is `?` too, also after a `.`: `t.true` shows as `t.?`. A quoted name stays, and so does a longer word that contains one (`is_null`, `ISNULL`, `@null`). An `ignoreQueries` pattern that contains one of the three words no longer matches. **Not hidden:** an ORM that writes another statement for `null` (Sequelize: `a IS NULL` instead of `a = 1`) still has two rows, `a IS ?` and `a = ?`. *(tested on MariaDB, MySQL, PostgreSQL and SQLite)*
- **SQLite words read as values (SRC-01-D1, D2).** SQLite stores a word after a column's `DEFAULT` as a string, bare or
  written `[…]` or `` `…` ``, so it is `?`. `CURRENT_TIME`, `CURRENT_DATE` and `CURRENT_TIMESTAMP` stay, as do
  `INSERT … DEFAULT VALUES` and `ON DELETE SET DEFAULT`. A `PRAGMA` value is `?` too, unless it is a word of that pragma's own settings
  (`PRAGMA journal_mode = WAL`; `PRAGMA key = full` shows `?`, measured on SQLCipher 4.4.2) or the object name of a schema
  pragma (`PRAGMA table_info(users)`; a name, so kept whatever it spells). A function named in a parenthesized default (`DEFAULT (word())`) keeps its name
  like any function: SQLite resolves it only when a row is inserted, as it resolves a view's words only when the view is read (fresh assessment of an earlier development commit, F-1). A `RAISE` message is `?`: older SQLite builds read a word there
  as the message, and a trigger is withheld whole. All arguments of a virtual table module, built in or not, are one `?`, up to the `)` that closes them, `;` included (F-3): `USING fts5(x, content=y)` shows `fts5(?)`, so a built-in module's column names are lost too. The module's name stays. **Not covered:** SQLite's `MATCH word`, which it accepts and ignores. Statements differing only in such a word share a fingerprint. *(tested on
  `node:sqlite` 3.51.3, better-sqlite3 3.53.2, sql.js 3.39.3, SQLCipher 4.4.2 on 3.33.0)*
- **PostgreSQL setting values (independent finding V-2).** PostgreSQL reads a bare word or a double-quoted token as a string in a
  setting's value, so `SET app.key = word` and `= "word"` become `= ?`, in `SET [LOCAL | SESSION]` and `ALTER ROLE | USER | DATABASE | SYSTEM`, with names in any spelling including `U&"…"` (F-1) and
  settings whose name starts with a reserved word of SET (`tablespace.x`). Routine definitions are withheld whole (F-2), and so are other forms of `ALTER ROLE`, such as `RENAME`. Setting names stay. A word stays only on a setting whose domain the
  server enforces (`SET bytea_output = hex`), so `SET app.flag = on` shows `?`, and statements differing only in such a value share a fingerprint. In `search_path` only `public`, `pg_catalog` and `"$user"` stay.
  **Kept as names, whatever they spell:** `SET ROLE`, `SET SESSION AUTHORIZATION`, `NOTIFY` and `LISTEN` channels, savepoint, cursor and prepared-statement names, and a reloption's name (`ALTER TABLE t SET (toast.word = 1)`, accepted on a table with no toast table). Its value is `?`. Under `RESET (…)` the same name is `?`, since there the server checks nothing (F-1 of the fresh assessment of an earlier development commit). *(tested on PostgreSQL 17.11)*
- **MariaDB and MySQL system variables (development finding D3).** The servers turn a bare word at the root of a system variable's value into a string
  (`SET GLOBAL init_connect = word`, also `` `word` ``, `(word)`, `+word`), so it is `?`, in every target form, in lists and `SET STATEMENT`. Routines, events, triggers and compound statements are withheld whole. A word stays only if it
  is a constant (`DEFAULT`, `CURRENT_*`) or belongs to the domain of one of 29 variables the servers enforce (`SET autocommit = ON`, `SET GLOBAL binlog_format = ROW`, known
  character sets and collations). Any other variable shows `?`, so `SET GLOBAL read_only = ON` loses its word, and statements differing only in such a value share a fingerprint. In a larger expression
  function names and operators stay and operands are `?`. **Executable comments are read and never shown:** the server may read or skip each, so a SET with one anywhere after it keeps nothing after the SET, not even the variable's name. One holding `;` withholds its statement, and so does one holding `=` in `CREATE` or `ALTER`. Subqueries, variable names,
  role names and the account in `SET PASSWORD FOR` are kept. Under `IGNORE_BAD_TABLE_OPTIONS` a custom table option's name stays and its value is `?`. **No grammar walk was done for these servers,** and the forms kept by their first word alone (`SHOW`, `CALL`, `CHECK`, …) were spot-checked, not proven. *(tested on MariaDB 11.4 and 10.11, and MySQL 8.4, by probes; MySQL was not in CI then. Updated 2026-11-16: the integration suite now runs the same forms on MySQL 8.0 and 8.4, with `session_track_system_variables`, on the self-hosted runner only; see **Versions verified**)*
- **SQLite parameters and byte order marks.** For the `sqlite` engine, `#name` is a parameter like `$name`, `@name`
  and `:name`, with the same Tcl-style `(…)` suffix. A quote inside that suffix redacts the rest of the statement
  (C1). U+FEFF where a token starts is whitespace, as in SQLite's tokenizer; inside a word, parameter or number it is
  an identifier character, and U+00A0 is an identifier character on PostgreSQL, SQLite, and MariaDB and MySQL on UTF-8 (C2). On other MariaDB and MySQL client character sets it can be whitespace: see the encoding limitation above. *(tested)*
- **TypeORM SQLite dialect selection (SRC-06).** Core recognizes `sqlite`, `better-sqlite3`, `sqljs`, `capacitor`,
  `cordova`, `expo`, `nativescript` and `react-native` as SQLite. The alias list was checked against TypeORM 0.3.31
  and 1.1.2 driver sources; 1.1.2 removed the `sqlite` driver. Engine metadata retains the original driver label.
  Real integration tests cover better-sqlite3 on TypeORM 1.1.2; other drivers and TypeORM 0.3.31 have source/mapping
  coverage, not new runtime verification. An explicit `engine` override still wins, including `generic` or `''`;
  an incorrect override can defeat SQLite redaction. The first registration on a DataSource remains effective:
  calling `instrumentDataSource()` again does not change its options. Dispose an attachment before replacing it,
  or configure an options subscriber at creation. Separate DataSources do not inherit one another's overrides.
  Record: C4-SRC06_REMEDIATION.md; independent retesting is pending.
- **Other SQLite engine labels (F-7).** Besides the TypeORM labels above, `node:sqlite` (Node's built-in binding,
  which the SQLite rules are verified against) and `sqlite3` (the binding Knex's and Sequelize's SQLite clients run
  on; Knex's `sqlite3` dialect was already recorded as `sqlite`) select the SQLite rules. Not mapped, so generic:
  `libsql` (a SQLite fork with its own grammar extensions, not verified), `d1` and `bun:sqlite` (runtimes SQLOrbit
  does not support), `better-sqlite` (a MikroORM driver name; MikroORM's SQLite drivers are untested) and every
  other label. **An engine with no verified policy keeps nothing of any statement,** so a label like `pg`,
  `mysql2`, `better-sqlite`, `mssql` or `oracle` shows one constant, `/* statement withheld: unsupported engine */`, rather than risk a value. To keep that text,
  pass the engine's own label: when recording a SQLite-derived engine under its own label (MikroORM's required `engine`, a
  Kysely or Drizzle `engine` option, a direct `record()`), pass `engine: 'sqlite'`. The SQLite error classifier
  now also serves every label that maps to SQLite, and the PostgreSQL and MySQL classifiers every label that maps to
  their family (`cockroachdb`, `aurora-postgres`, `aurora-mysql`, whose SQL is withheld like any other unsupported engine, since their grammar is not verified here), unless a classifier is registered for the
  label itself. *(tested)*
- **Unterminated quoted identifiers** (`"…` or `` `… `` without the closing quote, in any dialect)
  swallow the rest of the statement like an unterminated literal: the statement ends in `?`. *(tested)*

- **N+1 detection is a heuristic.** It flags a SELECT fingerprint executed ≥ 5 times with ≥ 5
  distinct parameter sets inside one request. It does not know whether the repetition was
  avoidable, whether batching would be faster, or whether the repeats are related to an earlier
  result. A parameter set is the statement's literals and bound values: a comment, whitespace or keyword case does not make one execution differ from another (SRC-01, D-2). **Not read at all** are statements whose whole structure is not known: cut by `maxInputLength` or the token limit, withheld, or with an executable comment dropped after the last visible token (SRC-01, D-1). A real N+1 past the input limit is therefore not reported. A statement only longer than `maxQueryLength` was read whole and is.
  - False positives: per-item work that must be isolated (e.g. row-level permission checks),
    loops over small fixed lists, retries with different arguments. Use `nPlusOne.ignore` or
    raise the thresholds.
  - Deliberately not flagged: pagination loops with a moving `OFFSET` / `LIMIT ?, ?` where only the
    paging values change, keyset (cursor) pagination (`WHERE col > ? … ORDER BY col … LIMIT ?`),
    repeated writes, identical repeats (reported separately, as info). *(tested)* A per-row query
    that happens to contain `OFFSET` (e.g. "first 3 comments" per post) is still flagged when its
    other values differ. *(tested)*
  - False negatives: N+1 split across requests (e.g. a client that calls `/items/:id` per item),
    patterns below the threshold, loops whose inner query changes shape each iteration, work
    outside a request, per-row queries whose shape looks like keyset pagination, and OFFSET
    queries whose paging clause is not at the end of the statement.
  - **Paging clauses** are recognized with positional (`?`), numbered (`$n`, and SQLite's `?n`) and named (`:name`, `@name`, `$name`) placeholders and with
    literal values. If the parameters are an object, the values of the clause are removed by name (DI-1), numbers included. mysql2's `query()` writes the values into
    the SQL and still reports them: values at the end of the list equal to the clause's are taken as the clause's, so a pagination loop through `query()` is not an N+1
    (DI-6). A value that a `?` elsewhere in the statement takes is never one of them. Whether a shape is paginated is decided by its first execution whose
    structure is wholly known, not by its first execution (DI-2). *(tested, also live through mysql2 on MariaDB)* A placeholder with a name or number that the
    rest of the statement uses as well (`WHERE id = $1 … OFFSET $1`) selects rows, so its value stays with the row: a loop over it is reported, even if it was meant
    to page. Named placeholders that differ only in their first character (`:id`, `@id`) are two. They share a value only if the object holds it under the bare name
    `id`. An execution whose paging clause cannot be isolated neither makes an N+1 nor prevents one: for example one that mixes `?` with other placeholders or
    numbers with names in a list, or a SQLite name with `::` or `( )` in the clause. If that is so for every execution, a real N+1 is not reported. Such executions can
    still be reported as a repeated query. A loop that changes the spelling of its own keys (`id`, then `:id`) has different parameter sets. *(tested)*
  - **Two known mistakes about paging in SQLite statements remain in 0.1.0-alpha.2.** A name in square brackets that contains the text of a paging clause
    with a placeholder (`[a OFFSET ?]`) can be taken for one; a real N+1 over that statement is then not reported. And in a statement that mixes `?` with numbered
    placeholders (`WHERE id = ? … OFFSET ?1`), the number of a `?` is not worked out: if the paging clause uses the same value under its number, that value can be
    left out when executions are compared, so a real N+1 can be missed. Other quoted names and statements with one style of placeholder are not affected. Neither
    changes what SQLOrbit keeps or shows of the SQL and its values.
  - **Parameter values are read within fixed bounds** (A-2). *(tested)*
    - **What is supported.** What the supported drivers and ORMs take as parameters: a list (array), a plain object of named parameters, binary data, a date,
      or one single value in place of a list, which mysql2 accepts. Anything else is not looked into: no key of it is listed and no value taken from it. In
      place of the parameters themselves it counts as 0 parameters. As a value among them it is read by its kind only, and so is a nested plain object (a JSON
      document). A proxy is recognized first, without running any of its traps, so a list or object wrapped in one (some state libraries do that) is not read either.
    - **What counts as named parameters.** An object that is no proxy, list, binary data or date, whose prototype is `null` or the `Object.prototype` of the context
      that SQLOrbit runs in, and that is none of these kinds: `Map`, `Set`, `WeakMap`, `WeakSet`, map and set iterators, generators, `Promise`, `RegExp`, native
      errors, `ArrayBuffer` and `SharedArrayBuffer`, wrapper objects such as `String`, `arguments`, a module namespace (`import * as`), and external objects of Node.js.
      Other objects, such as class instances, a `URL` or a `WeakRef`, are refused by their prototype. If the application replaced that prototype by one of the two, SQLOrbit
      does not recognize what the object was. It then counts as named parameters, with the enumerable data properties of its own, and findings about it can be wrong.
      Being accepted does not show that an object is an ordinary one. *(tested)*
    - **Reading parameters runs no getter, no trap of a proxy and nothing on a prototype.** A value is taken from an own data property only. If a list has an
      empty place (a sparse array), or a place in a list or object is a getter, that value cannot be read. The same holds for the field `parameters` of what is passed to
      `record()`: if it is a getter or inherited, the statement is recorded with 0 parameters. A successful SELECT whose structure is known is then marked as one whose
      parameters were not read in full; other statements are not compared and carry no such mark. The other fields that `record()` takes are read as usual: pass a plain object. *(tested)*
    - **Objects with native callbacks (P-1, accepted).** Node.js and native add-ons can make objects that answer for their properties with
      code. SQLOrbit's checks do not tell the ones it is known to accept from ordinary named parameters. If the application passes one in place of the
      parameters, or fails a statement with one as the error, listing or describing its properties can run that code. This is shown for the global object of a `vm` context
      after its prototype was replaced. As Node.js makes that object, it is not looked into. An object of better-sqlite3 whose prototype was replaced computes a property when it is
      described; nothing passes such an object as parameters. A native add-on could make an object that needs no such change; we know of none and have not tested one.
      What the code does, how long it takes and whether it returns is up to that code. The number of parameters and the findings can be wrong then, and if it never returns,
      neither does `record()`. If it records a statement itself, that is an execution of its own. Names, values and errors from such an object are not stored or shown.
    - **Bounds.** 4 levels deep, 256 items per list, 256 named parameters, strings and binary values of up to 16 KB (longer ones by length, first
      and last 8 KB), 4,096 values and 256 KB in all per execution. The list or object of parameters itself is one of the 4,096. The 256 KB are
      characters of text and bytes of binary data, counted once for each pass over them:
      - A string of up to 16 KB and binary data count once, to be hashed. Of a longer string, the two parts count twice, to be cut out and to be hashed.
      - Numbers, dates and `BigInt` values count twice, to be written out as text and to be hashed. To write out a number, a date or a `BigInt` of up to
        64 bits, 32 characters must be left; what it does not need is given back. A larger `BigInt` needs 16 KB left, its sign not counted. It is read in full up
        to 16 KB of hexadecimal digits, beyond that by its sign and last 8 KB.
      - Names count once to be hashed, once more to be matched if the paging clause has named placeholders, and by their length each time two names of
        one length are compared to put them in order. If there are more than 256, or they are longer than 256 KB together, only their number is read.
      - Comparing a parameter with a number written in the paging clause counts 32 characters and the length of that number, each time.
    - **Order.** A bound is checked before the work it limits: before a value is taken from its list or object, and before text is read, converted or
      compared. Each value is taken once at most, also if its list is reached again through another reference or a cycle, and a list or object is
      never copied. Every time it is reached counts towards the bounds. Of a list, the first 256 places are tried in order. If the next step does not fit into what is left of the
      4,096 values or 256 KB, or a value cannot be read, reading stops there. A last step that uses up exactly what is left is still done. The query is still recorded, with its time, its request and its number of
      parameters. Only the digest of its parameters is missing.
    - **Findings.** Only executions whose parameters were all read in full are compared (DI-3). The others count neither as an execution nor as a
      distinct or identical parameter set towards a threshold, and do not decide whether a statement paged with `OFFSET` is a pagination loop. Holding the
      compared executions, the competing warnings and the results of the configured ignore rules fixed, the possible N+1 and repeated-query findings, their order, their evidence and
      the preceding statement are the same as without them, apart from the execution counts and durations, including their appearances in evidence, which include all eligible analyzed
      executions of the occurrence. They are still executions, with the effects that any execution has: each takes a place in memory and in the part of it that a snapshot
      analyzes (`maxAnalysisBytes`), so an older execution can drop out and a finding change with it. If slow, it contributes to its fingerprint's slow-query warning and can create one when
      that fingerprint has no other slow execution in the analyzed window; a new warning can take one of the 500 places in a snapshot (`omitted` says how many did not fit). *(tested)*
      An N+1 is therefore not reported if its executions each have a JSON document, a `Map`, a class instance, a proxy, a getter, an empty place in
      a list, a string over 16 KB or a list over 256 items among their parameters, even if another parameter differs.
    - **What is not bounded.** The keys of an object of named parameters are listed once per execution, in time linear in their number
      (about 0.25 µs per key). Properties of such an object that are not enumerable are not parameters here:
      they are not counted, read or compared. For a list, its length is the number of parameters, whatever is read of it. What the
      JavaScript engine does within one operation is not counted either, such as joining a string that the application built from parts.
      Listing these keys is accepted (A-2). Code that native callbacks run is a separate matter (P-1), and is not counted either.
    - Two strings are the same only if they are the same in every UTF-16 unit, half surrogate pairs included. Up to 0.1.0-alpha.1 all such halves counted as one character.
    - A value written in the SQL and the same value bound as a parameter count as different sets: the text of the statement is compared too.
  - **Only reads are SELECTs** (DI-4): an input holding a SELECT and another statement (`SELECT 1; DELETE …`), and a PostgreSQL `WITH` whose
    CTE writes, are typed `OTHER` and feed neither heuristic. A row that receives statements of different types (withheld forms share one
    text) is typed `OTHER`. Not covered: PostgreSQL `SELECT … INTO new_table`, which creates a table, is still a SELECT. *(tested, also live
    on PostgreSQL)*
  - **Cost of the analysis** (A-1): building a snapshot is synchronous. It visits each retained event and request a fixed number of times,
    and sorts their durations for exact percentiles and its lists for display, so its work is at most O(n log n) in what is retained. About
    20 ms at the default `maxEvents` of 5,000; at 160,000 events in one request about 225 ms on the development machine (Windows, Node 22).
    Raising `maxEvents` raises that blocking time slightly more than in proportion. The result is reused until the store changes. *(tested)*
- **"Slow" means "at or above the configured threshold"**, nothing more. SQLOrbit never runs
  EXPLAIN and cannot say why a query was slow or whether it is wrong.
- **Percentiles** are exact nearest-rank values over the *retained window*, not the process
  lifetime. After eviction, older executions no longer count. The counters `captured`,
  `evicted` and `sampledOut` show how much is outside the window.
- **Sampling** is decided per request. With `sampleRate < 1`, totals are not scaled up; they
  describe sampled traffic only. Slow and failed queries are kept from unsampled requests by
  default, within `exceptionalCapture` (M3), which skews percentiles upward when sampling is on. A
  query outside any request is sampled on its own. The decision is taken before any SQL work in
  `record()`; with `alwaysCaptureSlowAndFailed: false` the TypeORM and Knex integrations also skip their
  per-query entry for unsampled requests (M3). Other integrations still do their per-query work
  (timing, reading the driver's query object) before `record()` decides. With Knex and a driver
  integration (`@sqlorbit/pg`, `@sqlorbit/mysql2`) on the same connections, such a query is counted in
  `sampledOut` twice, once by each.
- **Fingerprints** of successful statements are a hash of normalized SQL (16 hex digits, the same in every
  process). `IN (…)` lists collapse to one shape; single-row and multi-row `VALUES` are different shapes.
  Structurally different SQL producing the same plan is not merged. Failed statements are not grouped by SQL at
  all: they form failure groups in a separate namespace (`x` + 32 hex digits, valid within one process only); see
  "Failed statements".
- **Failed statements** (failed-query confidentiality, G1 / SRC-01). The SQL of every event recorded as failed is
  withheld, in every dialect, whatever the error and whether or not the same SQL succeeded before. Consequences:
  - **Failures are not grouped per SQL shape.** Failed executions form failure groups identified only by
    (dialect, statement type, error category): one group holds every failed execution with those three labels,
    whichever statements they were, from every endpoint and request (F-1). There are at most 4 × 11 × 9 groups. The
    row is labelled "failure group" with its three labels (`failureGroup` in the API), its warnings say "N retained
    failed executions in the failure group …; they can come from different statements", and its endpoint list,
    executions, requests and error codes are the only way to tell its statements apart. Which statement failed
    must be found from the request, endpoint, time and error code, and the application's own logs. This is the
    price of making grouping independent of values: grouping by SQL shape let a dashboard user link requests that
    sent the same value, and check guessed values online by sending them through the application (Phase B
    review by an AI development agent, not an independent review).
  - Failed and successful executions of the same statement are **different rows**, and a failure group cannot be
    linked to the successful row of its statement. A successful row's `errorCount` is always 0 and a per-shape
    failure rate cannot be read off any row. Request, endpoint, timeline and summary error counts are unchanged,
    and the request view lists a failed query in place between its neighbours.
  - Failed executions never raise N+1 or repeated-query warnings and are not counted in those of successful
    statements (F-6). The group fingerprint changes when the process restarts: it cannot be put in
    `nPlusOne.ignore`. `ignoreQueries` still matches the normalized SQL of failed statements.
  - The object a "no such table" or "unknown column" error refers to is not shown.

  What is still derived from a failed statement, each kept on purpose:
  - **L-1 Statement type.** `statementType` is one of 11 fixed values, from the statement's first word (or the
    main word after `WITH`); anything else is `OTHER`. A statement whose first word is a secret spelled like a
    command word (`select`, `update`, …) shows which one.
  - **L-2 `ignoreQueries`.** Patterns still match the normalized SQL of failed statements, so whether a failed
    statement matched a configured pattern is visible as one bit (`counters.ignored`, the event's absence).
  - **L-3 Group labels.** A value changes the failure group only by changing the statement type (L-1) or the
    error category the database reports (e.g. a value that makes the statement a syntax error rather than an
    unknown column). Both are shown on each failed execution anyway; the group adds nothing to them. Values that
    leave both unchanged, whether equal or different, are indistinguishable.
  - **L-4 Metadata.** Duration, slow flag, parameter count, timing, endpoint, request and position in the request
    are shown as for successful statements. No keyed hash of a failed statement or its parameters is kept.
  - **L-5 Adapter reporting.** Only a statement recorded *as failed* is withheld. A rejected statement an adapter
    records as successful is normalized like any other (identifiers and keywords kept). The bundled adapters pass
    on every failure they observe, a `null` or `undefined` rejection or throw included (F-2). In pg's callback form
    a `null` or `undefined` `err` is recorded as a success and any other value as a failure, falsy ones such as
    `0`, `''` or `false` included (pg itself passes an `Error` or `null`; R-3). A synchronous throw of
    `client.query()` itself (pg's argument validation: a null query or a callback that is no function) propagates
    unchanged and is not recorded, in either form. `record()` called with `error: undefined` or `null` records a
    success.
  - **L-6 Error metadata.** Code, errno and SQLSTATE come from fixed lists only. A `SIGNAL` or `RAISE` imitating a
    known code (MYSQL_ERRNO 1062, SQLSTATE 23505) shows which known code the application chose.
  - **L-7 SQLite command words.** See "SQLite double-quoted tokens": only with L-5.
  If the SQL cannot be read or normalized, the event joins its group with statement type `OTHER`; an engine or
  source that is no string is stored as `unknown` (generic dialect); an error that cannot be classified has
  category `unknown`. Only if the group digest itself cannot be computed is the event recorded under the fixed
  fingerprint `x000…0` (32 zeros), shown as "ungrouped failures". The event is counted in every case. *(tested)*
- **Dashboard lists are capped.** The overview lists at most the top 1 000 fingerprints by total
  time (plus those with listed findings), 500 findings and 500 endpoints, and says how many more
  are retained. The SQL text filter searches the first 400 characters of each statement; the
  details panel always shows the full stored SQL.

## Production profile, restricted capture and collection without a dashboard (M4)

- **Experimental.** `profile: "production"` and `capture: "restricted"` have not been qualified under production load.
  Their defaults were chosen from the M2/M3 measurements on one development machine; M5 measured them under local load
  with one stack only (below).
- **A sample.** At the profile's `sampleRate` of 0.05, 95 % of requests are not recorded, except slow and failed queries
  within `exceptionalCapture` (10 per second, bursts of 50). Counts, percentiles and endpoint figures describe the
  sample; N+1 and repeated-query findings are found only in sampled requests, so a pattern on a rarely called endpoint
  may never be seen. `coverage` in `resources()` and the snapshot names every known reason the data is incomplete; it
  cannot name what SQLOrbit never saw (uninstrumented connections, see above).
- **Restricted capture loses detail.** Rows show a fixed label instead of SQL, so two statements of one type are told
  apart only by their fingerprint, and the text-limit notes (`textLimit`) do not apply. Fingerprints change with every
  process, so a fingerprint copied from one run does not identify the statement in another: `nPlusOne.ignore` entries
  should be SQL patterns or deterministic fingerprints from a development run, which are matched when each statement is
  first recorded (against what is not retained). Requests without a route template reported by the framework are all
  grouped under one label. Failed queries keep only their category. Statements are still read and normalized
  transiently (SECURITY.md).
- **Without a dashboard** (`dashboard: false`), nothing is served: the diagnostics are read with `snapshot()`,
  `fingerprint()`, `request()` and `resources()`. SQLOrbit has no exporter or log output of its own (by design: no
  telemetry); what an application does with that data is the application's responsibility.

## Production profile under local load (M5)

- **One stack, one machine.** The profile was run under sustained load with NestJS 11, TypeORM 1.1.2, mysql2 and
  MariaDB 11.4.13 on Node.js 24.22.2, Windows 11, one 12-thread desktop, with synthetic data (PERFORMANCE.md); TypeORM
  0.3.31 on Node.js 22.22.3 only for one short indicative run. Other frameworks (including NestJS 10, supported from 10.4.17 but
  checked only functionally, M5.2), ORMs, databases, Node.js versions, Linux and containers were not run this way;
  their adapters are covered by the compatibility tests only.
- **It costs CPU on every request, sampled or not.** With `alwaysCaptureSlowAndFailed` on (the profile's default), every
  query is timed and paired so that a slow or failed one can still be kept, and every request is tracked. In this
  workload that was about 52 µs of CPU per request after the M5.1 optimization (about 9 % more than no SQLOrbit; about
  75 µs, 13 %, before it), about 1.3 times the garbage collection time of the same application without SQLOrbit (whose
  own collection time varied by more than that between rounds), and about 5 % less throughput at saturation (about 8 % in
  one indicative run on Node.js 22 with TypeORM 0.3.31). The cost is
  spread over request tracking, the TypeORM adapter's per-query pairing and TypeORM's own subscriber dispatch; no single
  part of it can be removed without giving up per-request attribution or slow and failed capture. The profile's
  predefined target of at most 5 % more CPU per request is **not met**. A process without that much CPU headroom will
  notice.
- **A limited soak is not proof of stability.** Memory stayed flat for 15 minutes after a 15-minute run of steady load,
  a burst and recovery (about 1.7 million requests). Longer runs, other traffic patterns and memory leaks in code paths
  this workload did not reach were not tested.
- **Overload suspension did not trigger at the default thresholds** in any of these runs, including the closed-loop
  burst; it was shown under real load only with `overload.queriesPerSecond` lowered to 200. The thresholds are not
  tuned for any particular application.
- **During database degradation** (connections stalled for 10 s, a table missing for 30 s) responses were the same with
  and without SQLOrbit; the slow and failed queries kept were limited by `exceptionalCapture` and the rest counted as
  skipped.

## Operational limits

- **Single process, in memory.** Each Node.js process/worker (cluster, PM2, Kubernetes replicas)
  has its own data and its own sessions. Data is lost on restart. There is no persistence or
  aggregation across instances. Accepted for v0.1.0 (release criterion P6). Consequences:
  - Behind round-robin balancing (PM2 cluster mode, Node `cluster`, several replicas), a mounted
    dashboard's login session is valid only in the process that created it, and each poll may show
    another process's data. Run SQLOrbit in one instance, serve each process's dashboard on its own
    port with `listen()`, or route the dashboard path stickily. Bearer tokens work in every process;
    the data is still per process.
  - Sessions (at most 50), the failed-login limiter and the snapshot cache belong to one dashboard
    handler (one per `createSQLOrbitHttp` or `SQLOrbitModule.forRoot` call). With N processes an
    attacker gets N login budgets.
  - Queries issued inside worker threads are not seen by the main thread's SQLOrbit.
  - There is no audit log of dashboard access; put the dashboard behind a proxy that records access
    if that is required.
- **The production guard trusts `NODE_ENV`.** SQLOrbit is on by default only for `NODE_ENV`
  exactly `development` or `test`, and needs `allowInProduction: true` (with `enabled: true`)
  everywhere else, including unset. It cannot tell that a server is production if it runs with
  `NODE_ENV=development` or `test`, and it is a configuration guard against accidents, not a
  security boundary: code that can set `allowInProduction` can enable collection. Each SQLOrbit
  instance decides once, at creation; changing `NODE_ENV` later has no effect on it.
- **The Host check sees only what reaches the process.** Behind a reverse proxy, the `Host`
  SQLOrbit validates is the one the proxy sends. A proxy that accepts any `Host` and rewrites it
  to a fixed upstream name defeats the check, and SQLOrbit cannot detect it. Forward `$host` or
  validate at the proxy (SECURITY.md, "Host header and DNS rebinding"). The check defends
  browsers against DNS rebinding; it is not authentication, since a non-browser client can send
  any `Host`.
- **"Local" means the connection's peer address is loopback.** Unless `allowRemote: true` is set,
  every integration refuses other dashboard requests (SA-02). What that check cannot do:
  - **It does not close your application's port.** A mounted dashboard inherits the application's
    listener. `app.listen(port)` binds every interface, and network clients still reach your
    application's routes there; only the dashboard refuses them. Bind the application to loopback
    or use a firewall to keep them off the port.
  - **A program on the same host that relays requests without marking them looks local**
    (G1-10). The connection then comes from that program, and nobody can tell who is behind it.
    Examples: nginx `proxy_pass` without `proxy_set_header X-Forwarded-For`, dev-server proxies
    (`http-proxy`, webpack-dev-server, Vite `server.proxy`) with `xfwd: false`, `socat`, `ssh -R`.
    With `changeOrigin: true` the Host check passes too. Keep such programs on loopback, or make
    them add `X-Forwarded-For`: relayed requests are then refused until `allowRemote: true` is set
    (SECURITY.md, "What the check cannot see, and the deployment policy for it").
  - **Local processes and users count as local.** Other users of a shared host, and a server-side
    request forgery bug in your application, connect from loopback. Authentication still applies.
- **Containers, proxies and tunnels need `allowRemote: true`.**
  - In Docker, the host's connection to a published port arrives from the container network, not
    from loopback.
  - Reverse proxies, tunnels (ngrok, cloudflared), port forwarding (VS Code, Codespaces) and
    development proxies that add `X-Forwarded-For` or `Forwarded` are refused until it is set.
  - So is an application on a Unix socket or named pipe, which has no IP peer address.
  - With `allowRemote: true`, everyone who can reach the dashboard can spend the login limiter's
    budget. Restrict who can reach it (SSH tunnel, VPN, authenticated reverse proxy, or a port
    published on the host's loopback only; SECURITY.md, "Network exposure and remote access").
- **HTTP/2 without a `Host` header is refused.** The dashboard reads `Host`, not `:authority`;
  HTTP/2 requests that carry only `:authority` get 400. The HTTP integration targets Node's
  HTTP/1.1 server.
- **The login limiter fails closed when its tables are full.** It tracks 1 000 client addresses per
  dashboard handler and never drops one before its 15-minute window ends. While all are in their
  window, other addresses count against their network (IPv4 /24, IPv6 /48; up to 4 096 networks),
  and beyond that against one shared budget. A new client is refused, even with the right token,
  while its network's budget (or, with both tables full, the shared one) is spent. Clients that
  share a network or a NAT gateway with an attacker therefore share the lockout, and someone with
  failed logins from more than 4 096 networks (or forged addresses through a `trust proxy` /
  `clientAddress` setting that believes `X-Forwarded-For`) can still block all new logins
  (security assessment SA-02, accepted by the owner for 0.1.0-alpha.0 on conditions; see
  the internal remediation record, section 4). Only clients that can reach the dashboard
  can do this: by default, local ones; with `allowRemote: true`, everyone who can reach it. Every
  loopback address is one client (G1-02), so a local process can lock out new local logins for
  15 minutes but has only 10 guesses and cannot fill the tables. Signed-in sessions are not
  affected, and tracked addresses keep their own remaining budget. The limiter is per process and per
  handler, and is cleared on restart.
- **Dashboard freshness and limits.** The overview and fingerprint details can be up to 1 s old: a
  snapshot is built at most once per second per dashboard handler and shared by all authenticated
  viewers (a reset shows immediately). Each login session (or, for bearer tokens and
  `authorize`-only access, each client address) may call the diagnostic API 20 times at once, then
  2 times per second; beyond that it gets `429` until its budget refills. Viewers behind one shared
  address share that budget. While a dashboard is open under traffic, one analysis per second still
  runs on the application's event loop: 13–25 ms at the worst case on the reference desktop, 16–23 ms
  in a Linux VM on it (Node 22 and 24), p95 up to ≈ 50 ms (one 131 ms outlier) on GitHub's shared Linux runners, longer on smaller machines and
  with larger store limits. The UI polls every 5 s, so one open tab causes one build per 5 s.
  Accepted for development, tests, staging and short troubleshooting sessions; not suitable for
  leaving a dashboard open against an always-on production process (release criterion P1). The
  build interval (`snapshotMaxAgeMs`) and the API limit can be set only on the core
  `DashboardHandler`, not yet through `createSQLOrbitHttp` or `SQLOrbitModule.forRoot`.
- **Memory**: entry counts and, since M2, a budget in *accounted* bytes. Neither is a limit on the
  heap or on the process's memory.
  - **Entry counts.** The store keeps at most `maxEvents` events, `maxRequests` request records and
    one SQL row per retained event's fingerprint; a row's text is at most `maxQueryLength` characters
    plus "…".
  - **Accounted bytes (`maxRetainedBytes`).** Each event, fingerprint row and request record is
    accounted once, at a fixed per-object estimate plus 2 bytes per character of its text
    (`RETAINED_BYTE_ESTIMATES`; a row shared by many events and a request shared by its events count
    once). Above the budget the oldest event or request record, by start time, is removed and counted
    (`evictedForBudget`, `requestsEvictedForBudget`); whichever bound is reached first applies. A
    single record larger than the whole budget is refused and counted (`oversized`). The default is
    32 MiB, or 1 KiB per allowed event and request record if that is more; at the other defaults the
    store never reaches it, so it retains what it did before. What it bounds is long, distinct SQL with
    raised limits: up to M1, `maxEvents` 100 000 with 4 000-character statements kept 20 000 events in
    80.7 MB of heap; with the default budget 13 679 events in 57.0 MB, with 16 MiB 2 197 events in 11.7
    MB. A budget smaller than what one query of `maxQueryLength` can need is refused at startup.
  - **Accounted is not measured.** After forced garbage collection (Windows 11, Node.js 22.22.3, 3
    runs, spread under 0.05 MB) the retained heap was 0.57–0.87 times the accounted figure for workloads
    of more than a few MB, but 1.11 times for 5 000 short repeated statements (2.8 MB heap, 2.5 MB
    accounted), because the store's fixed structures are not accounted. Process memory (RSS) is larger
    again; see the Linux VM figure below.
  - **The reused analysis** is kept within `maxAnalysisBytes` (default `maxRetainedBytes`), at its own
    estimates (`ANALYSIS_BYTE_ESTIMATES`). Since M3 an analysis is never built larger than that budget (see
    below), so `analysisNotCached` stays at 0 in practice; it remains as a safeguard. The dashboard's
    cached snapshot body is bounded by its fixed limits (1 000 shapes and those of listed warnings, 500 warnings,
    500 endpoints, previews of 400 characters plus "…" if cut), not by bytes.
  - **Building an analysis is bounded by an estimate (M3).** A build allocates temporarily, in proportion
    to what it analyzes. Before building, SQLOrbit estimates that allocation from the number of events,
    distinct fingerprints and request records (`ANALYSIS_BUILD_BYTE_ESTIMATES`: 1 152 bytes per event,
    1 792 per distinct fingerprint, 2 048 per request record, 64 KiB fixed). Over `maxAnalysisBytes` it
    analyzes only the newest events whose estimate fits (every one counted as a possible distinct
    fingerprint and request), with the request records that started within them, and labels the result:
    the snapshot's `analysis` gives `complete: false`, the analyzed and retained counts, the estimate and
    the budget, and `analysisPartial` is counted. Totals, percentiles, warnings, endpoints and the
    fingerprint list then describe that window only. A request that started before the window contributes
    only its queries inside it, so an N+1 loop spanning the window's start can be under-counted, never
    over-counted; `fingerprint()` details for a shape with no event in the window are not available. At
    the default limits a whole analysis always fits (estimate at most 18.0 MiB against 32 MiB); raised
    limits can now give partial analyses where M2 analyzed everything (for example 100 000 events of
    one shape: 90 608 analyzed at the default budget), which is the compatibility cost of the bound.
    Measured (Windows 11, Node.js 22.22.3 and 24.22.2, no collection during the build): 2.2–11.7 MB at
    the defaults; 50 000 distinct short shapes 99 MB (Node 22) and 77 MB (Node 24) before M3, 34–39 MB
    with M3 against a 50.8 MB budget. The estimate is not a bound: one build of the same 31 961 events
    allocated between 38 and 86 MB in repeated runs, depending on how far the JIT had optimized the
    analysis, and the constants are set above the largest per-event figure measured, not above every
    possible one. The build is synchronous; its memory is released afterwards and is in no retained budget.
  - **Queries waiting for completion** (TypeORM, Knex) are bounded by count, `maxPendingQueries`
    (default 10 000) across all adapters, runners and DataSources together, and by age, `maxPendingAgeMs`
    (default 15 minutes, M3), and hold no SQL text or parameter values; see the TypeORM paragraph above.
    Neither bound is a memory budget.
  - `sqlOrbit.resources()` returns the accounted bytes, the counts, the analysis-cache estimate, the
    pending count and every counter, without the dashboard. `reset()` clears the counters too.
  - Up to 0.1.0-alpha.1 a statement longer than `maxQueryLength` kept its whole normalized text (up to
    `maxInputLength` characters) reachable until a snapshot read it: 5 000 statements of 49 000
    characters grew the heap by 233 MB, and the "around 25 MB" worst case this page gave then was wrong
    (finding PRD-01). Up to M1 a recording that failed after its fingerprint was looked up (for example
    on parameters whose getters throw) left a fingerprint row with no event until the next reset.
  These are measurements of chosen workloads on one machine, not guarantees: SQLOrbit sets no limit on
  its total memory or the process's.
- **Overload protection (M3)** is coarse, per SQLOrbit instance, and protects SQLOrbit's own work, not the
  application. Since M4 it is **off by default** for development use and on with `profile: "production"`.
  - **Signals.** Once per second, from a timer started with the first query or request and stopped by
    `close()` (unreferenced: it never keeps the process alive): the 99th-percentile event-loop delay over the
    last second (sampled every 20 ms, so shorter stalls are seen only partly), V8's used heap over its heap
    limit (not the process's resident memory, and not native or Buffer memory), and the queries offered to
    SQLOrbit per second (sampled-out ones included). Adapters' entries in flight are not a signal: they are
    bounded by count and age already.
  - **Suspension.** Three checks in a row at or above any threshold suspend recording, so a short spike does
    not, and a sustained overload is reacted to after about 3 seconds. While suspended, every query is
    dropped before its SQL is read, slow and failed ones included, and counted in `droppedWhileSuspended`;
    a sampled request that lost queries reports how many (`uncapturedQueries` in its details), and its
    N+1 and endpoint figures are incomplete. Adapters still time queries and pair completions while
    suspended; that per-query work is not suspended, except that the TypeORM integration does not read the
    statement's text then. The cost of that: a TypeORM query that starts while suspended and completes after
    recording resumes is recorded without a request, and so can be a query of the same text length and
    parameters object that was in flight with it. Nothing is queued.
  - **Recovery.** At least 30 seconds after suspending, and five checks in a row with every signal below
    70 % of its threshold. A suspension that starts within 10 minutes of the last resume lasts at least
    twice as long as the previous one, up to 10 minutes. `reset()` clears the counters, not the state.
  - **What it does not do.** It reduces no load the application itself causes; at a high query rate the
    application's own cost dominates. It is not adaptive sampling: collection is either on or off. Each
    SQLOrbit instance has its own guard and timer, and an instance created inside a worker thread watches
    that thread's event loop. The thresholds are defaults chosen for a development machine, not values
    validated under production load.
  - **Exceptional queries.** Slow and failed queries of unsampled requests are kept within
    `exceptionalCapture` (default 100 per second, bursts of 200, per instance); past it they are skipped
    before their SQL is read and counted in `exceptionalSkipped`, and their request reports them as
    uncaptured. A failure storm therefore keeps at most that sample, and its percentiles and error counts
    describe the sample. Queries of sampled requests are never budgeted.
  - **Status.** `sqlOrbit.resources().collection` (and the snapshot's `collection`) give the state, since
    when, the reason (`event-loop-delay`, `heap` or `query-rate`), the number of suspensions, the earliest
    resume time, the last sample and the thresholds: numbers and fixed labels only.
- **Overhead** (PERFORMANCE.md; one machine, a Core i5-12400, measured on Windows 11 with Node 22 and in
  a Linux VM on the same desktop with Node 22 and 24; local databases): enabled, each recorded statement
  costs about 25–60 µs of CPU in the application process with PostgreSQL or MariaDB adapters (up to
  85 µs with a builder and a driver adapter on the same connections) and 9–15 µs with SQLite, and adds
  about 25–95 µs to its median latency. Roughly 2.5–6 % of one core per 1 000 recorded statements per
  second. What that means for throughput depends on what else the process spends per statement: a
  CPU-saturated process that does nothing but run local queries loses 16–31 % of its queries/s on
  Windows but **28–55 % in the Linux VM** (where the driver and a 0.08 ms round trip cost only 28–31 µs
  of CPU), and 27 % (Windows) to **42–46 % (Linux VM)** of its HTTP requests/s with 3 statements each;
  SQLite 38–53 %. Most of SQLOrbit's own cost is tokenizing and storing; hashing (fingerprint and the
  parameter HMAC) is ≈ 3 µs per statement. A statement of 50 KB or more costs about 1 ms to record.
  Not measured on a native Linux host, other hardware or under production traffic. Disabled SQLOrbit
  costs nothing measurable.
  - **TypeORM pairing hashes the whole statement.** The pairing key (since M2) reads every character of the
    SQL text, up to twice per tracked query while recording is not suspended, and is not limited by `maxInputLength`. Measured on one machine at
    about 1.3 ns per character per key: 0.13 ms per key for a 100 KB statement, 1.3 ms for 1 MB, 13 ms for
    10 MB. The text is the application's own and is comparable to what the driver does with it. Accepted;
    not optimized.
- **SQLOrbit resets the RegExp legacy statics (P-2, accepted).** Each time SQLOrbit has worked on a statement that it admits for recording, successful or failed, also if the recording fails,
  or an exported function reads one (`normalizeSql`, `classifyError`), it ends with a match against the empty string, so that no SQL text stays reachable as the last RegExp subject (see SECURITY.md,
  "Memory is the trust boundary"). The process-wide legacy statics (`RegExp.$1`…`$9`, `RegExp.lastMatch`,
  `RegExp.input`/`$_` and the rest) are then empty. Up to 0.1.0-alpha.1 they were left as the application's
  last match for most plain statements. Only code that reads a legacy static after a synchronous call that
  reaches SQLOrbit (for example a driver call that records its query synchronously) can notice; such code
  should save the value first. Queries that are sampled out, or dropped while collection is suspended or
  over the exceptional budget, are not recorded and do not reset them: SQLOrbit returns before it matches anything against their SQL.
  If a recording fails, the one log line about it, which is fixed text, is written after the reset, so what a logger of the
  application matches stays. Building a snapshot or details resets nothing: a pattern in `nPlusOne.ignore` that matches there can leave the
  redacted SQL, the fingerprint or the endpoint of a finding as the last RegExp subject.
- **Patterns in `ignoreQueries` and `nPlusOne.ignore` are strings or ordinary RegExps.** SQLOrbit copies each RegExp when it is created
  and matches with the copy, each text from its start, with all standard flags. It does not change yours (up to 0.1.0-alpha.1 it changed the `lastIndex`). What
  you do to the RegExp or the list later has no effect. A subclass, a `Proxy`, or a RegExp with properties of its own, such as a `test` or `exec`, is refused
  at startup *(tested)*, and so is a RegExp from another realm, such as a `vm` context. The error is a `SQLOrbitConfigError`, with one exception: checking a `Proxy`
  at startup can run its `getPrototypeOf` trap, and if that throws, or the `Proxy` is revoked (a `TypeError`), that error stops the startup instead. Create the
  patterns in the realm that SQLOrbit runs in. How long a match takes depends on your pattern.
- **Memory** (Linux VM): the heap holds 3–9 MB of retained data at the default limits, flat for 1.28
  million statements, but the process's resident memory plateaus **28–86 MB (Node 22) and up to about
  190 MB (Node 24) above a disabled process**: V8 keeps a larger heap reserve and the allocator keeps
  memory after the churn of normalizing every statement. Plan container memory limits with the RSS
  figure, not the heap figure.
- **Where not to leave it enabled.** SQLOrbit is a development-first tool. Do not run it continuously
  in: CPU-bound services that issue many statements per second (each 1 000 statements/s costs 2.5–6 %
  of a core, and a saturated process against a fast local database can lose half its throughput);
  high-rate SQLite workloads (9–15 µs on a 10–20 µs statement); memory-constrained containers (the
  RSS above); latency-sensitive services while a dashboard is open (each snapshot build pauses the
  event loop for 13–25 ms on the reference desktop, 16–23 ms in the Linux VM, up to about 50 ms on
  small shared machines). Short, explicitly authorized troubleshooting sessions are the supported
  production use (the release criteria, section 3).
- **Versions verified** (the commitment is the release criteria, section 4). This list is about compatibility: SQLOrbit works there. The much shorter list of
  configurations that the confidentiality assessment covers is in [SECURITY.md](SECURITY.md#sql-confidentiality-protections-and-assurance).
  - **CI, Linux, Node 22 and 24:** every integration suite with MariaDB 11.4 and PostgreSQL 17
    (Docker) and the workspace versions: pg 8.23.1, mysql2 3.27.0 (on 2026-12-24 run locally only, CI pending), TypeORM 1.1.2, Knex 3.3.0,
    Sequelize 6.37.8, MikroORM 7.2.5, Prisma 7.10.1, Drizzle 0.45.4, Kysely 0.29.6, NestJS 11.2,
    Express 5.2, Fastify 5.12.
  - **CI compatibility jobs, Linux:** each adapter's own suite at the floor of its peer range, on the
    oldest Node.js its libraries support: TypeORM 0.3.31, pg 8.11.0, mysql2 3.25.0 (pending on 2026-12-24), Knex 3.0.1 and
    Sequelize 6.37.8 on Node 22.0.0; MikroORM 6.6.14 and 7.0.14 on 22.17.0; Prisma 6.16.0 and 7.0.0 on
    22.12.0; Drizzle 0.45.2 and 1.0.0-rc.5, Kysely 0.28.17, 0.29.0 and 0.29.7, and the NestJS module's tests
    (all of its test files) on NestJS 10.4.17 and 11.0.0 (reflect-metadata 0.1.13, rxjs 7.1.0, with a type-check) on 24.0.0. Cross-adapter and
    framework suites run only with the workspace versions.
  - **CI, Windows, Node 22:** typecheck and unit tests only. The database suites were also run on
    Windows by hand during development; that is not repeated by CI.
  - **GitHub-hosted CI status (updated 2026-12-13):** the jobs above are defined in
    `.github/workflows/ci.yml`. All 12 jobs, including the `mysql` jobs (the integration suite on
    MySQL 8.0 and 8.4) and the encoding test on MariaDB and MySQL, passed on the published
    0.1.0-alpha.1 snapshot, commit `6da6534`, on 2026-12-12
    ([run 49013007860](https://github.com/ArsenDev96/sqlorbit-source/actions/runs/49013007860)).
    *(On 2026-11-16 this item read that none of the jobs had run since 2026-11-13 and that the
    `mysql` job had never run.)*
  - **Self-hosted Linux runner, Node 22 (since 2026-11, pushes to the project's development branches
    only; `.github/workflows/self-hosted-*.yml`):** six read-only workflows, all successful on
    an earlier development commit: typecheck, unit and integration suites with MariaDB 11.4 and PostgreSQL 17; the four
    compatibility groups above on their Node.js versions; Chromium end-to-end; the clean and standalone
    installations and the packed-package checks; the encoding test on MariaDB and MySQL; and **the
    whole integration suite on MySQL 8.0.44 and 8.4.8** (images pinned by digest, coverage profile
    `integration-mysql`). On MySQL, TypeORM ran with `type: 'mariadb'`, MikroORM with
    `@mikro-orm/mariadb` and Prisma with `@prisma/adapter-mariadb`. Not covered there: Node 24 (except
    one compatibility group), Windows, the dependency gate and the dashboard measurement. These runs do
    not change the compatibility commitment (the release criteria, section 4).
  - **TypeORM on a real MariaDB server (manual run, 2026-11-22, Node 22.22.3; not part of CI):** MariaDB
    11.4.13 (official `mariadb:11.4` image, digest
    `sha256:d1891ede5a559f1086f55053bb8cc1569b0298338c4d72d71725a7f74f6ba620`), mysql2 3.24.6, and TypeORM
    0.3.31 and 1.1.2, each in its own installation, with `type: 'mariadb'`. Passed on both versions:
    - attachment through both registration paths;
    - successful and failed bound queries recorded, with error categories and codes;
    - no parameter value in any event, snapshot, fingerprint, request or log line;
    - `beforeQuery` and `afterQuery` receiving one parameters reference, runner and SQL text for every query;
    - request attribution for 30 concurrent requests, and for concurrent queries with identical SQL: no completion
      recorded with another query's request, and those that cannot be told apart recorded without one;
    - a vetoed `beforeQuery`;
    - restart, detach and subscriber cleanup;
    - other subscribers receiving the same callbacks;
    - the integration suite's TypeORM file (21 tests) on both versions.

    Failing subscriber callbacks were characterized in the same run (see "Duplicate completions" above).
  - **Manual one-off runs only:** MikroORM 6.6.17 (6.0.1 and 7.0.1 also passed, unsupported),
    Prisma 6.19.3, Kysely 0.29.3 and 0.29.4, and the unit, HTTP and NestJS suites on Node 22.0.0 and
    24.0.0. On 22.0.0 and 24.0.0 the heap-snapshot retention test cannot run: Node's
    `v8.getHeapSnapshot()` stream never ends on those releases (reproduced without SQLOrbit); it runs
    on the newest 22.x and 24.x.
  - Supported Node versions are 22 and 24 (`engines`), tested at 22.0.0, 24.0.0 and the newest minors;
    some libraries need a newer minor themselves (the release criteria, section 4, "Node.js per
    integration"). SQLOrbit does not refuse older minors.
    Untested: macOS, NestJS 12, NestJS on Fastify, Express 4 (other than under NestJS 10, below),
    Fastify 4, Koa, Hapi, MySQL server in GitHub-hosted CI (self-hosted runner only, above), TypeORM
    `type: 'mysql'`, `@mikro-orm/mysql`, MySQL 9, PostgreSQL other than 17, pg-native, other Node versions.
  - **NestJS 10, from 10.4.17** (peer range `^10.4.17 || ^11.0.0` since M5.2). The CI compatibility job is set to run
    all of the module's test files and the type-check on 10.4.17 (Express 4); M5.2 ran that script locally on Windows
    (Node 22.22.3 and 24.22.2), and it has not yet run in CI. Checked locally only: 10.4.22 the same way, and 10.4.22
    with `@nestjs/typeorm` 10.0.2, TypeORM 0.3.31 and mysql2 3.26.6 against MariaDB 10.6, 10.11 and 11.4. Not
    supported: 10.0.0 to 10.4.16 (10.0.0's own `@nestjs/common` declarations fail the type-check, with or without
    SQLOrbit; the releases in between were not tested). Not measured under load (M5's figures are NestJS 11). Every
    NestJS 10 release pins `multer` and `body-parser` versions with high-severity advisories (SECURITY.md).
- **NestJS 12 is ESM-only.** The adapter is compiled to CommonJS and has only been tested with
  NestJS 10 (10.4.17 and 10.4.22) and 11 (11.0.0 and 11.2.8; peer range `^10.4.17 || ^11.0.0`, with `reflect-metadata`
  `^0.1.13 || ^0.2.2` and `rxjs` `^7.1.0`). TypeScript users need `@types/express` 5 (with NestJS 10, 4 also
  type-checks): the adapter's declarations use Express types. NestJS pins `multer`, `path-to-regexp` and
  `body-parser` versions with high-severity advisories in most 11.x releases and in every 10.x release; they are in the application's tree, not SQLOrbit's
  (SECURITY.md, "Advisories in the application's dependencies").
