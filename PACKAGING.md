# Packaging

How the 13 `@sqlorbit/*` packages are built, what their tarballs contain and how that is verified
(release gates G8 and G9). Nothing has been published: every package is `"private": true` until
publication is approved (gate G10). Internal records named here (for example
the release procedure) are not published ([README.md](README.md#documentation)).

## Packages

| Package | Packed | Files | Runtime dependencies | Peer dependencies |
|---|---|---|---|---|
| `@sqlorbit/core` | 71.7 kB | 41 | none | none |
| `@sqlorbit/dashboard` | 18.6 kB | 9 | none | none |
| `@sqlorbit/http` | 13.9 kB | 9 | core, dashboard | none |
| `@sqlorbit/pg` | 7.3 kB | 5 | core | `pg` (optional) |
| `@sqlorbit/mysql2` | 6.5 kB | 5 | core | `mysql2` (optional) |
| `@sqlorbit/knex` | 5.6 kB | 5 | core | `knex` (optional) |
| `@sqlorbit/sequelize` | 6.2 kB | 5 | core | `sequelize` (optional) |
| `@sqlorbit/mikro-orm` | 6.5 kB | 5 | core | `@mikro-orm/core` (optional) |
| `@sqlorbit/prisma` | 8.5 kB | 5 | core | `@prisma/client` (optional) |
| `@sqlorbit/drizzle` | 9.3 kB | 7 | core, pg, mysql2 | `drizzle-orm` (optional) |
| `@sqlorbit/kysely` | 7.3 kB | 5 | core | `kysely` (optional) |
| `@sqlorbit/typeorm` | 6.2 kB | 5 | core | `typeorm` (required: the adapter loads it) |
| `@sqlorbit/nestjs` | 11.2 kB | 13 | core, dashboard, http | `@nestjs/common`, `@nestjs/core`, `@nestjs/platform-express`, `reflect-metadata`, `rxjs` (required) |

Total: 119 files, 178.9 kB packed, 566.5 kB unpacked (version 0.1.0-alpha.0, `npm run test:packages` on a development commit of 2026-11-01; the earlier G8 record, before the G1 verification fixes, was 117 files and 160.6 kB). The peer
ranges are in the release criteria, section 4. Runtime dependencies are only other `@sqlorbit/*`
packages, pinned to the same version; no package has a third-party runtime dependency. The
database libraries are optional peers, so npm does not install them: an application installs the
one it uses (tested: installing eleven packages adds nothing but `@sqlorbit/*`).

## Contents

- **Published files:** `package.json`, `README.md`, `LICENSE` (identical to the repository's) and
  the compiled `dist/**/*.js` and `dist/**/*.d.ts`. The dashboard ships `index.js`, `index.d.ts` and
  its prebuilt `dist/app.js`, `dist/app.css`, `dist/index.html` and `dist/favicon.svg`. Sources,
  tests, build information, maps and environment files are not packed (`files` in each manifest).
- **Module format:** CommonJS (`"type": "commonjs"`), compiled by TypeScript to ES2022, unminified,
  with comments. ES modules import the packages by name: every package has the same named exports
  through `import` as through `require()` (tested). Exports: `.` and `./package.json` only.
- **Types:** declaration files next to the JavaScript (`types` and the `types` export condition).
  `@sqlorbit/nestjs`'s declarations use Express types, so TypeScript users need `@types/express` 5.
- **No lifecycle scripts:** nothing runs on install. `@sqlorbit/dashboard` lists a `build` script,
  which npm never runs for an installed package.
- **`sideEffects`:** `false` on `@sqlorbit/core` only; the others keep npm's default, which bundlers
  read as "may have side effects" and which is always safe.
- **Metadata:** `license` MIT; `repository` `git+https://github.com/ArsenDev96/sqlorbit-source.git` with the
  package's own `directory`; `homepage` the repository README; `bugs` its issues. The repository is the
  one `scripts/release/public-repository.json` names, a candidate that is not yet verified to exist; the
  packed-package test checks every manifest against that file, and no release may name a candidate.
  `engines.node` is `^22.0.0 || ^24.0.0`.

## Source maps: not published

Decided 2026-11-01 for all 13 packages: **no source maps.** Before, 36 `.js.map` files embedded the
complete TypeScript source (`inlineSources`): 537 kB unpacked, nearly twice the 276 kB of
JavaScript they described.

- **Debugging:** the published JavaScript is TypeScript's output for ES2022, unminified and with its
  comments; it reads almost line for line like the source, so stack traces and debugger steps stay
  readable without maps. The dashboard bundle never had one.
- **Size:** without them the packages are 160.6 kB packed instead of 259.7 kB (with the new READMEs).
- **Exposure and security:** not a reason either way. The JavaScript is published anyway, the source
  is MIT-licensed, and the maps held no secrets or local paths (checked).
- **Implementation:** `tsconfig.base.json` sets `sourceMap: false`; the test build
  (`tsconfig.tests.json`) keeps maps for local debugging. Each manifest's `files` also excludes
  `dist/**/*.map`, so a stale map from an older build cannot be packed. `npm run test:install` and
  `npm run test:packages` fail on any `.map` file or `sourceMappingURL` comment in a tarball.

To publish maps later, turn `sourceMap` and `inlineSources` back on and drop the exclusion; the
tests then need the opposite rule.

## Verification

`npm run test:packages` (`tests/install/packed-packages.mjs`, in CI on Node 22 and 24) packs the 13
packages and:

1. **Inspects every tarball:** only the files above; README and LICENSE; name, version, `private`,
   MIT license, `repository` with the right `directory`, `homepage`, `bugs`, `engines`; no lifecycle
   scripts; only `@sqlorbit/*` dependencies of the same version; no source map, former product name
   or credential-like text; every module the JavaScript `require()`s and every module the declarations
   import is a Node.js built-in, a dependency or a peer.
2. **Installs eleven packages without their libraries:** no optional peer and no third-party package
   is installed; each package loads with `require()` and with `import`, with the same exports.
3. **Checks the documentation against the packed packages:** every JavaScript and TypeScript block of
   README.md and the 13 package READMEs is type-checked against the published declarations (the
   package READMEs' examples are complete programs with no error allowed; README.md's fragments may
   only use a few names from earlier blocks); every `npm install` command names real packages, and
   each package README installs itself and its required peers; and the examples run: core and
   dashboard without a database, and each of the nine database integrations against PostgreSQL 17
   or MariaDB 11.4, where it must record its statement and serve the dashboard (unauthenticated
   requests are sent to the login page).

The installation tests (`test:install`, `test:standalone*`) install the tarballs into complete
applications and run them; an internal testing guide describes them.

## Before publishing (not done)

The full procedure, including the version, the gates each step waits for, and the handling of a
failed or partial publication, is in the internal release procedure. In short:
- **The private flag:** remove `"private": true` from the 13 manifests in the release commit only
  (G3, G10).
- **Version and release notes (G11):**
  - the draft release notes are an internal record, for the proposed `0.1.0-alpha.1`;
  - publish with an explicit dist-tag (`alpha`);
  - expect npm to point `latest` at the first version of each new package anyway; check with
    `npm dist-tag ls`.
- **Provenance:** publish from CI with provenance (G3, G10). npm generates provenance only for
  packages built from a public repository; the development repository is private today.
- **Order:** publish in dependency order, so that no published package needs a missing one:
  1. `core`, `dashboard`;
  2. `pg`, `mysql2`, `http`;
  3. the other adapters;
  4. `drizzle`;
  5. `nestjs`.
- **Checks:** run `npm run test:packages` on the release commit (G13).
