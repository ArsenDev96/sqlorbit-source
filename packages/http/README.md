# @sqlorbit/http

Request attribution and the protected dashboard of [SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme)
for any Node.js HTTP server: plain `node:http`, Express, Fastify or anything built on them. It opens
a request scope for every request, so each SQL statement is attributed to the endpoint that ran it,
and serves the dashboard under `/__sqlorbit/`, or on its own loopback port.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** APIs and defaults may change between alpha versions. The `alpha` dist-tag names the newest
> alpha. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/http@0.1.0-alpha.2 @sqlorbit/pg@0.1.0-alpha.2 pg
```

Replace `@sqlorbit/pg pg` with the integration and library you use. `@sqlorbit/dashboard` is
installed with `@sqlorbit/http`.

| Requirement | Version |
|---|---|
| Node.js | 22 or 24 (`^22.0.0 \|\| ^24.0.0`) |
| Peer dependencies | none; no web framework is required |
| Tested with | `node:http`, Express 5, Fastify 5 |

## Example: plain `node:http`

```js
const http = require('node:http');
const { Pool } = require('pg');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');
const { instrumentPg } = require('@sqlorbit/pg');

const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 100 }); // on when NODE_ENV is development or test
const pool = new Pool({ connectionString: process.env.DATABASE_URL });
instrumentPg(pool, sqlOrbit);

// Required: a random secret of at least 24 characters, and/or auth.authorize(req).
const so = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } });
const sqlOrbitMiddleware = so.middleware(); // serves /__sqlorbit/ and scopes every other request

http.createServer((req, res) => sqlOrbitMiddleware(req, res, async () => {
  if (req.url?.startsWith('/users/')) {
    so.setRoute(req, '/users/:id'); // optional: group requests by route template
    const { rows } = await pool.query('SELECT * FROM users WHERE id = $1', [req.url.slice(7)]);
    res.end(JSON.stringify(rows));
    return;
  }
  res.statusCode = 404;
  res.end();
})).listen(3000);
```

Open `http://localhost:3000/__sqlorbit/` and sign in with the token. Statements run while a request
is handled are attributed to it, including after `await`; statements outside requests (startup,
jobs) are recorded without one.

## Example: Express

```js
const express = require('express');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');

const sqlOrbit = createSQLOrbit();
const so = createSQLOrbitHttp(sqlOrbit, {
  auth: { token: process.env.SQLORBIT_TOKEN },
  clientAddress: (req) => req.socket.remoteAddress, // behind a proxy: set 'trust proxy' and use Express's req.ip
});

const app = express();
app.use(so.middleware()); // before your routes; Express route templates are detected
app.get('/users/:id', (req, res) => res.json({ id: req.params.id }));
app.listen(3000);
```

## Example: Fastify

```js
const Fastify = require('fastify');
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');

const sqlOrbit = createSQLOrbit();
const so = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } });
const app = Fastify();

app.addHook('onRequest', (request, reply, done) => {
  if (so.isDashboardRequest(request.raw)) {
    reply.hijack();
    void so.handleDashboard(request.raw, reply.raw);
    return;
  }
  so.trackRequest(request.raw, reply.raw, done);
});
app.addHook('preHandler', (request, reply, done) => {
  if (request.routeOptions.url) so.setRoute(request.raw, request.routeOptions.url);
  done();
});
app.get('/users/:id', async (request) => ({ params: request.params }));
void app.listen({ port: 3000 });
```

## Example: separate dashboard server

```js
const { createSQLOrbit } = require('@sqlorbit/core');
const { createSQLOrbitHttp } = require('@sqlorbit/http');

async function main() {
  const sqlOrbit = createSQLOrbit();
  const so = createSQLOrbitHttp(sqlOrbit, { auth: { token: process.env.SQLORBIT_TOKEN } });
  const dashboard = await so.listen(); // 127.0.0.1, ephemeral port; undefined when SQLOrbit is off
  console.log(dashboard?.url); // e.g. http://127.0.0.1:41231/__sqlorbit/
}
void main();
```

A separate server sees no application requests, so statements are recorded without endpoints unless
you also use `so.middleware()` or `so.trackRequest()`. Binding to anything but loopback needs
`allowRemote: true` in the `createSQLOrbitHttp()` options and the name clients use in `allowedHosts`.

## Options

