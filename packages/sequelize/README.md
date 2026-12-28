# @sqlorbit/sequelize

[SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme) integration for
[Sequelize 6](https://sequelize.org/): records every statement that goes through
`sequelize.query()` (model operations, raw queries, the query interface, transactions) with its
duration, outcome and request, for SQLOrbit's dashboard of slow, repeated and failed queries and
possible N+1 patterns. It adds one `beforeQuery` hook; your `logging` and `benchmark` settings are
not used or changed.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** APIs and defaults may change between alpha versions. The `alpha` dist-tag names the newest
> alpha. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/sequelize@0.1.0-alpha.2 sequelize pg
```

> **On MariaDB or MySQL, turn on restricted capture:** `createSQLOrbit({ capture: 'restricted' })`. SQLOrbit removes values from
> the SQL it shows, but for connections recorded through this package it is **not established** that this always works on these
> servers. The security assessment for this version covers only `@sqlorbit/mysql2` used directly, in named configurations.
> Restricted capture keeps no SQL text: rows show a label, the statement type and timings.
> [Details](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md#sql-confidentiality-protections-and-assurance)

Use `mysql2` instead of `pg` for MySQL/MariaDB.

| Requirement | Version |
|---|---|
| Node.js | 22 or 24 (`^22.0.0 \|\| ^24.0.0`) |
| `sequelize` (optional peer: install it yourself) | `^6.37.8`; tested 6.37.8 |
| Dialects and databases | tested: `postgres` with PostgreSQL 17, `mysql` with MariaDB 11.4 |

Sequelize 6.29.0–6.37.7 also work but are not supported: every one of them has a high-severity SQL
injection advisory (GHSA-6457-6jrx-69cr). Sequelize 7 (`@sequelize/core`) and 6.x before 6.29.0 are
refused at setup.

## Example

```js
const { Sequelize } = require('sequelize');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentSequelize } = require('@sqlorbit/sequelize');

async function main() {
  const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 }); // on when NODE_ENV is development or test
  const sequelize = new Sequelize(process.env.DATABASE_URL ?? '', { logging: false });
  instrumentSequelize(sequelize, sqlOrbit); // returns a function that removes the hook

  const dashboard = await createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } }).listen();

  await sequelize.query('SELECT 42 AS answer');
  console.log(`recorded ${sqlOrbit.store.eventCount} statement(s); dashboard: ${dashboard?.url}`);

  process.once('SIGINT', () => { // keeps running so you can open the dashboard; Ctrl+C stops it
    sqlOrbit.close(); // removes the hook and closes the dashboard server
    void sequelize.close();
  });
}
void main();
```

```bash
export SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
NODE_ENV=development DATABASE_URL=postgres://user:password@localhost:5432/app node app.js
```

To attribute statements to your application's endpoints, mount the dashboard in your server with
[`@sqlorbit/http`](https://github.com/ArsenDev96/sqlorbit-source/tree/main/packages/http#readme) or use
`@sqlorbit/nestjs`.

## What is recorded

- Everything through `sequelize.query()`: model operations, raw queries (replacements and bind),
  the query interface and `sync()`, `START TRANSACTION` / `COMMIT` / `ROLLBACK`, failed statements;
  also with `logging: false` or `hooks: false`.
- Duration: around Sequelize's query execution, including its result processing.
- **Not recorded:** statements Sequelize sends directly when it opens a connection (session settings,
  type lookups).
- With `@sqlorbit/pg` or `@sqlorbit/mysql2` on the same SQLOrbit instance, each statement is still
  recorded once. Exception: statements without bind parameters that Sequelize rewrites before the
  driver call (`prependSearchPath`, `minifyAliases`) are recorded twice; use one integration then.

More: [LIMITATIONS.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md).

## Security

- SQL is stored normalized: literals become `?`, comments are removed; parameter values and driver
  error messages are never stored.
- The dashboard requires a token or your own `authorize`, and answers only to loopback host names
  unless you list others in `allowedHosts`.
- Sequelize 6 depends on `uuid` 8, which has a moderate advisory that Sequelize's calls do not reach.
  Details: [SECURITY.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md).

## Documentation

[SQLOrbit README](https://github.com/ArsenDev96/sqlorbit-source#readme) ·
[Limitations](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md) ·
[Performance](https://github.com/ArsenDev96/sqlorbit-source/blob/main/PERFORMANCE.md)

License: MIT.
