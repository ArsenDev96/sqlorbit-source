# @sqlorbit/typeorm

[SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme) integration for [TypeORM](https://typeorm.io/):
records everything that goes through `QueryRunner.query()` (repositories, the query builder,
`query()`, statements in transactions) with its duration, outcome and request, for SQLOrbit's
dashboard of slow, repeated and failed queries and possible N+1 patterns. It uses TypeORM's own
`beforeQuery` / `afterQuery` subscriber hooks.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** APIs and defaults may change between alpha versions. The `alpha` dist-tag names the newest
> alpha. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/typeorm@0.1.0-alpha.2 typeorm reflect-metadata mysql2
```

> **On MariaDB or MySQL, turn on restricted capture:** `createSQLOrbit({ capture: 'restricted' })`. SQLOrbit removes values from
> the SQL it shows, but for connections recorded through this package it is **not established** that this always works on these
> servers. The security assessment for this version covers only `@sqlorbit/mysql2` used directly, in named configurations.
> Restricted capture keeps no SQL text: rows show a label, the statement type and timings.
> [Details](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md#sql-confidentiality-protections-and-assurance)

| Requirement | Version |
|---|---|
| Node.js | 22 or 24; **TypeORM 1.1 itself needs Node.js 22.13 or 24.11 or later** |
| `typeorm` (peer, required) | `^0.3.31 \|\| ^1.1.2`; tested 0.3.31 and 1.1.2 |
| Driver and database | tested only with `type: 'mariadb'` (mysql2) on MariaDB 11.4 (last verified: MariaDB 11.4.13, mysql2 3.24.6, TypeORM 0.3.31 and 1.1.2); PostgreSQL, MySQL and SQLite drivers are untested |

## Example

```ts
import 'reflect-metadata';
import { DataSource } from 'typeorm';
import { createSQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { createSQLOrbitSubscriber } from '@sqlorbit/typeorm';

async function main(): Promise<void> {
  const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 }); // on when NODE_ENV is development or test
  const dataSource = new DataSource({
    type: 'mariadb',
    url: process.env.DATABASE_URL, // e.g. mysql://user:password@localhost:3306/app
    entities: [], // your entities
    subscribers: [createSQLOrbitSubscriber(sqlOrbit)],
  });
  await dataSource.initialize();

  const dashboard = await createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } }).listen();

  await dataSource.query('SELECT 42 AS answer');
  console.log(`recorded ${sqlOrbit.store.eventCount} statement(s); dashboard: ${dashboard?.url}`);

  process.once('SIGINT', () => { // keeps running so you can open the dashboard; Ctrl+C stops it
    sqlOrbit.close(); // stops recording and closes the dashboard server
    void dataSource.destroy();
  });
}
void main();
```

Instead of the `subscribers` option you can attach it at runtime, after `initialize()`:
`instrumentDataSource(dataSource, sqlOrbit)` returns a function that detaches it. Using both on one
DataSource still records each statement once. In NestJS, use it with
[`@sqlorbit/nestjs`](https://github.com/ArsenDev96/sqlorbit-source/tree/main/packages/nestjs#readme).

### Without a dashboard, with the production profile (experimental)

```ts
import { createSQLOrbit } from '@sqlorbit/core';
import { instrumentDataSource } from '@sqlorbit/typeorm';
import { DataSource } from 'typeorm';

