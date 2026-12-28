# @sqlorbit/nestjs

[SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme) module for [NestJS](https://nestjs.com/) 11
on the Express platform: mounts the protected dashboard at `/__sqlorbit/` (relative to any global
prefix) and opens a request scope for every request, so each SQL statement is attributed to the
route that ran it. It records nothing by itself: add the integration for your database library, for
example `@sqlorbit/typeorm`, on the same SQLOrbit instance.

SQLOrbit is a development-first diagnostic tool: it is on by default only when `NODE_ENV` is
`development` or `test`, and it is not an always-on production monitor.

> **Alpha.** APIs and defaults may change between alpha versions. The `alpha` dist-tag names the newest
> alpha. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

```bash
npm install --save-exact @sqlorbit/core@0.1.0-alpha.2 @sqlorbit/nestjs@0.1.0-alpha.2 @sqlorbit/typeorm@0.1.0-alpha.2
```

> **On MariaDB or MySQL, turn on restricted capture:** `createSQLOrbit({ capture: 'restricted' })`. SQLOrbit removes values from
> the SQL it shows, but for connections recorded through an ORM package it is **not established** that this always works on these
> servers. The security assessment for this version covers only `@sqlorbit/mysql2` used directly, in named configurations.
> Restricted capture keeps no SQL text: rows show a label, the statement type and timings.
> [Details](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md#sql-confidentiality-protections-and-assurance)

`@sqlorbit/http` and `@sqlorbit/dashboard` are installed with it. Your application already has the
NestJS peers.

| Requirement | Version |
|---|---|
| Node.js | 22 or 24 (`^22.0.0 \|\| ^24.0.0`) |
| `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express` (peers) | `^10.4.17 \|\| ^11.0.0`; tested 10.4.17, 10.4.22, 11.0.0 and 11.2.8 |
| `reflect-metadata` (peer) | `^0.1.13 \|\| ^0.2.2`; tested 0.1.13 and 0.2.2 |
| `rxjs` (peer) | `^7.1.0`; tested 7.1.0 and 7.8.2 |
| TypeScript | `@types/express` 5 (type-checked with NestJS 10.4.17, 10.4.22 and 11.0.0) or 4 (type-checked with NestJS 10.4.17) |

NestJS 10 runs on Express 4 and NestJS 11 on Express 5; both are supported. NestJS before 10.4.17
(10.0.0's own type declarations do not type-check), NestJS 12 (ES modules only) and the Fastify
platform are not supported.

## Example

```ts
// app.module.ts
import { Module } from '@nestjs/common';
import { createSQLOrbit } from '@sqlorbit/core';
import { SQLOrbitModule } from '@sqlorbit/nestjs';

// One instance shared by the dashboard and the database integration
// (e.g. createSQLOrbitSubscriber(sqlOrbit) from @sqlorbit/typeorm in your DataSource options).
export const sqlOrbit = createSQLOrbit({ slowQueryThresholdMs: 200 }); // on when NODE_ENV is development or test

@Module({
  imports: [
    SQLOrbitModule.forRoot({
      sqlOrbit,
      // Required: a random secret of at least 24 characters, and/or your own authorize(req).
      auth: { token: process.env.SQLORBIT_TOKEN },
    }),
    // ...your existing modules
  ],
})
export class AppModule {}
```

```bash
export SQLORBIT_TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
NODE_ENV=development npm run start
# open http://localhost:3000/__sqlorbit/ and sign in with the token
```

### Using your application's authorization

```ts
import { Injectable, Module, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { createSQLOrbit } from '@sqlorbit/core';
import { SQLOrbitModule } from '@sqlorbit/nestjs';

@Injectable()
class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const request = context.switchToHttp().getRequest<{ user?: { roles?: string[] } }>();
    return request.user?.roles?.includes('admin') === true;
  }
}

@Module({
  imports: [
    SQLOrbitModule.forRoot({
      sqlOrbit: createSQLOrbit(),
      auth: { authorize: (req) => (req as { user?: { roles?: string[] } }).user?.roles?.includes('admin') === true },
      guards: [AdminGuard], // optional: your guards, applied to every dashboard route
      allowedHosts: ['app.example.com', 'localhost'], // host names the dashboard answers to
    }),
  ],
})
export class AppModule {}
```

Base `authorize` and guards on who the user is, never on the client address. `decorators` (for
example a `@Public()` marker for a global guard) and `imports` (modules your guards need) are also
accepted.

## Options

`sqlOrbit` (or `options` to create one), `dashboard` (default `true`, `false` when the instance uses
`profile: "production"`; with `false` the module registers no route and only opens a request scope for every
request, M4), `auth` (required while the dashboard is served), `allowedHosts`, `allowRemote` (default `false`: only
local connections), `path` (default `__sqlorbit`),
`guards`, `decorators` and `imports`. Startup warnings go through Nest's logger. The SQLOrbit
instance is injectable with the `SQLORBIT` token.

`forRoot()` checks these when it runs, whether or not SQLOrbit is enabled: `dashboard` must be a boolean, `path` must be a string,
and `allowedHosts`, `guards`, `decorators` and `imports` must be arrays without holes whose entries
are host names, guard classes or objects with `canActivate()`, decorator functions and modules.
Anything else throws `SQLOrbitConfigError` at startup.

## Limitations

- Request attribution covers HTTP requests on the Express platform; WebSocket and microservice
  handlers, and work started outside a request, are recorded without one.
- One process, one in-memory store: each instance of a scaled application shows its own data.
- More: [LIMITATIONS.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md).

## Security

- Authentication is mandatory when enabled; hosts outside `allowedHosts` (loopback by default) are
  refused before guards and authentication; failed logins are limited per client address.
- The dashboard serves local connections only unless `allowRemote: true`. A connection whose peer
  address is not loopback, or a request with a proxy forwarding header, gets 403 in SQLOrbit's
  dashboard middleware before any guard, whatever `trust proxy` says. That middleware is bound to
  the dashboard controller's own routes, so it applies with any global prefix. After
  `sqlOrbit.close()`, dashboard routes answer 404. Your application still listens where
  `app.listen()` binds it. Docker and reverse proxies need `allowRemote: true`; see
  [SECURITY.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md#network-exposure-and-remote-access).
- Outside `development` and `test`, SQLOrbit stays off unless `enabled: true` and
  `allowInProduction: true` are both set on the instance.
- NestJS's own pinned dependencies (`multer`, `path-to-regexp`, `body-parser`) have high-severity
  advisories in many 11.x releases and in every 10.x release (no NestJS 10 release pins patched
  `multer` or `body-parser`); they belong to your application, not to SQLOrbit. NestJS 11.2.9 or later
  is recommended: it pins the patched `multer` 2.5.0 (GHSA-q7qp-rjg7-q26m). Details: [SECURITY.md](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md).

## Remote access

To open the dashboard from another machine, prefer an SSH tunnel to the application's port
(`ssh -N -L 3000:127.0.0.1:3000 user@server`). The tunnel's connections are local, so it needs no
option. Anything else needs `allowRemote: true` in `forRoot()`, which turns off the local-only check
for the dashboard routes.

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
- **What still applies:** the `allowedHosts` check, guards, authentication, session expiry, CSRF and
  origin checks, the login and API limiters and the `Secure` cookie rules. Forwarding headers are
  never trusted; they affect the limiter only through Express's `req.ip`, which follows your
  `trust proxy` setting. Set it to exactly your proxies' addresses.
- **Restrict who can reach it** with one of:
  - a VPN: bind the application only to the VPN interface (`app.listen(3000, '<VPN address>')`)
    and list the name clients use in `allowedHosts`;
  - an authenticated reverse proxy: it authenticates every request before forwarding it, in
    addition to the SQLOrbit token. It terminates TLS and forwards `Host`; set
    `auth: { cookieSecure: true }`, or let `trust proxy` set `req.secure`.
- Never bind an application with `allowRemote: true` to a public interface. In Docker, publish the
  port on the host's loopback only (`-p 127.0.0.1:3000:3000`).
- Setups and the full trade-off:
  [SECURITY.md, "Network exposure and remote access"](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md#network-exposure-and-remote-access).

## Documentation

[SQLOrbit README](https://github.com/ArsenDev96/sqlorbit-source#readme) ·
[Security](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md) ·
[Limitations](https://github.com/ArsenDev96/sqlorbit-source/blob/main/LIMITATIONS.md)

License: MIT.
