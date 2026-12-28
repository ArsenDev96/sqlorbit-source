# Architecture

SQLOrbit is split so that everything that understands SQL, privacy and analysis lives in a
core with **no dependency on any framework, ORM or database driver**. Adapters translate
framework- or ORM-specific events into the core's small input type.

```
packages/
  core/        @sqlorbit/core       no runtime dependencies (Node built-ins only)
  dashboard/   @sqlorbit/dashboard  prebuilt static UI (vanilla TS → one JS + one CSS file) and a loader
  http/        @sqlorbit/http       depends on core + dashboard; no framework (node:http request/response)
  pg/          @sqlorbit/pg         depends on core; optional peer: pg
  mysql2/      @sqlorbit/mysql2     depends on core; optional peer: mysql2 (3.25.0+)
  knex/        @sqlorbit/knex       depends on core; optional peer: knex
  sequelize/   @sqlorbit/sequelize  depends on core; optional peer: sequelize (6.37.8+)
  mikro-orm/   @sqlorbit/mikro-orm  depends on core; optional peer: @mikro-orm/core (6.6.14+, 7.0.14+)
  prisma/      @sqlorbit/prisma     depends on core; optional peer: @prisma/client (6.16+, 7)
  drizzle/     @sqlorbit/drizzle    depends on core, pg, mysql2; optional peer: drizzle-orm (0.45.2+, exactly 1.0.0-rc.5)
  kysely/      @sqlorbit/kysely     depends on core; optional peer: kysely (0.28.17+, 0.29)
  typeorm/     @sqlorbit/typeorm    depends on core; peer: typeorm
  nestjs/      @sqlorbit/nestjs     depends on core + dashboard + http; peers: @nestjs/* (Express platform)
examples/
  nestjs-typeorm-mariadb/            disposable demo app used by the integration and e2e tests
  plain-node-knex/                   node:http + Knex + pg, run by the Knex installation test
  plain-node-sequelize/              node:http + Sequelize + pg, run by the Sequelize installation test
  plain-node-mikro-orm/              node:http + MikroORM 7 + PostgreSQL (ES module), run by the MikroORM installation test
  plain-node-prisma/                 node:http + Prisma 7 + pg driver adapter, run by the Prisma installation test
  plain-node-drizzle/                node:http + Drizzle 0.45 + node-postgres, run by the Drizzle installation test
  plain-node-kysely/                 node:http + Kysely 0.29 + pg, run by the Kysely installation test
tests/
  integration/  real MariaDB + PostgreSQL tests (pg, mysql2, Knex, Sequelize, MikroORM, Prisma, Drizzle and Kysely incl. SQLite, TypeORM, frameworks)     e2e/  Playwright browser tests
  install/      clean-install (NestJS) and standalone (plain Node + pg, + Knex, + Sequelize, + MikroORM, + Prisma, + Drizzle, + Kysely) tests
  compat/  other TypeORM, pg, mysql2, Knex, Sequelize, MikroORM, Prisma, Drizzle and Kysely versions     perf/  overhead measurement     security/  dependency gate
```

## Responsibilities