| Option | Default | Meaning |
|---|---|---|
| `dashboard` | `true` (`false` when the SQLOrbit instance uses `profile: "production"`) | `false`: request tracking only (M4). No dashboard handler, files, authentication, sessions or limiters are created, nothing below `path` is served or reserved, and `listen()` starts no server. `http.dashboard` tells whether it is served |
| `auth.token` / `auth.authorize` | none | At least one is required when SQLOrbit is enabled and the dashboard is served |
| `auth.sessionTtlMs` / `auth.cookieSecure` / `auth.maxFailedLogins` | 8 h / auto / 10 | Session settings: an integer from 1 000 ms to 7 days / auto, true or false / an integer from 1 to 1 000. Other values refuse to start. `auto` follows Express's `req.secure` (`trust proxy`) or the TLS socket; behind a TLS proxy without Express, set `cookieSecure: true` |
| `allowRemote` | `false` | Serve dashboard requests that are not local. By default, the middleware and every `listen()` server refuse a connection whose peer address is not loopback, or that carries a proxy forwarding header, with 403 before anything else. Needed in Docker, behind a reverse proxy or tunnel, and for remote use; restrict who can reach the dashboard first ([Remote access](#remote-access)) |
| `allowedHosts` | `localhost`, `127.0.0.1`, `[::1]` | Host names the dashboard answers to; replaces the default. An array without holes; invalid or missing entries refuse to start |
| `path` | `/__sqlorbit` | Mount path, as the server receives it |
| `clientAddress` | TCP peer address | Address used to limit failed logins |
| `route` | Express route if present | Route template for a request |
| `secure` | Express `req.secure`, else TLS socket | Whether the request arrived over HTTPS |
| `logger` | `console` | Object with `warn` and `error` functions, optional `info` |

`clientAddress`, `route`, `secure` and `logger` are type-checked when `createSQLOrbitHttp()` runs,
whether or not SQLOrbit is enabled: a wrong type throws `SQLOrbitConfigError` at startup.

## Limitations

- One request scope per request, per SQLOrbit instance; statements in timers or queues created
  outside a request are recorded without one.
- Each process has its own data, sessions and login limits; a load balancer that spreads one user
  over several processes shows different data per process.
- The dashboard serves local connections only unless `allowRemote: true`. That is not the same as
  binding your application to loopback: the application still answers on every interface
  `listen()` binds, and only the dashboard refuses. In Docker, the host's connection to a
  published port is not local inside the container.
- Route templates under a router prefix come from the mount pattern (`app.use('/:key', router)`
  is recorded as `/:key/...`). RegExp mounts, and routers other than Express 5's, become `:param`.
- A program on the same machine that relays requests without adding `X-Forwarded-For` makes its
  clients look local. Keep such proxies on loopback (SECURITY.md, "What the check cannot see").
- Behind a reverse proxy (which needs `allowRemote: true`), the dashboard sees the proxy's `Host`:
  forward the original one and list it in `allowedHosts`.
- More: [LIMITATIONS.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md).

## Security

- Authentication is mandatory when enabled: a generated token
  (`node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"`) or your own
  `authorize(req)` based on who the user is, never on the client address.
- Host names outside `allowedHosts` are refused before authentication (DNS rebinding protection);
  `X-Forwarded-Host` is never read.
- Failed logins are limited per client address; sessions are `HttpOnly; SameSite=Strict` with CSRF
  checks; responses carry a strict Content Security Policy.
- Outside `development` and `test`, SQLOrbit stays off unless `enabled: true` and
  `allowInProduction: true` are both set on the instance.
- Details: [SECURITY.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md).

## Remote access

To open the dashboard from another machine, prefer an SSH tunnel to its loopback port
(`ssh -N -L 41231:127.0.0.1:41231 user@server`). The tunnel's connections are local, so it needs no
option. Anything else needs `allowRemote: true`, which turns off the local-only check for the
middleware and every `listen()` server.

- **What `allowRemote: true` exposes.** Everyone who can reach the dashboard can open the login
  form and spend the failed-login budget:
  - ten wrong tokens from one client address lock new logins from that address, including clients
    behind the same NAT, out for up to 15 minutes;
  - while the limiter's address table is full, a client in your IPv4 /24 or IPv6 /48 can lock out
    that network's new logins;
  - wrong tokens from more than 4 096 networks lock out every new login, including the right
    token.

  Signed-in sessions keep working. At the default `auth.maxFailedLogins` (10), at most 50 970 wrong
  tokens are checked per 15-minute window across all clients.
- **What still applies:** the `allowedHosts` check, authentication, session expiry, CSRF and origin
  checks, the login and API limiters and the `Secure` cookie rules. Forwarding headers are never
  trusted; they affect the limiter only through your `clientAddress`.
- **Restrict who can reach it** with one of:
  - a VPN: bind only to the VPN interface (`so.listen({ host: '<VPN address>', port })`) and list
    the name clients use in `allowedHosts`;
  - an authenticated reverse proxy: it authenticates every request before forwarding it, in
    addition to the SQLOrbit token. It terminates TLS and forwards `Host`; set
    `auth: { cookieSecure: true }`.
- Never bind the dashboard, or an application that mounts it, to a public interface. In Docker,
  publish the port on the host's loopback only (`-p 127.0.0.1:3000:3000`).
- A `clientAddress` that reads a request header lets whoever writes that header choose their
  limiter identity. Read only a value that your own proxy sets.
- Setups and the full trade-off:
  [SECURITY.md, "Network exposure and remote access"](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md#network-exposure-and-remote-access).

## Documentation

[SQLOrbit README](https://github.com/ArsenDev96/sqlorbit-source#readme) ·
[Security](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md) ·
[Limitations](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md)

License: MIT.
