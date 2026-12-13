# @sqlorbit/mysql2

[SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme) integration for
[mysql2](https://sidorares.github.io/node-mysql2/docs): records the SQL statements of mysql2
connections and pools with their duration, outcome and request, for SQLOrbit's dashboard of slow,
repeated and failed queries and possible N+1 patterns. It subscribes to mysql2's own
`diagnostics_channel` tracing events, so nothing is patched.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** `0.1.0-alpha.1` is the only published SQLOrbit release. The `alpha` and `latest` dist-tags both
> point to it today; that will change once later versions ship. APIs and defaults may change between
> alpha versions. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.1 @sqlorbit/http@0.1.0-alpha.1 @sqlorbit/mysql2@0.1.0-alpha.1 mysql2
```

| Requirement | Version |
|---|---|
| Node.js | 22 or 24 (`^22.0.0 \|\| ^24.0.0`) |
| `mysql2` (optional peer: install it yourself) | `^3.22.0`; tested 3.22.0 and 3.24.6 |
| Database | tested with MariaDB 11.4; the encoding rules also on MariaDB 10.11 and MySQL 8.0 and 8.4 |

mysql2 3.20.0–3.21.x also work but are not supported: they have a high-severity advisory
(GHSA-3f6p-5ww8-9rcr). Versions before 3.20.0 publish no tracing events and are refused.

## Example

```js
const mysql = require('mysql2/promise');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentMysql2 } = require('@sqlorbit/mysql2');

async function main() {
  const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 }); // on when NODE_ENV is development or test
  instrumentMysql2(sqlOrbit, { engine: 'mariadb' }); // 'mysql' (the default) for MySQL servers

  const pool = mysql.createPool(process.env.DATABASE_URL ?? ''); // e.g. mysql://user:password@localhost:3306/app
  const dashboard = await createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } }).listen();

  await pool.query('SELECT ? AS answer', [42]);
  console.log(`recorded ${sqlOrbit.store.eventCount} statement(s); dashboard: ${dashboard?.url}`);

  process.once('SIGINT', () => { // keeps running so you can open the dashboard; Ctrl+C stops it
    sqlOrbit.close(); // unsubscribes and closes the dashboard server
    void pool.end();
  });
}
void main();
```

```bash
export SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
NODE_ENV=development DATABASE_URL=mysql://user:password@localhost:3306/app node app.js
```

To attribute statements to your application's endpoints, mount the dashboard in your server with
[`@sqlorbit/http`](https://github.com/ArsenDev96/sqlorbit-source/tree/main/packages/http#readme) or use
`@sqlorbit/nestjs`.

## Non-ASCII statements

mysql2's tracing events carry no connection, so SQLOrbit cannot see a connection's character set, and never assumes one. A statement is read only up to its first non-ASCII character, and the rest shows `/* rest redacted: encoding not verified */`. The row is marked withheld and feeds no N+1 or repeated-query finding; counts, timing, slow-query detection, error categories and request attribution stay. Statements in ASCII lose nothing, on any connection.

Values you pass as parameters to `query()` are written into the SQL text by mysql2 before SQLOrbit sees it, so a non-ASCII value cuts the statement there. With `execute()` (server-side prepared statements) the values travel separately and the SQL text keeps its whole structure.

**Removed: `verifyMysql2ClientEncoding()` and the `mysqlClientEncoding` option (SRC-01, K-1).** They declared UTF-8 for every MariaDB and MySQL connection of the process, and a connection's character set can change in ways SQLOrbit cannot see, so the declaration could become wrong unseen. Both now throw a `SQLOrbitConfigError` (the function rejects, and sends nothing to the connection). Remove the call or option; nothing replaces it. See [LIMITATIONS.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md).

## What is recorded

- `query()` and `execute()` on connections and pools, the promise API and `.stream()`.
- **Every mysql2 connection in the process** is recorded, since tracing is process-wide; narrow it
  with `instrumentMysql2(sqlOrbit, { filter: ({ database }) => database === 'app' })`.
- Duration: mysql2's tracing events, pool wait excluded. Failures keep errno, code and SQLSTATE.
- **Not recorded:** `connection.prepare()` + `statement.execute()` and non-query commands.
- Refused at setup: together with `@sqlorbit/mikro-orm` on a MySQL/MariaDB engine, or with a
  mysql2-based Prisma adapter (each statement would be recorded twice).

More: [LIMITATIONS.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md).

## Security

- SQL is stored normalized: literals become `?`, comments are removed; parameter values and driver
  error messages are never stored.
- The dashboard requires a token or your own `authorize`, and answers only to loopback host names
  unless you list others in `allowedHosts`.
- mysql2 3.22.0–3.23.0 have a moderate advisory (GHSA-rgwj-5xj2-c3m3, compressed protocol); it is in
  your application's dependencies, not SQLOrbit's. Details:
  [SECURITY.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md).

## Documentation

[SQLOrbit README](https://github.com/ArsenDev96/sqlorbit-source#readme) ·
[Limitations](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md) ·
[Performance](https://github.com/ArsenDev96/sqlorbit-source/blob/main/PERFORMANCE.md)

License: MIT.