| Package | Owns | Must not |
|---|---|---|
| core | option resolution and safe defaults; SQL tokenizer/normalizer and fingerprinting; error classification and message redaction; parameter hashing; AsyncLocalStorage request context; bounded ring-buffer store; analysis (stats, p95, N+1 heuristic, endpoints); the dashboard HTTP handler (auth, sessions, CSRF, headers, routing) | import NestJS, Express, TypeORM, mysql2 |
| typeorm | turning `beforeQuery`/`afterQuery` subscriber events into `RawQueryInput`; pairing the two hooks; engine label | parse SQL, decide what is stored |
| http | request scopes for Node.js HTTP servers; mapping `node:http` requests to `DashboardRequest` (routes, login body, response writing); the optional loopback dashboard server | implement auth logic (it delegates to core); depend on a framework |
| pg, mysql2 | turning driver completion signals into `RawQueryInput` (see below); taking queries offered by a query-builder adapter | parse SQL, decide what is stored, patch prototypes or globals |
| knex | turning Knex's `query` / `query-response` / `query-error` instance events into `RawQueryInput`; offering each query to driver adapters | parse SQL, decide what is stored, patch Knex |
| sequelize | turning each query seen through Sequelize's `beforeQuery` hook into `RawQueryInput`; offering it to driver adapters | parse SQL, decide what is stored, patch Sequelize prototypes or the `Sequelize` class |
| kysely | wrapping the dialect passed to `new Kysely()` so that its connections' `executeQuery` / `streamQuery` become `RawQueryInput`; offering each statement to driver adapters | use plugins for timing, change Kysely options, plugins or drivers, destroy instances or pools |
| drizzle | finding the driver behind a Drizzle database (`$client`, Drizzle's entity kind) and attaching the pg or mysql2 adapter to it, shared per SQLOrbit; timing better-sqlite3 statements | use Drizzle's logger for timing, change Drizzle options, patch Drizzle or driver prototypes, close clients |
| prisma | turning each driver-adapter `queryRaw` / `executeRaw` call into `RawQueryInput`; deciding attribution for Prisma's batched statements (query extension); offering each statement to driver adapters (scoped hand-off) | parse SQL, decide what is stored, patch Prisma, change client options, disconnect clients or pools |
| mikro-orm | turning MikroORM's `logQuery` calls into `RawQueryInput`; claiming MySQL/MariaDB so that `@sqlorbit/mysql2` is not attached alongside it | parse SQL, decide what is stored, patch MikroORM, change the application logger's behaviour or output |
| nestjs | the request-context middleware; the dynamic module and controller; applying app guards/decorators; reuses the http package's request/response helpers | implement auth logic (it delegates to core) |
| dashboard | rendering the JSON API in a browser | use `innerHTML` with data, load anything from other origins |

Extension points for later adapters:

- **ORM / driver adapters** (`pg`, `mysql2`, Knex, Sequelize, MikroORM, Prisma, Drizzle, Kysely and TypeORM ship) only need to call `sqlOrbit.record({ sql, parameters, durationMs, startedAt, error, engine, source, context })`. An adapter that sits above a driver also offers each query through `sqlOrbit.handoff` (see "One record per query").
- **SQL dialects**: `normalizeSql(sql, { dialect })` supports `mysql`, `postgres` (dollar quoting, `$n`, `E''`, nested comments) `sqlite`, and `generic`, which reads nothing and returns one constant for engines with no verified policy; `dialectForEngine()` maps engine labels. On `mysql`, nothing after the first non-ASCII character is read unless `clientEncoding: 'utf8'` says otherwise (R-1).
- **Error classifiers**: `registerErrorClassifier(engine, classifier)`; MySQL/MariaDB (errno) and PostgreSQL (SQLSTATE) classifiers ship in core.
- **HTTP frameworks**: `@sqlorbit/http` covers any server built on `node:http` (plain, Express, Fastify via `request.raw`). Others can call `sqlOrbit.beginRequest` / `context.run` / `endRequest` and forward dashboard routes to `DashboardHandler.handle()`.

## Framework and driver integrations

```
            @sqlorbit/core  (collector, analysis, dashboard handler; Node built-ins only)
                  │
   ┌──────────────┼───────────────────────────┐
   │              │                           │
 drivers/ORMs  HTTP: @sqlorbit/http        NestJS: @sqlorbit/nestjs (optional)
 pg, mysql2,   node:http, Express, Fastify    module + controller + middleware,
 knex,         (any server on node:http)      reuses @sqlorbit/http helpers
 sequelize,
 mikro-orm,
 prisma,
 drizzle,
 kysely,
 typeorm
```

**Request scopes.** `@sqlorbit/http` opens an `AsyncLocalStorage` scope per request
(`trackRequest` / `middleware()`), finishes it on the response's `finish` or `close`, and takes the
route template from Express's `req.route`, from `setRoute()` (Fastify: `request.routeOptions.url`)
or from a `route` option. Dashboard requests are matched against the configured full path at the
start of the URL and are never scoped.

**Dashboard.** The same core `DashboardHandler` serves NestJS, the `@sqlorbit/http` middleware
and the optional separate server (`listen()`, loopback by default). The http package maps URLs to
routes, reads at most 4 KiB of login body, and writes the handler's response; authentication,
sessions, CSRF checks and headers stay in core.

**Drivers.** Each adapter turns the driver's own completion signal into `sqlOrbit.record()`:

| Adapter | Mechanism | Patching |
|---|---|---|
| `@sqlorbit/mysql2` | mysql2's `diagnostics_channel` tracing channels `mysql2:query` and `mysql2:execute` (start → asyncStart/end), plus `mysql2:pool:connect` with `bindStore()` to run pool checkout callbacks in the caller's async context; `bindStore()` on the query and execute `asyncStart` channels restores the caller's request for query callbacks (mysql2 runs them in the context of whichever request opened the connection) | none |
| `@sqlorbit/pg` | `query` wrapped on each client *instance* (a `pg.Client`, or every client a `pg.Pool` hands out, from the pool's public `acquire` event); the pool instance's `connect` wrapped only to bind its callback with `AsyncResource.bind`; query callbacks are bound the same way (pg runs them in the context of whichever request opened the connection) | instance methods only; never `pg.Client.prototype`; restored on dispose |
| `@sqlorbit/knex` | the Knex instance's documented `query`, `query-response` and `query-error` events, matched by `__knexQueryUid`; transactions re-emit their events on the instance they came from | none; listeners added and removed on the instance only |
| `@sqlorbit/sequelize` | Sequelize 6's public, typed `beforeQuery(options, query)` hook on the instance; inside it, `run` on that query's own `Query` object is wrapped | one own property on a per-query object Sequelize hands to the hook and then discards; no prototype, module or `Sequelize` class change |
| `@sqlorbit/mikro-orm` | MikroORM's public `loggerFactory` option: the application's factory is called and its logger returned inside a `Proxy` whose `logQuery` calls the application's `logQuery` and then records; every other property is the application logger's own, bound to it | none; MikroORM and the application logger are unchanged |
| `@sqlorbit/prisma` | the driver-adapter factory passed to `new PrismaClient({ adapter })`, returned inside a `Proxy`; the adapters and transactions it creates are proxied the same way, intercepting `queryRaw`, `executeRaw`, `startTransaction` and (with `usePhantomQuery`) `commit` / `rollback`; plus a `$allOperations` query extension that only records batching windows | none; Prisma, the adapter, its pool and the client options are unchanged |
| `@sqlorbit/drizzle` | the database's public `$client` and Drizzle's registered entity-kind symbol (`NodePgDatabase`, `MySql2Database`, `BetterSQLite3Database`); node-postgres and mysql2 are recorded by `@sqlorbit/pg` / `@sqlorbit/mysql2` as above; for better-sqlite3, `prepare` on the one `Database` instance returns each statement inside a `Proxy` that times `run` / `get` / `all` | better-sqlite3: one own property (`prepare`) on the `Database` instance, restored on dispose; no Drizzle or prototype change |
| `@sqlorbit/kysely` | Kysely's public driver interface: the dialect passed to `new Kysely()` is returned inside a `Proxy` whose `createDriver()` returns the driver inside a `Proxy` whose `acquireConnection()` returns each connection inside a `Proxy` (one per connection) that times `executeQuery` and `streamQuery`; every other method is called on the real object (Kysely's classes use #private fields), and properties assigned to a connection (Kysely's `log` option) stay on the proxy and wrap the timed methods | none; Kysely, its plugins, the dialect, the driver and the pool are unchanged |
| `@sqlorbit/typeorm` | TypeORM's public `beforeQuery` / `afterQuery` subscriber hooks | none |

Why the pool bindings exist: both pg-pool and mysql2 run a checkout callback that waited for a free
connection in the async context of the request that *released* the connection. Without the
binding, queries behind an exhausted pool were attributed to the wrong request. The integration
tests first reproduce this on an uninstrumented pool, then check that every query is attributed
correctly with SQLOrbit attached.

All of them except MikroORM and Prisma record the request context captured when the query *starts*, measure
with `performance.now()`, and never read result rows. MikroORM and Prisma: see below.

**Knex timing and context.** Knex emits `query` from `client.query()` after the pool (tarn, which
resolves promises, so the caller's async context is kept) has handed out a connection, and
immediately before the dialect calls the driver, in the same synchronous call. The start time and
request context are taken there, so pool wait is excluded. `query-response` comes after the driver
result *and* Knex's response processing (`processResponse`, `postProcessResponse`), so that small
amount of Knex work is included; `query-error` comes as soon as the driver reports an error.
Queries are matched by `__knexQueryUid`, which Knex sets on every query-builder and `raw` query
(Knex 3.0.1 and 3.3.0 checked). Knex's own transaction statements (`BEGIN;`, `COMMIT;`, …) and
schema-builder statements have no such identifier, and transaction statements get no completion
event: they are counted, not recorded. Streams and timeouts without `cancel` get no completion
event either; their entries wait in a table of at most 1 000 per instrumentation, oldest dropped.

**Sequelize timing and context.** Every Sequelize 6 query goes through `sequelize.query()`, which
acquires a connection (or uses the transaction's), runs the `beforeQuery` hooks and then calls
`query.run(sql, bindParameters)` on a new dialect `Query` object. SQLOrbit's hook replaces `run` on
that object with a wrapper, which takes the start time and request context, makes the hand-off offer
and calls the original. The postgres and mysql dialects call the driver synchronously at the start
of `run`. The duration ends when `run` settles, so it covers the driver round trip plus Sequelize's
processing of that result (row formatting, model instances built inside `run`), and excludes pool
wait and hooks. A rejection is recorded with the driver error Sequelize wrapped (`original`), and the
same error object is rethrown. Why not the other public options: logging and benchmark callbacks
fire at the start of a query, or after it only on success in the postgres dialect (in `finally` in
the mysql dialect), and per-query `logging: false` disables them; `afterQuery` runs in a `finally`
block without the error.

**MikroORM timing and context.** MikroORM 6 and 7 run every statement they execute themselves
through their connection's `executeQuery()`, which takes `Date.now()`, awaits the query and then
calls `logger.logQuery({ query, params, took, level })` (`level: 'error'` before rethrowing a
failure), whether or not query logging is enabled. SQLOrbit records from that call: `took` is
the duration (whole milliseconds; outside a transaction the clock starts before a pooled connection
is acquired, so pool wait is included), and the request context is the one current at `logQuery`,
which runs in the continuation of the code that awaited the query. No error object is passed, so a
failure is recorded with category "unknown" and no code. Transaction control statements are logged
without `took` (and only when they succeeded) and are counted as untimed, not recorded. MikroORM 7
repeats slow queries to a `slow-query` namespace, which is ignored. MikroORM 6 logs the SQL with
its parameter values written in as literals; normalization removes them (see LIMITATIONS.md). The
ORM does not tell the logger which driver it uses, so the engine label is a required option.

**Prisma timing and context.** With a driver adapter (Prisma 7 always; Prisma 6 optionally), Prisma
compiles each operation into SQL and sends every statement through the adapter's `queryRaw` or
`executeRaw`, one statement per call, with placeholder SQL, the arguments and, on failure, a
`DriverAdapterError` whose `cause.originalCode` is the database's code. The wrapper times the call
with `performance.now()`: the round trip plus the adapter's conversion of arguments and results and,
outside a transaction, the pool checkout (both official adapters acquire the connection inside the
call). It is a statement duration; an operation's own duration (compilation, result building, its
other statements) is not measured. Interactive and batch transactions call `startTransaction()`,
which sends `BEGIN` inside the adapter (not visible); statements on the returned transaction are
proxied, and `COMMIT` / `ROLLBACK` go through `executeRaw` (pg) or, for adapters that declare
`usePhantomQuery` (mariadb), through `commit()` / `rollback()`, recorded under those names.

Context: in Prisma 7 and in Prisma 6 with `engineType = "client"`, the request runs in JavaScript
from the place where the (lazy) Prisma promise is awaited down to the adapter call, so the caller's
`AsyncLocalStorage` context is kept. With Prisma 6's default Rust engine the adapter is called from
native code without it. One exception in the JavaScript engine: `findUnique` / `findUniqueOrThrow`
and every operation in a transaction go through a loader (`batchBy` in Prisma's request handler) that
collects requests until a `process.nextTick` callback scheduled by the first of them, then dispatches
all of them from that callback, so in that request's context, merging same-shape `findUnique`s of
different requests into one statement. The query extension runs synchronously in each operation's
own context before Prisma reaches the loader (an extension's `query(args)` is lazy too; awaiting it
inside the extension starts the request there) and runs the operation inside a per-instrumentation
`AsyncLocalStorage` holding the current *batching window*: the set of request contexts of all
operations started since the window opened. A window closes two `nextTick` turns after it opened,
after the loader's turn. The wrapper attributes a statement to the window's request if the window
holds exactly one, else to none (`unattributed`). Statements on a transaction use the attribution
decided when the transaction started (interactive transactions start directly in the caller's
context; batch transactions start inside the loader's turn, so they use the window rule). This
uses Prisma's public APIs only; the batching behaviour it guards against (documented by Prisma for
`findUnique`) and the loader's dispatch context are observed, not documented, and pinned by the
integration tests.

**Drizzle.** Drizzle's `Logger.logQuery(sql, params)` is called synchronously before each statement
and has no completion callback, so it cannot give a duration or a failure. Every Drizzle driver
session sends a statement as one driver call (node-postgres `client.query(config, params)` on the
pool, or on the client checked out for a transaction; mysql2 `query` / `execute` on the promise pool
or connection; better-sqlite3 `prepare(sql)` then `run` / `get` / `all`), including Drizzle's
`begin` / `commit` / `rollback` / savepoint statements (better-sqlite3's `Database.transaction()`
runs its own `BEGIN` / `COMMIT` through an internal prepare). Recording at that call is the existing
pg / mysql2 instrumentation, unchanged; `@sqlorbit/drizzle` only finds the client (`$client`, set by
every Drizzle driver in 0.45 and 1.0) and decides by Drizzle's entity kind which instrumentation
applies, keeping one attachment per (pool or connection or `Database`, SQLOrbit) with a user count
so that several Drizzle databases on one pool record each statement once. An instrumentation the
application attached itself is detected (`pgInstrumentationStats`, the mysql2 claim) and used
without taking it over. better-sqlite3 is synchronous: a statement's duration is the native call, and
its request context is the caller's.

**Kysely.** Kysely compiles a query (plugins' `transformQuery` runs here), acquires a connection
from its driver (`RuntimeDriver`, which also serializes SQLite's single connection) and calls
`connection.executeQuery(compiledQuery)`; its PostgreSQL, MySQL and SQLite drivers send `begin` /
`commit` / `rollback` and savepoints through the same method of the same connection, and
`.stream()` through `streamQuery`. Timing there is the driver call on an acquired connection, the
same interval Kysely's `log` option measures (`RuntimeDriver` wraps the method the same way). The
caller's async context reaches `executeQuery` through Kysely's awaits, so the request is the one
that called `execute()`. A stream is an async iterator: the statement starts with the first
`next()`, which runs inside the hand-off offers, and is recorded when it is done, throws or is
closed with `return()`. Kysely 0.28's SQLite connection prepares the statement before returning a
promise, so a compile error is thrown synchronously: it is recorded and thrown synchronously.

### Adapters that cannot share a SQLOrbit (`sqlOrbit.claims`)

The hand-off below needs the upper adapter to see the query before the driver call. MikroORM's
logger sees it only afterwards, so there is no hand-off between `@sqlorbit/mikro-orm` and
`@sqlorbit/mysql2` (which records every mysql2 query in the process). Instead, both claim the
`MySQL/MariaDB` scope on `sqlOrbit.claims`; the second one attached to the same SQLOrbit throws a
`SQLOrbitConfigError` at setup. The MikroORM adapter claims it for the `mysql` and `mariadb`
engines, also on MikroORM 6, whose mariadb driver uses the `mariadb` package instead of mysql2.
`@sqlorbit/pg` instruments only the pools it is given, so it is not claimed: MikroORM's own
pools are never passed to it. `@sqlorbit/prisma` claims it for MySQL adapters other than
`@prisma/adapter-mariadb` and `@prisma/adapter-planetscale`, which do not use mysql2; with pg it uses
the scoped hand-off below instead. `@sqlorbit/drizzle` with mysql2 attaches `@sqlorbit/mysql2` and so
takes part in the same claim: it is refused next to `@sqlorbit/mikro-orm` (MySQL) or a mysql2-based
Prisma adapter on one SQLOrbit, and shares a `@sqlorbit/mysql2` the application attached.

### One record per query (`sqlOrbit.handoff`)

A Knex query on a connection that `@sqlorbit/pg` or `@sqlorbit/mysql2` also instruments would
otherwise be recorded twice. In its `query` listener the Knex adapter calls
`sqlOrbit.handoff.offer(bindings, sql)` (the Sequelize adapter does the same in its `run` wrapper). Both Knex dialects then pass that same `bindings` array
object to the driver within the same synchronous call (`pg`: `query({ text, values: bindings })`;
`mysql2`: `query(options, bindings, cb)`, published by mysql2's tracing channel as `values`). The
driver adapter calls `handoff.take(values)`; on a match it records the query (mysql2 with the offered
SQL, which has placeholders, instead of its own interpolated text) and the Knex adapter skips it.

- Sequelize sends bind parameters as an array (pg: `query(sql, parameters, cb)`; mysql2:
  `execute(sql, parameters, cb)`), matched by identity like Knex. Without bind parameters it sends
  only the SQL text (`query(sql, cb)`, `query({ sql }, cb)`). Such offers are keyed by the exact SQL
  text and match only a driver call that has no parameter array and identical text. Sequelize sends
  the query to the driver synchronously inside `run`, and withdraws the offer
  (`handoff.withdraw(offer)`) as soon as that call returns: either its own driver call took it, or
  nothing will. Before that withdrawal existed, the offer stayed visible until its microtask expiry,
  which runs after every job already queued; when Sequelize's connections were not instrumented, an
  unrelated driver query with identical text in such a job took the offer and Sequelize's statement
  was recorded by nobody (found in the cross-adapter verification, and fixed).
  If Sequelize rewrites the SQL inside `run` before the driver call (postgres `searchPath` with
  `prependSearchPath`, `minifyAliases`) and the query has no bind parameters, the text does not
  match and the query is recorded twice.
- The driver adapter wins because it times closer to the database and also sees what Knex never
  completes (mysql2 streams, timeouts without cancel) and Knex's transaction statements.
- Offers are keyed by object identity and expire at the next microtask (or earlier, when withdrawn).
  An offer nobody takes changes nothing; a driver query with a different or no parameter array is
  never affected. Array keys are fresh arrays the builder made for this query (Knex copies the
  application's bindings; Kysely compiles new ones), so an unrelated call cannot present them. If
  matching fails (for example an unusual dialect that copies the array), the query is recorded twice,
  never lost, and never another query suppressed. Tested with real drivers, concurrency and forced
  microtask interleavings in `tests/integration/cross-adapter.test.ts`.
- **Shared driver instrumentation.** `@sqlorbit/drizzle` records through `@sqlorbit/pg` and
  `@sqlorbit/mysql2`. The per-(target, SQLOrbit) instrumentation counts holders: the
  application's `instrumentPg()` / `instrumentMysql2()` handle (repeated calls return the same
  function) and one hold per Drizzle attachment (`retainPg()` / `retainMysql2()`). It is removed when
  every holder released it, or by `close()`, so disposing either side leaves the other recording.
- **Scoped offers** (Prisma). Prisma's pg adapter copies the arguments into a new array and reaches
  `client.query` only after awaiting a pool checkout, so neither identity nor the same synchronous
  dispatch works. The Prisma wrapper therefore runs each adapter call inside
  `sqlOrbit.handoff.scope(sql, context, fn)`, an `AsyncLocalStorage` offer for exactly that call; the
  pg adapter, running inside it (its pool-checkout binding keeps the context), takes it when its SQL
  text is identical, at most once, and records with the offer's `context` (Prisma's attribution, which
  may be "no request") instead of its own. Array and text offers keep precedence.
- **Kysely** makes both offers for each statement: a scoped offer (pg in Kysely 0.28 copies the
  parameters) and an array offer with Kysely's own parameter array, which mysql2 receives in the same
  synchronous call and pg and better-sqlite3 (Kysely 0.29) receive unchanged. `@sqlorbit/drizzle`'s
  better-sqlite3 recorder takes offers at execution and on a compile failure, not on a successful
  `prepare`, so a stream (`iterate()`, which it does not record) stays Kysely's.
- Offers are per SQLOrbit instance: adapters attached to different instances record independently.

### Collection without a dashboard (M4, PRD-05)

Request tracking and the dashboard are separate. `createSQLOrbitHttp()` and `SQLOrbitModule.forRoot()` open a request
scope for every request whenever SQLOrbit is enabled; the `DashboardHandler` (with its assets, sessions and limiters)
is created only when the dashboard is served (`dashboard` not false; by default false under `profile: "production"`).
Without it, no path is reserved and the module registers no controller. The profile and the capture policy are
resolved in core `resolveOptions()` (one place for every adapter and integration); restricted capture is applied in
`record()` and `beginRequest()`, so the store never holds what it would withhold, and every reader (`snapshot()`, the
details APIs, the dashboard) sees the same data. `coverage` (core `coverage.ts`) is derived from the configuration,
the counters and the collection state.

## Failure isolation boundary

SQLOrbit must never make an otherwise successful database operation fail. Precisely:

| Phase | Guarantee | Not covered |
|---|---|---|
| **Setup** (`instrumentPg`, `instrumentMysql2`, `instrumentKnex`, `instrumentSequelize`, `instrumentMikroOrm`, `instrumentPrisma`, `instrumentDrizzle`, `instrumentKysely`, `instrumentDataSource`, `createSQLOrbitHttp`, `SQLOrbitModule.forRoot`) | Validates first and fails **closed at startup** with `SQLOrbitConfigError` (missing or weak auth, an object that is not a pg client or pool or a Knex or Sequelize 6 (>= 6.29.0) instance, mysql2 < 3.20, invalid path, a missing MikroORM engine or logger factory, `@sqlorbit/mikro-orm` and `@sqlorbit/mysql2` together, an object that is not a Prisma driver-adapter factory or already records into that SQLOrbit, a Drizzle database with an unsupported driver, a `withReplicas()` database or a `$client` its driver does not expect, an object that is not a Kysely dialect, a dialect on an unsupported adapter or one already recording into that SQLOrbit), before anything is installed. Nothing is partially installed. Disabled → nothing is installed. | — |
| **Per query** | The driver call is made exactly once, with the caller's arguments (pg: a callback may be replaced by a wrapper that records and then calls it). Results, errors (the same objects), return values (pg: the same submittable / an equivalent promise) and callback semantics are unchanged. Every SQLOrbit step before and after the call runs in `try/catch`; if inspecting the arguments fails, the call is passed through unrecorded. `record()` never throws. Knex: SQLOrbit only listens to events, so the query itself is never touched; every listener runs in `try/catch`. Sequelize: `run` is called exactly once with the original arguments; its result or the same error is passed on; everything SQLOrbit does before and after is in `try/catch`. MikroORM: the application logger's `logQuery` is called first, with the same argument, and its return value or exception is passed on; recording happens afterwards in `try/catch`, and a factory that throws while wrapping hands back the application's logger. Prisma: the adapter method is called once with Prisma's own argument object; its result or the same error is passed on; attribution, timing and recording run in `try/catch`, and the extension calls Prisma's `query(args)` unchanged. Drizzle: node-postgres and mysql2 as pg and mysql2; better-sqlite3's statement method is called once on the real statement with the caller's arguments, its result or the same error is passed on, and methods returning the statement (`raw()`, `pluck()`, …) return the proxy. Kysely: `executeQuery` / `streamQuery` are called once with Kysely's own arguments (an abort signal included) on the real connection; their result, the same error (also a synchronous throw, rethrown synchronously) and the iterator's own `return()` are passed on. Tested by injecting failures into `record()`, request-context lookup and (Knex) the hand-off, with real databases; and (cross-adapter verification) into the event store, the normalizer and the application logger with pg, Knex and Kysely on one SQLOrbit: results and error codes unchanged, every failure counted in `internalErrors`. A throwing application logger is also guarded (core and `@sqlorbit/http`). | The application's own callback runs outside SQLOrbit's `try/catch`, so its exceptions propagate exactly as without SQLOrbit. CPU and memory used by SQLOrbit are bounded but not zero (see LIMITATIONS.md). |
| **Request scope** | Opening or finishing a scope never throws into the request; on an internal error the request runs unscoped. The continuation runs exactly once, and an exception the application raises from it propagates unchanged. | `@sqlorbit/nestjs` 0.1.0-alpha.1 did not meet this: an internal failure there could answer the request with a 500 or, while finishing, throw from the response's `finish` event. Fixed in M5 (PRD-13). |
| **Dashboard** | Handler errors become a 500 for that dashboard request only. | — |
| **Teardown** (`sqlOrbit.close()`, returned dispose functions) | Idempotent, never throws, also when the application logger throws; each teardown step is isolated and logged, and a failing one does not stop the others. Disposing one adapter leaves every other adapter on the same SQLOrbit recording; a driver instrumentation shared by Drizzle and the application stays until both released it. Instance methods are restored when nothing else has wrapped them since; otherwise the wrapper stays and passes everything through. Channel subscriptions and `bindStore` are removed, as are the Knex listeners (instances cloned with `withUserParams()` keep a copy, which does nothing after teardown) and the Sequelize hook. MikroORM loggers already created stay in place and behave exactly as the application logger. Prisma adapters and transactions already created keep their proxy, which passes everything through; nothing is disconnected. better-sqlite3 statements already prepared keep their proxy, which passes everything through; no client or pool is closed. Kysely dialects, drivers and connections keep their proxies, which pass everything through; no Kysely instance is destroyed. | Queries already in flight at teardown may or may not be recorded (at `close()`: not recorded; tested). |

## Query-event lifecycle

```
HTTP request ──► SQLOrbitContextMiddleware (nestjs)
                   │ skip if URL is the dashboard itself
                   │ ctx = beginRequest(method, url)      ← sampling decided once per request
                   │ res.once('finish' | 'close') → endRequest(ctx, status, req.route template)
                   └ context.run(ctx, next)              ← AsyncLocalStorage scope for the rest of the pipeline
                        │ guards, interceptors, pipes, controller …
                        ▼
              repository / query builder / dataSource.query()
                        ▼
TypeORM QueryRunner.query()
   ├─ connection acquired from pool
   ├─ broadcaster: beforeQuery(event)  ──► TypeOrmInstrumentation.beforeQuery
   │                                        push {sql, params ref, performance.now(), Date.now(),
   │                                              context = ALS.getStore()} onto a FIFO per QueryRunner
   ├─ driver round trip (mysql2)
   └─ broadcaster: afterQuery(event)   ──► TypeOrmInstrumentation.afterQuery
                                            pair with the pending entry it provably belongs to
                                            (same runner + SQL + params array; see "Pairing per QueryRunner")
                                            duration = performance.now() − start
                                            sqlOrbit.record({... context captured at start ...})
                        ▼
SQLOrbit.record()  (never throws; internal errors are counted)
   1. disabled?                       → return immediately
   2. sampled out and not slow/failed → count, return (no SQL work done)
   2a. suspended by the overload guard → count, mark the request, return (M3; no SQL work done)
   2b. kept only as slow/failed of an unsampled request: take an exceptionalCapture token, or count,
       mark the request and return (M3; no SQL work done)
   3. normalizeSql()                  → literal-free SQL, fingerprint, statement type
   4. ignoreQueries match?            → count, return
   5. update request counters (queryCount, dbTimeMs, errorCount)
   6. truncate SQL to maxQueryLength; intern fingerprint entry (ref-counted)
   7. classifyError()                 → category + code + redacted message
   8. SELECT only: keyed hash of (raw SQL + parameters) for distinct-parameter counting
   9. push event into the ring buffer (evicts the oldest; releases its fingerprint ref)
   raw SQL and parameter values go out of scope here; they are never stored
                        ▼
Dashboard API request (authenticated) ──► analysis on demand over the retained window
   fingerprints → count / total / avg / p50 / p95 / min / max / slow / errors / endpoints
   requests     → group events by request → per-fingerprint repeats & distinct parameter sets
                → possible-N+1 / repeated-identical warnings with evidence
   endpoints    → per route template: requests, queries/request, DB time, p95, status classes
   timeline + histogram
```

Overload guard (M3): `OverloadMonitor` (core `overload.ts`) runs one unreferenced `setInterval` of 1 s and one
`monitorEventLoopDelay` histogram per SQLOrbit instance, started by the first query or request in the async
context of the instance's construction (an `AsyncResource`), so it never holds a request's context. It holds the
instance through a `WeakRef`, built in a static method so that its closures share no scope with closures that
hold the instance: an instance that is never closed is still collected, and its timer clears itself at the next
tick. Each tick feeds `OverloadGuard.check()` (a pure state machine with the hysteresis, tested with supplied
samples and clocks) and `PendingQueries.expire()` (age limit; entries are kept in admission order, so expiry
stops at the first young one). `close()` stops both. The exceptional budget is a `TokenBucket` with no timer.

Bounded analysis (M3): `analyze()` estimates the build from the counts (`analysisBuildBytes`) and, over
`maxAnalysisBytes`, binary-searches the newest window that fits, assuming every event a distinct fingerprint and
request. The snapshot's `analysis` block reports the scope.

### Why these mechanisms

- **TypeORM subscriber hooks, not monkey-patching.** `beforeQuery`/`afterQuery` are part of
  TypeORM's public `EntitySubscriberInterface`. They fire from `QueryRunner.query()` for every
  statement (repositories, query builder, raw queries, transactions, migrations). No TypeORM file
  or prototype is modified. Verified against typeorm 1.1.2 and 0.3.31.
- **Own timing.** In typeorm 1.1.2 `afterQuery` receives `executionTime` only on success, measured
  with `Date.now()` (1 ms resolution); on failure it is `undefined`. SQLOrbit measures
  `performance.now()` between the two hooks instead. A probe test pins this behaviour.
- **Context captured at `beforeQuery`.** The hook runs in the caller's async context. Capturing
  there (instead of looking up the context in `afterQuery`) keeps attribution correct even if a
  driver resolves its callbacks outside the caller's context.
- **Pairing per QueryRunner.** The hooks carry no identity beyond the runner, the SQL text and the
  parameters reference. In typeorm 0.3.31 and 1.1.2 every driver passes one parameters reference to both
  hooks of a `query()` call, except sql.js, which passes `afterQuery` a copy, or the original array when
  `prepare()` fails. For sql.js the reference therefore identifies nothing and is never used. A completion
  is matched within the in-flight executions it can be: the same reference; without parameters, the others
  without; for sql.js, all with parameters. One pending entry with its SQL: paired, with the request and start
  captured at `beforeQuery`. Several, all of one request: that request, with TypeORM's `executionTime`
  (`ambiguous`). Several requests: no request (`ambiguous`). A start seen by no attachment of the
  lineage: no request (`unpaired`).
  Pending lists live in one per-runner state object (a `WeakMap` keyed by runner, since M5.1 one entry per
  runner instead of one per structure) and are capped per runner (`maxPendingPerRunner`) and,
  together with every other adapter's entries, per SQLOrbit instance (`maxPendingQueries`, `PendingQueries`
  in core): an entry released by either is handled as an evicted one. Since M2 an entry holds no SQL text and
  no parameter values: a seeded 53-bit hash and the length of the text (`pairingKey`), and a number standing
  for the parameters object (from a `WeakMap`), which compare exactly as the text and the reference did,
  barring a hash collision between two different texts of equal length in flight at once. Alongside
  them, each lineage (the successive `instrumentDataSource()` attachments of one SQLOrbit to one
  DataSource, or one subscriber class) counts executions in flight per runner: without parameters, with
  parameters, and per parameters reference, until their `afterQuery`. Since M5.1 the per-reference count
  is keyed by the parameters object's number rather than the object; the first reference in flight on a
  runner is held in plain fields, and a `Map` is created only while two or more are in flight on that
  runner at once. The counts are exactly those of M5. Each attachment also
  counts the executions it saw start; the difference is what it inherited. In a completion's pool:
  - an inherited execution may be the one: not recorded (`discarded`), and one inherited execution is
    counted out, so each costs at most one completion;
  - else, one of its own whose pending entry was released (evicted, or set aside by an earlier ambiguous
    completion) may be the one: recorded without a request, with `executionTime` (`ambiguous`).
  In both cases the matching pending entries are released too, as they can no longer be told apart. No SQL
  text, value or request outlives the attachment that captured it.
- **Detach with executions in flight.** TypeORM delivers `afterQuery` only to subscribers registered at
  that moment. A detached `instrumentDataSource()` attachment whose lineage still counts executions in
  flight therefore stays registered, holding counts only, and removes itself once the count is zero. A
  new attachment replaces it and continues its counts; `close()` removes it at once. A `beforeQuery` whose
  `afterQuery` never comes (a rejecting `beforeQuery` of another subscriber; typeorm 0.3.31 better-sqlite3
  failures) looks in flight forever: nothing in the hooks tells it apart from a running query. That
  subscriber then stays until the next attachment, `close()` or a restart; no further state is kept to
  guess otherwise.
- **Duplicate completions and failing subscribers are outside the design.** Pairing assumes at most one
  `afterQuery` per `beforeQuery`. Some query runners dispatch the success `afterQuery` inside the query's own
  `try`. These are typeorm 1.1.2's MySQL/MariaDB runner (observed on MariaDB 11.4.13 with mysql2 3.24.6), its
  sql.js and better-sqlite3 runners (observed) and its PostgreSQL runner (by source). When another subscriber
  throws synchronously there, the `catch` dispatches `afterQuery` again, as a failure, for the same execution.
  The hooks give that second completion nothing that tells it from another execution's: no execution id or
  shared event object. So it is paired like any completion, and it can take an indistinguishable execution's
  start, which can lead to incorrect attribution later. typeorm 0.3.31's MySQL runner instead dispatches from
  mysql2's result callback, outside its `try`: the exception, or a rejected promise that nothing awaits there,
  escapes to the process (observed on MariaDB). What a failing subscriber causes therefore depends on the
  TypeORM version and driver. SQLOrbit's own hooks never throw, but it cannot contain another subscriber's
  failure. This is documented as unsupported callback behaviour (LIMITATIONS.md), not handled. Detecting
  duplicates would need an identity per execution that TypeORM's public hooks do not carry. More pairing state
  cannot provide one.
- **Removal never splices during a dispatch.** TypeORM's Broadcaster iterates the live
  `dataSource.subscribers` array with `forEach`, and a detach or `close()` can run inside another
  subscriber's hook. Removing an element at or before the dispatching position makes TypeORM skip the next
  subscriber. Every removal therefore marks the subscriber retired (inert, ignored by the idempotency and
  first-subscriber checks) at once, and splices it out of the array it was added to in a microtask, after
  the dispatch. The array is never replaced: other code may hold it.
- **One lineage per initialization.** `initialize()` assigns a new `subscribers` array (typeorm 0.3.31 and
  1.1.2), and `destroy()` drops the driver's runners (the sqlite family's single runner included). An
  attachment and a lineage belong to the array they were made for. When `instrumentDataSource()` finds the
  DataSource's array changed, it releases the earlier attachment and any detached subscriber still counting,
  and starts a new lineage. No execution of the earlier initialization can complete on a runner of the new one.
  Until `initialize()` has replaced the array, the query TypeORM runs while connecting (`SELECT version()` on
  MariaDB) is dispatched to the earlier attachment, which records it like any other query.
- **Two registration paths.** `createSQLOrbitSubscriber(lens)` returns a class for the
  `subscribers` DataSource option. The class is registered with `@EventSubscriber()`, because
  TypeORM silently drops classes in that option that are not in its metadata storage.
  `instrumentDataSource(ds, lens)` appends an instance to the public `dataSource.subscribers`
  array after `initialize()`. It refuses to run before `initialize()`, which replaces that array.
  Registration is idempotent per (DataSource, SQLOrbit): `instrumentDataSource()` adds nothing if
  the DataSource already has a subscriber for that SQLOrbit (a retired one does not count), and at hook time only the first
  subscriber for a SQLOrbit in `dataSource.subscribers` records (TypeORM builds a new event object
  per subscriber, so events cannot be deduplicated by identity). Other DataSources and other SQLOrbit
  instances are unaffected. One subscriber class is created per SQLOrbit, because every class stays
  in TypeORM's global metadata storage.
- **Analysis on demand.** Statistics are recomputed from the bounded store when the retained data
  has changed (≈10–20 ms for 5 000 events of 200 shapes), so results always match the retained
  window exactly and there is no second, separately bounded aggregate structure to keep consistent.
  The last analysis is reused while the store's version (events added, requests finished, reset)
  is unchanged; it is never reused after a change.
- **Bounded snapshot.** The snapshot API returns the top 1 000 fingerprints by total time (plus
  those of listed warnings), the top 500 warnings and endpoints, and an SQL preview (400 characters, plus "…" if cut) per
  list row, with `omitted` counts. Summary counts cover everything retained; full SQL, evidence and
  executions come from the details endpoints. This keeps the worst case (5 000 distinct
  2 000-character statements) at about 1.7 MB instead of 16.6 MB per poll.

## Data model (stored)

| Item | Stored | Bound |
|---|---|---|
| Query event | id, start time, duration, fingerprint ref, engine, success, classified error (redacted), slow flag, parameter **count**, keyed parameter hash (SELECT only, internal), request ref, offset in request | `maxEvents` (default 5 000) |
| Fingerprint entry | normalized SQL (truncated), statement type | ≤ retained events, ref-counted |
| Request record | id, method, normalized path, route template, timings, status, counters | `maxRequests` (default 2 000) |

All three also count against `maxRetainedBytes` (M2): fixed per-object estimates plus 2 bytes per character of
retained text, each shared fingerprint entry and request record counted once (`RETAINED_BYTE_ESTIMATES` in
`store/event-store.ts`). Over the budget the oldest event or request record, by start time, is removed and
counted. A fingerprint entry is inserted with its first event, so a recording that fails earlier leaves none.
Accounted bytes estimate the store's own data; they are not a measurement of the heap or of process memory.

Never stored: raw SQL, parameter values, query results, request bodies, headers, cookies, query strings.