const sqlOrbit = createSQLOrbit({ profile: 'production', enabled: true, allowInProduction: true });
const dataSource = new DataSource({ type: 'mariadb', url: process.env.DATABASE_URL });
instrumentDataSource(dataSource, sqlOrbit);
// later: sqlOrbit.snapshot(), sqlOrbit.resources().coverage
```

The profile samples 5 % of requests and retains no SQL text (restricted capture); see the
[main README](https://github.com/ArsenDev96/sqlorbit-source#production-profile-experimental). It is experimental,
pending qualification.

## Lifecycle

TypeORM's hooks give a query no identity beyond its query runner, SQL text and parameters array. SQLOrbit
pairs `beforeQuery` with `afterQuery` only where that identifies the query, and it cannot always tell executions
apart. SQLOrbit never attributes a query to another query's request when the lifecycle below is followed,
TypeORM delivers each query at most one `afterQuery`, and no other subscriber's callback fails. Duplicate
completions and failing application subscribers are outside this guarantee.

- **Attach before use.** Use the `subscribers` option, or call `instrumentDataSource()` right after
  `initialize()` and before the DataSource runs queries. A query that started before any SQLOrbit subscriber
  existed cannot be detected, and it can take a later identical query's request.
- **Detach, then re-attach only when quiet.** Detaching releases SQLOrbit's pending SQL, bindings and request
  references at once and stops recording. If queries it saw start are still running, the subscriber stays
  registered with counts only until they finish, then removes itself. Re-attach after that, with no queries
  run in between. Queries run while nothing is attached cannot be seen. A re-attachment while earlier queries
  still run is safe but lossy: completions that may be theirs are not recorded, at most one per earlier query.
  `sqlOrbit.close()` removes everything at once. A removed subscriber does nothing from that moment and leaves
  `dataSource.subscribers` a microtask later, so a detach from inside another subscriber's hook never makes
  TypeORM skip a subscriber.
- **Restart.** After `dataSource.destroy()` and `initialize()`, TypeORM has replaced its subscribers list: call
  `instrumentDataSource()` again. That attaches anew and releases everything left from before the restart.
  The query TypeORM itself runs while `initialize()` connects (`SELECT version()` on MariaDB) still reaches the
  earlier attachment, which records it.
- **Missing `afterQuery`.** If another subscriber's `beforeQuery` rejects, or a better-sqlite3 query fails on
  TypeORM 0.3.31, TypeORM never sends `afterQuery`. SQLOrbit cannot tell this from a query still running.
  Later queries on that runner that cannot be told apart from it are recorded without a request, never
  dropped and never misattributed. These are queries with the same SQL and no parameters, or with the same
  reused parameters array. This lasts until that runner ends. For the sqlite drivers, the runner lasts until
  `dataSource.destroy()`. A detach after such a callback leaves an inert, counting-only subscriber registered
  until the next attachment, `sqlOrbit.close()` or a restart: avoid setups that lose callbacks.
- **Subscriber callbacks must not fail (not supported).** Other TypeORM subscribers' callbacks must not throw
  synchronously or return rejected promises. What TypeORM does when one fails depends on its version and
  driver. Observed on MariaDB 11.4.13 with mysql2 3.24.6:
  - **TypeORM 1.1.2:** a synchronous exception in a successful `afterQuery` makes TypeORM send `afterQuery` a
    second time, as a failure, for the same query. SQLOrbit records that query twice, and request attribution
    becomes unreliable: when indistinguishable queries of the same SQL run on the same runner, a later query's
    request can end up on the wrong event.
  - **TypeORM 0.3.31:** the same exception escaped from mysql2's result callback and terminated the test
    process under default Node.js settings.
  - **A rejected promise is not a safe substitute.** On TypeORM 0.3.31 nothing awaited it, and the unhandled
    rejection terminated the test process under default Node.js settings.

  Details: [LIMITATIONS.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md), "Duplicate
  completions".
- **sql.js** reports either a copy of the parameters or the original array to `afterQuery`, so there SQLOrbit
  identifies a query by its SQL text only. Concurrent queries with the same SQL from different requests get no
  request. Tested with TypeORM's sql.js query runner over a stub database, not with the sql.js package.
- **Pending queries per runner.** `maxPendingPerRunner`, an option of `createSQLOrbitSubscriber()` and
  `instrumentDataSource()`, bounds the queries SQLOrbit holds as started but not finished on one query runner:
  an integer from 1 to 100 000, default 1 000. Past it the oldest is released and counted in `dropped`, and
  its completion is recorded without a request. Any other value, `null` included, throws
  `SQLOrbitConfigError`, also while SQLOrbit is disabled. Across all runners, DataSources and adapters the
  SQLOrbit option `maxPendingQueries` (default 10 000) applies as well: past it the oldest pending entry
  anywhere is released, counted in the SQLOrbit counter `pendingEvicted` (`sqlOrbit.resources()`), and its
  completion is recorded without a request, exactly as for `dropped`. Both bounds count entries, not bytes,
  and neither is a memory budget; the maximum is not a value tested as safe for every workload. Since M2 a
  pending entry holds no SQL text and no parameter values, only a seeded hash and the length of the text, a
  number standing for the parameters object, its start times and its request (before: the text and the
  values, kept for as long as the query did not complete). Since M3 an entry older than the SQLOrbit option
  `maxPendingAgeMs` (default 15 minutes) is released the same way and counted in `pendingExpired`. Separately, at most
  `maxPendingPerRunner` numbers (never fewer than 1 000), and one more, are kept per runner to count executions in
  flight by parameters object, so queries whose completion TypeORM never reports do not add up without bound.
- **While recording is suspended** (SQLOrbit option `overload`), statements are not hashed. A query that starts while
  suspended and completes after recording resumes is recorded without a request.
- **Unsampled requests (M3).** With the SQLOrbit options `sampleRate < 1` and
  `alwaysCaptureSlowAndFailed: false`, a query of an unsampled request keeps no pending entry and its SQL is
  not hashed; it is only counted, and its completion is recognized from those counts and not recorded. With
  `alwaysCaptureSlowAndFailed: true` (the default) every query is still paired, because whether it is slow or
  fails is known only when it completes.
- Details and the meaning of the `unpaired`, `ambiguous`, `discarded` and `dropped` counters:
  [LIMITATIONS.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md).

## What is recorded

- Everything through `QueryRunner.query()`, including failures (code, errno, SQLSTATE kept) and
  transaction control.
- Duration: from TypeORM's `beforeQuery` to `afterQuery` event.
- **Not recorded:** `QueryRunner.stream()`.
- **Do not combine** with `@sqlorbit/pg` or `@sqlorbit/mysql2` on the same connections: each
  statement would be recorded twice. Use one of them per connection.

More: [LIMITATIONS.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md).

## Security

- SQL is stored normalized: literals become `?`, comments are removed; parameter values and driver
  error messages are never stored.
- The dashboard requires a token or your own `authorize`, and answers only to loopback host names
  unless you list others in `allowedHosts`.
- Details: [SECURITY.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md).

## Documentation

[SQLOrbit README](https://github.com/ArsenDev96/sqlorbit-source#readme) ·
[Limitations](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md) ·
[Performance](https://github.com/ArsenDev96/sqlorbit-source/blob/main/PERFORMANCE.md)

License: MIT.
