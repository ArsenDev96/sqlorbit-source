# @sqlorbit/mikro-orm

[SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme) integration for
[MikroORM](https://mikro-orm.io/) 6 and 7 with SQL drivers: records every statement MikroORM runs,
with its duration, outcome and request, for SQLOrbit's dashboard of slow, repeated and failed queries
and possible N+1 patterns. It wraps the logger MikroORM creates from your `loggerFactory` and reads
the `logQuery` calls MikroORM makes for every statement, whether or not query logging is on; nothing
in MikroORM is patched and your logger's output is unchanged.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** APIs and defaults may change between alpha versions. The `alpha` dist-tag names the newest
> alpha. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/mikro-orm@0.1.0-alpha.2 @mikro-orm/core @mikro-orm/postgresql
```

> **On MariaDB or MySQL, turn on restricted capture:** `createSQLOrbit({ capture: 'restricted' })`. SQLOrbit removes values from
> the SQL it shows, but for connections recorded through this package it is **not established** that this always works on these
> servers. The security assessment for this version covers only `@sqlorbit/mysql2` used directly, in named configurations.
> Restricted capture keeps no SQL text: rows show a label, the statement type and timings.
> [Details](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md#sql-confidentiality-protections-and-assurance)

Use `@mikro-orm/mariadb` (or `@mikro-orm/mysql`) for MySQL/MariaDB.

| Requirement | Version |
|---|---|
| Node.js | 22 or 24; **MikroORM 7 itself needs Node.js 22.17 or later** |
| `@mikro-orm/core` (optional peer: install it yourself) | `^6.6.14 \|\| ^7.0.14`; tested 6.6.14, 7.0.14 and 7.2.5 |
| Drivers and databases | tested: `@mikro-orm/postgresql` with PostgreSQL 17, `@mikro-orm/mariadb` with MariaDB 11.4 |

Earlier MikroORM versions have published advisories of their own and are not supported. Every
MikroORM 6 release of `@mikro-orm/mariadb` and `@mikro-orm/mysql` pins a driver with high-severity
advisories: prefer MikroORM 7 for MySQL/MariaDB.

## Example

MikroORM 7 is published as an ES module; the SQLOrbit packages are imported from ES modules by name.

```js
// app.mjs
import { DefaultLogger } from '@mikro-orm/core';
import { MikroORM } from '@mikro-orm/postgresql';
import { createSQLOrbit } from '@sqlorbit/core';
import { createSQLOrbitHttp } from '@sqlorbit/http';
import { instrumentMikroOrm } from '@sqlorbit/mikro-orm';

const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 }); // on when NODE_ENV is development or test
const so = instrumentMikroOrm(sqlOrbit, {
  engine: 'postgresql', // or 'mysql' / 'mariadb': MikroORM does not tell its logger
  loggerFactory: (options) => new DefaultLogger(options), // the factory you would otherwise use
});
const orm = await MikroORM.init({
  clientUrl: process.env.DATABASE_URL,
  entities: [], // your entities
  discovery: { warnWhenNoEntities: false },
  loggerFactory: so.loggerFactory,
});
const dashboard = await createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } }).listen();

await orm.em.fork().execute('select 42 as answer');
console.log(`recorded ${sqlOrbit.store.eventCount} statement(s); dashboard: ${dashboard?.url}`);

process.once('SIGINT', () => { // keeps running so you can open the dashboard; Ctrl+C stops it
  sqlOrbit.close(); // stops recording; MikroORM's logger keeps working as your own
  void orm.close();
});
```

```bash
export SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
NODE_ENV=development DATABASE_URL=postgres://user:password@localhost:5432/app node app.mjs
```

To attribute statements to your application's endpoints, mount the dashboard in your server with
[`@sqlorbit/http`](https://github.com/ArsenDev96/sqlorbit-source/tree/main/packages/http#readme) or use
`@sqlorbit/nestjs`.

## What is recorded

- Every statement MikroORM runs through its connection and logs with a duration: EntityManager
  operations on any fork, flushes, `em.execute()`, query builders, schema statements, failures.
- Durations are MikroORM's own whole-millisecond `took` values and **include pool wait**.
- **Failed statements are recorded without a reason** (MikroORM gives its logger none).
- **Not recorded:** `begin` / `commit` / `rollback` and savepoints (logged without a duration),
  `em.stream()`, Kysely (`em.getKysely()`) or Knex (`em.getKnex()`) used directly.
- With the `mysql` or `mariadb` engine, `@sqlorbit/mysql2` cannot be attached to the same SQLOrbit
  instance (refused at setup). On PostgreSQL, `@sqlorbit/pg` on your own pools is fine, but on
  MikroORM's own pool it records each statement twice.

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
