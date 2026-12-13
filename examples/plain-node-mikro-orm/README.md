# Example: plain Node.js + MikroORM + PostgreSQL

A `node:http` server using MikroORM 7 (`@mikro-orm/postgresql`), with SQLOrbit attached through
`@sqlorbit/mikro-orm`'s logger factory. No web framework, no NestJS. It is an ES module, because
MikroORM 7 is published as ESM only (and needs Node.js 22.17 or later). It has endpoints that
produce what the dashboard should show:

| Endpoint | What SQLOrbit shows |
|---|---|
| `GET /items/:id` | one query per request, attributed to the route |
| `GET /orders` | a possible N+1 (one query per line) |
| `GET /settings` | an identical query repeated within one request |
| `GET /slow` | a slow query (threshold 100 ms) |
| `GET /transfer` | the UPDATE and SELECT inside a transaction (MikroORM logs `begin`/`commit` without a duration, so they are not recorded) |

This application installs the published `0.1.0-alpha.1` packages, so it runs outside this
repository: copy the folder, run `npm install` and start it against PostgreSQL. The
project's own test, `npm run test:standalone:mikro-orm`, installs it from packed tarballs instead. In bash
(in PowerShell, set each variable with `$env:NAME = '…'` instead of `export`):

```sh
npm install
export PGHOST=127.0.0.1 PGPORT=5432 PGUSER=… PGPASSWORD=… PGDATABASE=…
export SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
NODE_ENV=development node app.js
```

The app prints `LISTENING <port>` (set `PORT` to choose the port). Open
`http://127.0.0.1:<port>/__sqlorbit/` and sign in with the token. With any other
`NODE_ENV`, SQLOrbit stays disabled, `instrumentMikroOrm` hands back your own logger factory
unchanged, and the dashboard URL is the application's own 404. Ctrl+C shuts down cleanly:
`sqlOrbit.close()` stops recording, then the server and MikroORM close.

Durations come from MikroORM (whole milliseconds, including any wait for a pooled connection), and
failed queries are recorded without a reason; see `LIMITATIONS.md`. Only MikroORM 7.2.5 is run with
this example; the adapter itself is also tested with MikroORM 6.
