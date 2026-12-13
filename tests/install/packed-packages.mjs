#!/usr/bin/env node
/**
 * Packed-package validation (release gates G8 and G9). Nothing is published.
 *
 * 1. `npm pack`s the 13 packages into tests/install/.work-packages/tarballs and inspects every
 *    tarball: allowed files only, README and LICENSE, no source maps, no former name, the manifest
 *    (name, private, license, repository, no install scripts, internal dependencies) and that every
 *    module the published code loads is a Node.js built-in, a dependency or a peer.
 * 2. Installs the eleven packages that load without their library into an empty app: every package
 *    loads with require() and import, with the same exports, and no optional peer dependency (pg,
 *    mysql2, knex, …) is installed. Runs the core and dashboard README examples there.
 * 3. Installs all 13 tarballs with the libraries the READMEs use (the workspace's versions) into a
 *    second app, type-checks every JavaScript and TypeScript block of README.md and packages/*\/README.md
 *    against the published declarations, checks every `npm install` command in them, and runs each
 *    database integration's README example against PostgreSQL 17 or MariaDB 11.4: it must record its
 *    statement and serve the dashboard (unauthenticated requests are sent to the login page).
 *
 * Run: npm run test:packages   (starts disposable PostgreSQL and MariaDB containers)
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { builtinModules } from 'node:module';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DESTINATION_PATH, metadataProblems, parseDestination, releaseDestinationProblems } from '../../scripts/release/public-repository.mjs';
import { releaseState } from '../support/release-state.mjs';

// Install-command validation helpers, exported for tests/release/readme-install-pinning.private.test.mjs.
// An @sqlorbit spec may pin the release version (e.g. @sqlorbit/core@0.1.0-alpha.1); a pin is accepted
// only when the base name is one of ours and the version is exactly the release version, so every
// published install command pins this release and all @sqlorbit packages in it stay on one version.
/** Split an npm install argument into { name, version }; a scope's leading @ is not a version. */
export const parseInstallArg = (arg) => {
  const at = arg.lastIndexOf('@');
  return at > 0 ? { name: arg.slice(0, at), version: arg.slice(at + 1) } : { name: arg, version: undefined };
};
/** Problems with the @sqlorbit specs in one command's args: base name not ours, or a wrong pinned version. */
export const sqlorbitSpecProblems = (args, { ours, version }) => {
  const problems = [];
  for (const arg of args) {
    if (!arg.startsWith('@sqlorbit/')) continue;
    const { name, version: pinned } = parseInstallArg(arg);
    if (!ours.has(name)) problems.push(`${arg}: not a published @sqlorbit package`);
    else if (pinned !== undefined && pinned !== version) problems.push(`${arg}: version must be ${version}`);
  }
  return problems;
};
/** Whether a command's args include the given @sqlorbit package, pinned or not. */
export const includesPackage = (args, name) => args.some((a) => a === name || a.startsWith(`${name}@`));

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '..', '..');
async function main() {
  // 0.1.0-alpha.0 and private in preparation; the approved version and public in the release commit (the internal release procedure, section 2).
  const state = releaseState(repo);
  // The public source repository every manifest names (D-2). A release commit must name a VERIFIED one.
  const destination = parseDestination(readFileSync(join(repo, ...DESTINATION_PATH.split('/'))));
  const destinationRefusal = state.phase === 'preparation' ? [] : releaseDestinationProblems(destination);
  if (destinationRefusal.length) throw new Error(destinationRefusal.join('; '));
  const work = join(here, '.work-packages');
  const tarballs = join(work, 'tarballs');
  const extracted = join(work, 'extracted');
  const minimal = join(work, 'minimal');
  const docs = join(work, 'docs');
  const win = process.platform === 'win32';
  const npm = win ? 'npm.cmd' : 'npm';
  const q = (args) => (win ? args.map((a) => (/[\s&()<>|^]/.test(a) ? `"${a}"` : a)) : args);
  // npm.cmd can only be spawned through a shell on Windows; only then are arguments quoted.
  const viaShell = (cmd) => win && cmd === npm;
  const run = (cmd, args, cwd, env) => execFileSync(cmd, viaShell(cmd) ? q(args) : args, { cwd, stdio: 'inherit', shell: viaShell(cmd), env: { ...process.env, ...env } });
  const capture = (cmd, args, cwd, env) => execFileSync(cmd, viaShell(cmd) ? q(args) : args, { cwd, encoding: 'utf8', shell: viaShell(cmd), env: { ...process.env, ...env } });
  const read = (...p) => readFileSync(join(...p), 'utf8');
  const lock = JSON.parse(read(repo, 'package-lock.json'));
  const version = (name) => {
    const v = lock.packages[`node_modules/${name}`]?.version;
    if (!v) throw new Error(`${name} is not in the workspace lockfile`);
    return v;
  };

  let failures = 0;
  const check = (ok, label, detail = '') => {
    console.log(`  ${ok ? '✔' : '✖'} ${label}${!ok && detail ? `\n      ${detail}` : ''}`);
    if (!ok) failures++;
  };

  rmSync(work, { recursive: true, force: true });
  for (const d of [tarballs, extracted, minimal, docs]) mkdirSync(d, { recursive: true });

  // ---------------------------------------------------------------------------------------------
  console.log('\n[packages] packing and inspecting the 13 packages');
  const ROOT_LICENSE = read(repo, 'LICENSE');
  const dirs = JSON.parse(read(repo, 'package.json')).workspaces.filter((w) => w.startsWith('packages/'));
  const packed = {};
  const BUILTINS = new Set(builtinModules.flatMap((m) => [m, `node:${m}`]));
  const walk = (d) => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
  let totalSize = 0;
  let totalUnpacked = 0;
  let totalFiles = 0;

  for (const dir of dirs) {
    const source = JSON.parse(read(repo, dir, 'package.json'));
    const [info] = JSON.parse(capture(npm, ['pack', '--json', '--pack-destination', tarballs], join(repo, dir)));
    packed[info.name] = join(tarballs, info.filename);
    totalSize += info.size;
    totalUnpacked += info.unpackedSize;
    totalFiles += info.files.length;
    const files = info.files.map((f) => f.path);
    const label = `${info.name} (${files.length} files, ${(info.size / 1024).toFixed(1)} kB packed)`;
    const allowed = info.name === '@sqlorbit/dashboard'
      ? (f) => ['package.json', 'README.md', 'LICENSE', 'index.js', 'index.d.ts', 'dist/app.js', 'dist/app.css', 'dist/index.html', 'dist/favicon.svg'].includes(f)
      : (f) => ['package.json', 'README.md', 'LICENSE'].includes(f) || /^dist\/[\w/.-]+\.(js|d\.ts)$/.test(f);
    const unexpected = files.filter((f) => !allowed(f));
    check(unexpected.length === 0, `${label}: only the published files`, `unexpected: ${unexpected.join(', ')}`);

    const out = join(extracted, info.filename.replace(/\.tgz$/, ''));
    mkdirSync(out, { recursive: true });
    execFileSync('tar', ['-xzf', relative(out, packed[info.name]).replaceAll('\\', '/'), '-C', '.'], { cwd: out });
    const pkg = join(out, 'package');
    const manifest = JSON.parse(read(pkg, 'package.json'));
    const readme = existsSync(join(pkg, 'README.md')) ? read(pkg, 'README.md') : '';
    check(readme.startsWith(`# ${info.name}\n`) && readme.includes(`npm install `) && readme.includes(info.name), `${info.name}: README.md with its name and install command`);
    check(existsSync(join(pkg, 'LICENSE')) && read(pkg, 'LICENSE') === ROOT_LICENSE, `${info.name}: LICENSE identical to the repository's`);

    check(state.problems.length === 0 && manifest.name === source.name && manifest.version === state.version && (manifest.private === true) === (state.phase === 'preparation') && manifest.license === 'MIT', `${info.name}: name, version ${state.version}, ${state.phase === 'preparation' ? 'private' : 'not private'} and MIT license`, state.problems.join('; '));
    const meta = metadataProblems(destination, [{ path: `${dir}/package.json`, manifest }]);
    check(meta.length === 0 && manifest.repository?.directory === dir, `${info.name}: repository (with directory ${dir}), homepage and bugs of the destination ${destination.slug}`, meta.join('; '));
    const lifecycle = Object.keys(manifest.scripts ?? {}).filter((s) => /^(pre|post)?(install|prepare|publish|pack)$/.test(s) || s === 'prepublishOnly');
    check(lifecycle.length === 0, `${info.name}: no install or publish lifecycle scripts`, lifecycle.join(', '));
    check(JSON.stringify(manifest.engines) === JSON.stringify({ node: '^22.0.0 || ^24.0.0' }), `${info.name}: engines.node ^22.0.0 || ^24.0.0`);
    const deps = manifest.dependencies ?? {};
    check(Object.entries(deps).every(([n, v]) => n.startsWith('@sqlorbit/') && v === state.version), `${info.name}: dependencies are @sqlorbit packages of the same version only`, JSON.stringify(deps));

    const peers = Object.keys(manifest.peerDependencies ?? {});
    const known = new Set([...Object.keys(deps), ...peers]);
    const contents = walk(pkg).map((f) => ({ path: relative(pkg, f).replaceAll('\\', '/'), text: read(f) }));
    const strays = [];
    for (const { path, text } of contents) {
      if (/sourceMappingURL=/.test(text)) strays.push(`${path}: source map reference`);
      // The token checker rejects the former product name as a word in a token, on purpose.
      if (/querylens/i.test(text) && !(info.name === '@sqlorbit/core' && path === 'dist/http/auth.js')) strays.push(`${path}: former name`);
      if (/-----BEGIN [A-Z ]*PRIVATE KEY|AKIA[0-9A-Z]{16}|ghp_[0-9A-Za-z]{30}/.test(text)) strays.push(`${path}: credential-like text`);
      const specifiers = path.endsWith('.d.ts')
        ? [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map((m) => m[1])
        : path.endsWith('.js')
          ? [...text.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1])
          : [];
      for (const spec of specifiers) {
        if (spec.startsWith('.') || BUILTINS.has(spec)) continue;
        const name = spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];
        // @sqlorbit/nestjs's declarations use Express types: documented, TypeScript users need @types/express.
        if (known.has(name) || (info.name === '@sqlorbit/nestjs' && path.endsWith('.d.ts') && name === 'express')) continue;
        strays.push(`${path}: loads "${spec}", which is neither a dependency nor a peer`);
      }
    }
    check(strays.length === 0, `${info.name}: no source maps, former name, credentials or undeclared modules in the published files`, strays.slice(0, 5).join('; '));
  }
  console.log(`  ${dirs.length} packages: ${totalFiles} files, ${(totalSize / 1024).toFixed(1)} kB packed, ${(totalUnpacked / 1024).toFixed(1)} kB unpacked`);

  const fileSpec = (name) => `file:${relative(minimal, packed[name]).replaceAll('\\', '/')}`;
  const docsSpec = (name) => `file:${relative(docs, packed[name]).replaceAll('\\', '/')}`;

  // ---------------------------------------------------------------------------------------------
  console.log('\n[packages] installing the packages without their libraries');
  const STANDALONE = ['core', 'dashboard', 'http', 'pg', 'mysql2', 'knex', 'sequelize', 'mikro-orm', 'prisma', 'drizzle', 'kysely'].map((p) => `@sqlorbit/${p}`);
  writeFileSync(join(minimal, 'package.json'), JSON.stringify({ name: 'minimal-app', private: true, dependencies: Object.fromEntries(STANDALONE.map((n) => [n, fileSpec(n)])) }, null, 2));
  run(npm, ['install', '--no-audit', '--no-fund', '--loglevel=error'], minimal);
  const OPTIONAL = ['pg', 'mysql2', 'knex', 'sequelize', '@mikro-orm/core', '@prisma/client', 'drizzle-orm', 'kysely', 'better-sqlite3', 'typeorm', '@nestjs/core'];
  const present = OPTIONAL.filter((n) => existsSync(join(minimal, 'node_modules', n)));
  check(present.length === 0, 'no optional peer dependency is installed with the packages', `installed: ${present.join(', ')}`);
  const installed = readdirSync(join(minimal, 'node_modules')).filter((n) => !n.startsWith('.'));
  check(installed.length === 1 && installed[0] === '@sqlorbit', 'nothing but @sqlorbit packages is installed (no third-party runtime dependency)', installed.join(', '));
  for (const name of STANDALONE) {
    const cjs = JSON.parse(capture(process.execPath, ['-e', `console.log(JSON.stringify(Object.keys(require(${JSON.stringify(name)})).sort()))`], minimal));
    const esm = JSON.parse(capture(process.execPath, ['--input-type=module', '-e', `const m = await import(${JSON.stringify(name)}); console.log(JSON.stringify(Object.keys(m).filter((k) => k !== 'default' && k !== 'module.exports').sort()))`], minimal));
    check(cjs.length > 0 && JSON.stringify(cjs.filter((k) => k !== '__esModule')) === JSON.stringify(esm.filter((k) => k !== '__esModule')), `${name}: loads with require() and import, same ${cjs.length} exports`, `require: ${cjs.join(',')} | import: ${esm.join(',')}`);
  }

  // ---------------------------------------------------------------------------------------------
  console.log('\n[packages] README snippets against the published packages');
  const LIBRARIES = ['pg', 'mysql2', 'knex', 'sequelize', '@mikro-orm/core', '@mikro-orm/postgresql', '@prisma/client', '@prisma/adapter-pg', 'prisma', 'drizzle-orm', 'kysely', 'typeorm', 'reflect-metadata', 'rxjs', '@nestjs/common', '@nestjs/core', '@nestjs/platform-express', 'express', 'fastify', '@types/node', '@types/express', '@types/pg'];
  writeFileSync(join(docs, 'package.json'), JSON.stringify({
    name: 'docs-app',
    private: true,
    dependencies: { ...Object.fromEntries(dirs.map((d) => [`@sqlorbit/${d.slice('packages/'.length)}`, docsSpec(`@sqlorbit/${d.slice('packages/'.length)}`)])), ...Object.fromEntries(LIBRARIES.map((n) => [n, version(n)])) },
  }, null, 2));
  const prismaEnv = { CHECKPOINT_DISABLE: '1' };
  run(npm, ['install', '--no-audit', '--no-fund', '--loglevel=error'], docs, prismaEnv);
  mkdirSync(join(docs, 'prisma'), { recursive: true });
  copyFileSync(join(repo, 'examples', 'plain-node-prisma', 'prisma', 'schema.prisma'), join(docs, 'prisma', 'schema.prisma'));
  run(process.execPath, [join(docs, 'node_modules', 'prisma', 'build', 'index.js'), 'generate'], docs, prismaEnv);

  // Code blocks: README.md (sections that build on each other) and the package READMEs (complete programs).
  const READMES = [{ file: 'README.md', complete: false }, ...dirs.map((d) => ({ file: `${d}/README.md`, complete: true }))];
  // Names the main README's fragments take from an earlier block or from the reader's application.
  const CONTEXT = new Set(['app', 'pool', 'so', 'sqlOrbit', 'connectionString', 'dataSource', 'AdminGuard', 'Public', 'AuthModule']);
  const snippets = [];
  const installCommands = [];
  for (const { file, complete } of READMES) {
    const text = read(repo, file);
    for (const m of text.matchAll(/npm install ((?:[^`\n\\]|\\\n)+)/g)) installCommands.push({ file, args: m[1].replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean) });
    let n = 0;
    for (const m of text.matchAll(/^```(js|ts)\n([\s\S]*?)^```$/gm)) {
      const [, lang, body] = m;
      const esm = /^(import|export) /m.test(body);
      const ext = lang === 'ts' ? 'ts' : esm ? 'mjs' : 'cjs';
      // A fragment with top-level await is checked inside an async function; complete programs are not changed.
      const code = !complete && !esm && /^\s*(const \w+ = )?await /m.test(body) ? `(async () => {\n${body}})();\n` : body;
      const base = `${file === 'README.md' ? 'main' : file.split('/')[1]}-${++n}`;
      snippets.push({ file, complete, lang, base, name: `${base}.${ext}`, line: text.slice(0, m.index).split('\n').length + 1 });
      writeFileSync(join(docs, `${base}.${ext}`), code);
    }
  }
  writeFileSync(join(docs, 'tsconfig.json'), JSON.stringify({
    compilerOptions: {
      target: 'ES2022', module: 'nodenext', moduleResolution: 'nodenext', strict: true, noImplicitAny: false, allowJs: true, checkJs: true,
      experimentalDecorators: true, emitDecoratorMetadata: true, skipLibCheck: true, types: ['node'], outDir: 'out', rootDir: '.',
    },
    files: snippets.map((s) => s.name),
  }, null, 2));
  let tscOutput = '';
  try {
    tscOutput = capture(process.execPath, [join(repo, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', 'tsconfig.json', '--pretty', 'false'], docs);
  } catch (e) {
    tscOutput = String(e.stdout ?? '') + String(e.stderr ?? '');
  }
  const errors = [...tscOutput.matchAll(/^(.+?)\((\d+),\d+\): error (TS\d+): (.*)$/gm)].map(([, f, line, code, msg]) => ({ file: f.replaceAll('\\', '/'), line: Number(line), code, msg }));
  for (const s of snippets) {
    const own = errors.filter((e) => e.file === s.name);
    const relevant = own.filter((e) => s.complete || !(['TS2304', 'TS2552', 'TS18004'].includes(e.code) && CONTEXT.has(/'([^']+)'/.exec(e.msg)?.[1] ?? '')));
    check(relevant.length === 0, `${s.file}:${s.line} (${s.lang}) type-checks against the published packages`, relevant.map((e) => `${e.code} line ${e.line}: ${e.msg}`).join(' | '));
  }
  check(!/error TS\d+/.test(tscOutput.replace(/^.+?\(\d+,\d+\): error TS\d+: .*$/gm, '')), 'no TypeScript configuration error', tscOutput.slice(0, 300));

  // npm install commands: real package names only, and each package README installs its own package.
  const exists = new Map();
  const onRegistry = (spec) => {
    if (!exists.has(spec)) {
      // A third-party spec may pin a version (e.g. "prisma@7.10.1"); `npm view <spec> name` prints the
      // bare package name of the resolved version, so compare against the name, not the whole spec.
      // The pinned version is still validated: an unresolved name or version makes npm exit non-zero.
      const at = spec.lastIndexOf('@');
      const bareName = at > 0 ? spec.slice(0, at) : spec;
      try {
        exists.set(spec, capture(npm, ['view', spec, 'name'], docs).trim() === bareName);
      } catch {
        exists.set(spec, false);
      }
    }
    return exists.get(spec);
  };
  const ours = new Set(dirs.map((d) => `@sqlorbit/${d.slice('packages/'.length)}`));
  for (const { file, args } of installCommands) {
    const names = args.filter((a) => !a.startsWith('-') && !a.includes('.tgz') && !a.startsWith('/') && /^[@a-z]/.test(a));
    // @sqlorbit names may be pinned to the release version; third-party names must resolve on the registry.
    const bad = [
      ...sqlorbitSpecProblems(names, { ours, version: state.version }),
      ...names.filter((n) => !n.startsWith('@sqlorbit/') && !onRegistry(n)).map((n) => `${n}: not on the registry`),
    ];
    check(bad.length === 0, `${file}: npm install ${names.join(' ')}`, bad.join('; '));
  }
  for (const d of dirs) {
    const name = `@sqlorbit/${d.slice('packages/'.length)}`;
    const own = installCommands.filter((c) => c.file === `${d}/README.md`).flatMap((c) => c.args);
    const required = Object.entries(JSON.parse(read(repo, d, 'package.json')).peerDependencies ?? {}).filter(([p]) => !JSON.parse(read(repo, d, 'package.json')).peerDependenciesMeta?.[p]?.optional).map(([p]) => p);
    const missing = name === '@sqlorbit/nestjs' ? [] : required.filter((p) => !own.includes(p)); // a NestJS app has its peers already
    check(includesPackage(own, name) && missing.length === 0, `${d}/README.md installs ${name} and its required peers`, `missing: ${missing.join(', ')}`);
  }

  // ---------------------------------------------------------------------------------------------
  console.log('\n[packages] running the README examples');
  const token = randomBytes(32).toString('base64url');
  const e = process.env;
  const pgUrl = e.SO_TEST_PG_HOST && `postgres://${e.SO_TEST_PG_USER}:${encodeURIComponent(e.SO_TEST_PG_PASSWORD)}@${e.SO_TEST_PG_HOST}:${e.SO_TEST_PG_PORT}/${e.SO_TEST_PG_NAME}`;
  const mariaUrl = e.SO_TEST_DB_HOST && `mysql://${e.SO_TEST_DB_USER}:${encodeURIComponent(e.SO_TEST_DB_PASSWORD)}@${e.SO_TEST_DB_HOST}:${e.SO_TEST_DB_PORT}/${e.SO_TEST_DB_NAME}`;
  const outPath = (s) => (s.lang === 'ts' ? join(docs, 'out', s.name.replace(/\.ts$/, '.js')) : join(docs, s.name));

  // core and dashboard: no database, the example ends by itself.
  for (const [pkg, expected] of [['core', /SQLOrbit enabled: true/], ['dashboard', /index\.html text\/html/]]) {
    const s = snippets.find((x) => x.file === `packages/${pkg}/README.md`);
    let output = '';
    try {
      output = capture(process.execPath, [outPath(s)], docs, { NODE_ENV: 'development' });
    } catch (err) {
      output = String(err.stdout ?? '') + String(err.stderr ?? '');
    }
    check(expected.test(output), `packages/${pkg}/README.md example runs`, output.trim().slice(0, 200));
  }

  // The database integrations: each records its statement and serves the dashboard, then is stopped.
  const EXAMPLES = { pg: pgUrl, mysql2: mariaUrl, knex: pgUrl, sequelize: pgUrl, 'mikro-orm': pgUrl, prisma: pgUrl, drizzle: pgUrl, kysely: pgUrl, typeorm: mariaUrl };
  async function runExample(pkg, url) {
    const s = snippets.find((x) => x.file === `packages/${pkg}/README.md`);
    const child = spawn(process.execPath, [outPath(s)], { cwd: docs, env: { ...process.env, NODE_ENV: 'development', SQLORBIT_TOKEN: token, DATABASE_URL: url, ...prismaEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    const line = await new Promise((resolveLine) => {
      const timer = setTimeout(() => resolveLine(undefined), 60_000);
      const poll = setInterval(() => {
        const m = /recorded (\d+) statement\(s\); dashboard: (\S+)/.exec(out);
        if (m || child.exitCode !== null) {
          clearTimeout(timer);
          clearInterval(poll);
          resolveLine(m ?? undefined);
        }
      }, 100);
    });
    let page;
    if (line) page = await fetch(line[2], { redirect: 'manual' }).catch((err) => ({ status: String(err) }));
    child.kill();
    const ok = line && Number(line[1]) >= 1 && line[2].startsWith('http://127.0.0.1:') && [302, 303].includes(page?.status) && /login/.test(page.headers.get('location') ?? '');
    check(Boolean(ok), `packages/${pkg}/README.md example records its statement and serves the dashboard`, line ? `recorded ${line[1]}, ${line[2]} -> ${page?.status}` : out.trim().split('\n').slice(-3).join(' | '));
  }
  if (pgUrl && mariaUrl) {
    for (const [pkg, url] of Object.entries(EXAMPLES)) await runExample(pkg, url);
  } else {
    check(false, 'database examples need SO_TEST_PG_* and SO_TEST_DB_* (run through tests/support/run-with-databases.mjs)');
  }

  console.log(failures ? `\n[packages] ${failures} check(s) failed` : '\n[packages] all checks passed');
  process.exit(failures ? 1 : 0);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  await main();
}
