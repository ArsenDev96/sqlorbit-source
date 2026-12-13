# @sqlorbit/dashboard

The prebuilt browser dashboard of [SQLOrbit](https://github.com/ArsenDev96/sqlorbit-source#readme)
(vanilla TypeScript compiled to one script and one stylesheet, no runtime dependencies) and a small
loader that reads it into memory.

You normally do not install or use it directly: `@sqlorbit/http` and `@sqlorbit/nestjs` depend on it
and serve it behind their authentication.

> **Alpha.** `0.1.0-alpha.1` is the only published SQLOrbit release. The `alpha` and `latest` dist-tags both
> point to it today; that will change once later versions ship. APIs and defaults may change between
> alpha versions. The install commands below pin this version with `--save-exact`; use the same
> version for every `@sqlorbit/*` package.

## Install

```bash
npm install --save-exact @sqlorbit/dashboard@0.1.0-alpha.1
```

| Requirement | Version |
|---|---|
| Node.js | 22 or 24 (`^22.0.0 \|\| ^24.0.0`) |
| Peer dependencies | none |

## Example

For custom integrations that serve the dashboard themselves, for example through
`DashboardHandler` from `@sqlorbit/core`:

```js
const { loadDashboardAssets } = require('@sqlorbit/dashboard');

const assets = loadDashboardAssets(); // index.html, app.js, app.css, favicon.svg
for (const name of assets.names()) {
  const asset = assets.get(name);
  console.log(name, asset?.contentType, asset?.body.length);
}
```

## Notes

- The page polls the dashboard API every 5 seconds while auto-refresh is on, the page is visible and
  no details panel is open.
- It loads nothing from other origins and runs under a strict Content Security Policy set by the
  handler. It stores one display preference (whether the explanatory notice is collapsed) in the
  browser's `localStorage`.
- Serve it only through `@sqlorbit/http`, `@sqlorbit/nestjs` or `DashboardHandler`, which enforce
  authentication and allowed hosts; the files themselves contain no data.

## Documentation

[SQLOrbit README](https://github.com/ArsenDev96/sqlorbit-source#readme) ·
[Security](https://github.com/ArsenDev96/sqlorbit-source/blob/main/SECURITY.md)

License: MIT.
