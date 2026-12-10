#!/usr/bin/env node
/**
 * Release commands used by .github/workflows/release.yml (RELEASING.md). Nothing here publishes unless
 * `publish --execute` runs inside GitHub Actions with an OIDC token, from a public repository, with every
 * release gate met and EBSA-001's approval verified (scripts/release/ebsa.mjs); the workflow's publish job is
 * disabled until the owner enables it. SQLORBIT_EBSA_OWNER_SIGNERS carries the owner's allowed signers; the
 * workflow takes it from a repository variable, never from an input.
 *
 *   node scripts/release/release.mjs plan
 *   node scripts/release/release.mjs preflight --version V --tag alpha --commit SHA --confirm "publish @sqlorbit V from SHA"
 *                                              [--check-ci] [--require-branch main]
 *   node scripts/release/release.mjs pack --out DIR --commit SHA
 *   node scripts/release/release.mjs publish --manifest DIR/release-manifest.json --manifest-sha256 HEX
 *                                            --version V --tag alpha --commit SHA [--registry URL] [--execute] [--report FILE]
 *
 *   node scripts/release/release.mjs preflight --private --report FILE --version V --tag alpha --commit SHA --confirm "…" [--check-ci]
 *
 * `publish` without `--execute` only reads the registry and reports what it would publish.
 * SQLORBIT_RELEASE_TEST=1 (tests only) allows a loopback registry and drops the GitHub-only requirements;
 * it never allows any other registry.
 *
 * Split release (scripts/release/snapshot.mjs; PREPARED, NOT ADOPTED). `preflight --private` runs every check of the
 * preflight on the private release commit, EBSA-001 included and unchanged, requires a clean checkout of that commit,
 * and writes a report that lists the checks only the public release repository can make as deferred, never as passed.
 * A checkout whose commit carries release-binding/binding.json is a public release repository: there `preflight`
 * verifies the owner-signed binding, the snapshot and the deferred checks instead of EBSA-001's private evidence, and
 * `publish --execute` runs only with SPLIT_PUBLICATION_ENABLED and the binding verified first, in every mode, because EBSA-001 section 7 requires the full
 * check on the published commit and A2 lets the binding carry its result (A2 rules 4, 5 and 10).
 *
 * Step 283 (O-1 and O-4; SPLIT_PUBLICATION_ENABLED is true only with A2 adopted in the same owner-signed candidate):
 *  - The full EBSA-001 check (ebsa.mjs) is private-only and is loaded only where it runs. A checkout without it cannot
 *    run the single-repository preflight or publish step: they are refused, never passed.
 *  - `preflight --private` records the full check's result on the private release commit in its report (schema 2),
 *    with the policy and approval digests it was made with and, separately checked, whether the split-release
 *    amendment is adopted in that commit. The binding carries that result and the report's digest (snapshot.mjs).
 *  - If publication from a binding is ever enabled, the publish step runs the public preflight's binding verification
 *    again and needs every check of PUBLICATION_CHECKS to pass, the tarballs it publishes and their hosted build
 *    included. It never treats the binding as a replacement for the full check: the full check is what the binding
 *    states was passed, and no binding can be made without it.
 */
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  APPROVAL_PATH, AUTHORIZATION_FUNCTION, GATES, NPM_REGISTRY, POLICY_PATH, ReleaseError, SIGNERS_ENV, ciSucceeded, describe, gitRepository, httpRegistry,
  integrityOf, loadWorkspace, lockstepProblems, publishOrder, releaseProblems, runRelease, sha256Of, tarballManifest,
} from './lib.mjs';
import { DESTINATION_PATH, parseDestination, releaseDestinationProblems } from './public-repository.mjs';
import { BINDING_PATH, LIMITATIONS, PENDING_CHECKS, PREFLIGHT_SCHEMA, serialize, splitPublicationProblems, verifyRelease } from './snapshot.mjs';

/**
 * Publishing from a release binding (A2 rule 10): enabled only together with the adoption of amendment A2 in the same
 * owner-signed candidate. Every mode, test mode included, verifies the binding first (splitPublishProblems); see the tests.
 */
export const SPLIT_PUBLICATION_ENABLED = true;
const SPLIT_REFUSAL = 'publishing from a release binding is not enabled: EBSA-001 section 7 requires the full authorization check on the published commit, and the split check has no adopted policy amendment';
/** The public checks a passing public preflight has made (outside test mode); the rest stay pending after it. */
const CHECKED_BY_PUBLIC_PREFLIGHT = ['public-repository', 'published-commit-on-main', 'ci-on-published-commit'];

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const testMode = process.env.SQLORBIT_RELEASE_TEST === '1';
const git = (...a) => execFileSync('git', ['-C', repo, ...a], { encoding: 'utf8' }).trim();
const MIN_NPM = [11, 5, 1];
const MIN_NODE = [22, 14, 0];
const atLeast = (v, min) => {
  const p = v.replace(/^v/, '').split(/[.-]/).map(Number);
  for (let i = 0; i < 3; i++) if (p[i] !== min[i]) return p[i] > min[i];
  return true;
};

function args(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) out._.push(a);
    else if (['--execute', '--check-ci', '--json', '--private'].includes(a)) out[a.slice(2)] = true;
    else out[a.slice(2)] = argv[++i];
  }
  return out;
}

export const confirmation = (version, commit) => `publish @sqlorbit ${version} from ${commit}`;

const isLoopback = (url) => {
  try {
    const u = new URL(url);
    return ['http:', 'https:'].includes(u.protocol) && ['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
};

/** The registry a command may talk to: npm's own, or (in tests) a loopback mock. Nothing else. */
function allowedRegistry(url) {
  const registry = url ?? NPM_REGISTRY;
  if (testMode) {
    if (!isLoopback(registry)) throw new ReleaseError('registry', `test mode only allows a loopback registry, not ${registry}`);
  } else if (registry !== NPM_REGISTRY) {
    throw new ReleaseError('registry', `only ${NPM_REGISTRY} is allowed, not ${registry}`);
  }
  return registry;
}

export function npmCli() {
  if (process.env.SQLORBIT_NPM_CLI) return process.env.SQLORBIT_NPM_CLI;
  const dir = dirname(process.execPath);
  for (const c of [join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')]) if (existsSync(c)) return c;
  throw new ReleaseError('npm', 'npm-cli.js not found next to this Node.js');
}

const runNpm = (cliArgs, env) =>
  new Promise((done) => {
    const child = spawn(process.execPath, [npmCli(), ...cliArgs], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (out += d));
    child.on('error', (e) => done({ status: -1, out: e.message, error: e }));
    child.on('close', (status) => done({ status, out }));
  });

const TRANSIENT_NPM = /^(E5\d\d|E429|E408|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EAI_AGAIN|EPIPE|ESOCKETTIMEDOUT)$/;

/** `npm publish <tarball>` with the tag, public access and provenance set explicitly. */
export function npmPublisher({ registry, provenance, env = process.env }) {
  return {
    async publish(tarball, tag) {
      const r = await runNpm(['publish', tarball, '--tag', tag, '--access', 'public', '--registry', registry, `--provenance=${provenance}`, '--ignore-scripts'], env);
      if (r.status === 0) return;
      const code = /npm (?:ERR!|error) code (\S+)/.exec(r.out)?.[1] ?? r.error?.code ?? `exit ${r.status}`;
      const e = new Error(`npm publish exited with ${code}`);
      e.transient = TRANSIENT_NPM.test(code);
      throw e;
    },
  };
}

/** The checks of every preflight: release line, approved commit checked out, typed confirmation, lockstep, no private package. */
function checkoutProblems(o, workspace) {
  const problems = [...releaseProblems(o)];
  let head = '';
  try {
    head = git('rev-parse', 'HEAD');
  } catch {
    problems.push('not a Git checkout');
  }
  if (!/^[0-9a-f]{40}$/.test(o.commit ?? '')) problems.push('--commit must be a full 40-character commit SHA');
  else if (o.commit !== head) problems.push(`the checkout is ${head}, not the approved commit ${o.commit}`);
  if (o.confirm !== confirmation(o.version, o.commit)) problems.push(`--confirm must be exactly "${confirmation(o.version, o.commit)}"`);
  const packages = describe(workspace);
  problems.push(...lockstepProblems(packages, o.version));
  const priv = packages.filter((p) => p.private).map((p) => p.name);
  if (priv.length) problems.push(`${priv.length} package(s) still "private": ${priv.join(', ')}`);
  return { problems, head };
}

/**
 * The full EBSA-001 authorization check, private-only (Step 283, O-4): loaded only where it runs. Returns the module,
 * or null with the reason it is not available; every caller then refuses.
 */
async function loadAuthorization() {
  try {
    return { ebsa: await import('./ebsa.mjs'), missing: null };
  } catch (e) {
    return { ebsa: null, missing: e.code ?? e.message };
  }
}

async function preflightProblems(o, workspace) {
  const { problems, head } = checkoutProblems(o, workspace);
  const { ebsa, missing } = await loadAuthorization();
  if (!ebsa) {
    problems.push(`EBSA-001: the full authorization check is not available in this checkout (${missing}); nothing can be authorized here`);
    return { problems, auth: null, ebsa: null, head };
  }
  const { releaseAuthorizationProblems } = ebsa;
  // Release gates and EBSA-001, read from the checked-out commit's Git objects, so a working-tree edit cannot
  // change the result. G1's text alone never authorizes a release: EBSA-001's approval must verify as well.
  const gitRepo = gitRepository(repo);
  const criteria = head ? gitRepo.blob(head, 'RELEASE_CRITERIA.md') : null;
  if (criteria === null) problems.push('RELEASE_CRITERIA.md cannot be read from the checked-out commit');
  const auth = releaseAuthorizationProblems({
    criteriaMarkdown: criteria === null ? '' : criteria.toString('utf8'),
    git: gitRepo,
    releaseCommit: head,
    version: o.version,
    tag: o.tag,
    signers: process.env[SIGNERS_ENV],
  });
  problems.push(...auth.problems);
  // T-5: always stated, so the absence of independent and separate-context assessment is never mistaken for assurance.
  // With --json, stdout stays pure JSON, so the lines go to stderr.
  for (const l of auth.limitations ?? []) (o.json ? console.error : console.log)(`assurance limitation: ${l}`);
  if (!auth.problems.length) for (const a of auth.attested) console.log(`attested by the owner, not verifiable by this tool: ${a}`);
  return { problems, auth, ebsa, head };
}

/** The commit carries a release binding: this is a checkout of the public release repository (split release). */
function hasBinding() {
  let head = '';
  try {
    head = git('rev-parse', 'HEAD');
  } catch {
    return false;
  }
  return gitRepository(repo).blob(head, BINDING_PATH) !== null;
}

/**
 * Split release, public side: the checkout checks of every preflight, then the owner-signed binding against this
 * checkout (snapshot.mjs verify, B1 to B7 and B11). EBSA-001's evidence is private and ran on the private release
 * commit; its report's digest is in the binding. So did the privacy gate (privacy.mjs): a binding whose privacy evidence
 * is not a PASS from every mandatory scanner for exactly this snapshot fails B11, and so does this preflight. The
 * tarball and rebuild checks run after the build job (release.yml, verify job). The public destination (D-2) must be
 * VERIFIED and, outside test mode, be the repository this runs in.
 */
function publicPreflightProblems(o, workspace, { tarballs, rebuilt } = {}) {
  const { problems } = checkoutProblems(o, workspace);
  try {
    const destination = parseDestination(readFileSync(join(repo, ...DESTINATION_PATH.split('/'))));
    problems.push(...releaseDestinationProblems(destination));
    const here = process.env.GITHUB_REPOSITORY ?? '';
    if (!testMode && here.toLowerCase() !== destination.slug.toLowerCase()) problems.push(`this repository (${here || 'unknown'}) is not the public destination ${destination.slug} in ${DESTINATION_PATH}`);
  } catch (e) {
    problems.push(e.message);
  }
  const r = verifyRelease({ snapshot: repo, signers: process.env[SIGNERS_ENV], expectVersion: o.version, expectTag: o.tag, expectCommit: o.commit, tarballs, rebuilt });
  for (const c of r.checks) if (c.state === 'FAIL') problems.push(`release binding ${c.id}: ${c.name}: ${c.detail}`);
  const say = o.json ? console.error : console.log;
  for (const c of r.checks) if (c.state !== 'FAIL') say(`release binding ${c.id} ${c.state}: ${c.name}${c.detail ? ` (${c.detail})` : ''}`);
  for (const l of r.limitations) say(`assurance limitation: ${l}`);
  for (const p of r.pending) {
    if (!testMode && CHECKED_BY_PUBLIC_PREFLIGHT.includes(p.id)) say(`checked by this preflight: ${p.id}: ${p.check}`);
    else say(`pending, not verified by this preflight: ${p.id}: ${p.check}`);
  }
  return { problems, result: r };
}

/**
 * Split release, publish step. Reached only if SPLIT_PUBLICATION_ENABLED is true, which needs an adopted amendment
 * (Step 283, O-1, PROPOSED, NOT ADOPTED). The same binding verification as the public preflight, now with the tarballs
 * this step publishes (B8) and the hosted build they come from (B9): every check of PUBLICATION_CHECKS must PASS.
 */
function splitPublishProblems(o) {
  const dir = dirname(resolve(o.manifest));
  const { problems, result } = publicPreflightProblems({ ...o, confirm: confirmation(o.version, o.commit) }, loadWorkspace(repo), { tarballs: dir, rebuilt: dir });
  for (const p of splitPublicationProblems(result)) if (!problems.includes(p)) problems.push(p);
  return problems;
}

/**
 * Split release, private side: the report of `preflight --private`. The commit must exist here and be checked out
 * with a clean working tree, because the tarballs and the binding come from exactly the committed tree. The checks
 * only the public release repository can make are listed as deferred; none counts as passed.
 */
async function privatePreflight(o, problems, { auth, ebsa, head }) {
  if (!o.report) throw new ReleaseError('usage', 'preflight --private needs --report FILE');
  const g = gitRepository(repo);
  if (/^[0-9a-f]{40}$/.test(o.commit ?? '') && !g.isCommit(o.commit)) problems.push(`${o.commit} is not a commit in this repository`);
  const dirty = git('status', '--porcelain', '--untracked-files=all').split('\n').filter(Boolean);
  if (dirty.length) problems.push(`the working tree is not clean (${dirty.length} changed or untracked path(s)); the tarballs and the binding must come from exactly the committed tree`);
  // G13 as written (E10): every CI job passes on the exact release commit, here the private release commit R. The
  // ci.yml run on the published snapshot commit stays a separate, deferred check; neither replaces the other.
  if (o['check-ci']) {
    try {
      const ok = await ciSucceeded({ repository: process.env.GITHUB_REPOSITORY, sha: o.commit, token: process.env.GITHUB_TOKEN });
      if (!ok) problems.push(`no successful CI run for the private release commit ${o.commit} (G13)`);
    } catch (e) {
      problems.push(e.message);
    }
  } else if (!testMode) problems.push('CI status of the private release commit not checked (--check-ci) (G13)');
  // Step 283 (O-1, PROPOSED, NOT ADOPTED): the full check's own result, unchanged, and separately whether the release
  // commit adopts the split-release amendment. Both are read from the checked-out commit's Git objects.
  let authorization = null;
  if (auth && ebsa && head) {
    const split = ebsa.splitAmendmentProblems({ git: g, releaseCommit: head, version: o.version, tag: o.tag, signers: process.env[SIGNERS_ENV] });
    problems.push(...split.problems.map((p) => `split release: ${p}`));
    const digestAt = (path) => {
      const b = g.blob(head, path);
      return b === null ? null : sha256Of(b);
    };
    authorization = {
      function: AUTHORIZATION_FUNCTION,
      result: auth.problems.length === 0 ? 'PASS' : 'FAIL',
      problems: auth.problems.length,
      gates: [...GATES],
      policySha256: digestAt(POLICY_PATH),
      approvalManifestSha256: digestAt(APPROVAL_PATH),
      amendment: split.amendment,
    };
  }
  const report = {
    schema: PREFLIGHT_SCHEMA,
    ok: problems.length === 0 && authorization?.result === 'PASS',
    commit: o.commit ?? null,
    tree: g.isCommit(o.commit ?? '') ? g.tree(o.commit) : null,
    version: o.version ?? null,
    tag: o.tag ?? null,
    problems,
    authorization,
    deferred: PENDING_CHECKS.map(({ id, check }) => ({ id, check, status: 'deferred' })),
    limitations: [...LIMITATIONS],
  };
  writeFileSync(o.report, serialize(report));
  for (const p of problems) console.log(`blocked: ${p}`);
  for (const d of report.deferred) console.log(`deferred to the public release repository, not checked: ${d.id}: ${d.check}`);
  if (!report.ok) {
    console.log(`private preflight: ${problems.length} problem(s); report ${o.report}; no binding may be made for this commit`);
    process.exitCode = 1;
  } else console.log(`private preflight: passed on the private side; report ${o.report}; ${report.deferred.length} check(s) deferred, none of them passed`);
}

async function preflight(o) {
  const split = hasBinding();
  if (o.private && split) throw new ReleaseError('usage', `preflight --private runs on the private release commit, which must not carry ${BINDING_PATH}`);
  const workspace = loadWorkspace(repo);
  const checked = split ? { ...publicPreflightProblems(o, workspace), auth: null, ebsa: null, head: null } : await preflightProblems(o, workspace);
  const { problems } = checked;
  if (o.private) return await privatePreflight(o, problems, checked);
  if (!testMode && process.env.SQLORBIT_REPOSITORY_VISIBILITY !== 'public') problems.push(`the repository is ${process.env.SQLORBIT_REPOSITORY_VISIBILITY ?? 'of unknown visibility'}: npm provenance (G10) needs a public repository`);
  if (o['require-branch']) {
    try {
      execFileSync('git', ['-C', repo, 'merge-base', '--is-ancestor', o.commit, `origin/${o['require-branch']}`], { stdio: 'ignore' });
    } catch {
      problems.push(`${o.commit} is not on origin/${o['require-branch']}`);
    }
  }
  if (o['check-ci']) {
    try {
      const ok = await ciSucceeded({ repository: process.env.GITHUB_REPOSITORY, sha: o.commit, token: process.env.GITHUB_TOKEN });
      if (!ok) problems.push(`no successful CI run for ${o.commit} (G13)`);
    } catch (e) {
      problems.push(e.message);
    }
  } else if (!testMode) problems.push('CI status not checked (--check-ci) (G13)');
  if (o.json) console.log(JSON.stringify({ ok: problems.length === 0, problems }, null, 2));
  else for (const p of problems) console.log(`blocked: ${p}`);
  if (problems.length) {
    console.log(`preflight: ${problems.length} problem(s); nothing may be published`);
    process.exitCode = 1;
  } else console.log('preflight: passed');
}

function plan() {
  const packages = describe(loadWorkspace(repo));
  const order = publishOrder(packages);
  const byName = new Map(packages.map((p) => [p.name, p]));
  order.forEach((n, i) => console.log(`${String(i + 1).padStart(2)}. ${n}${Object.keys(byName.get(n).internal).length ? `  (after ${Object.keys(byName.get(n).internal).join(', ')})` : ''}`));
}

async function pack(o) {
  if (!o.out) throw new ReleaseError('usage', 'pack needs --out DIR');
  const out = resolve(o.out);
  mkdirSync(out, { recursive: true });
  const workspace = loadWorkspace(repo);
  const packages = describe(workspace);
  const version = packages[0].version;
  const problems = lockstepProblems(packages, version);
  if (problems.length) throw new ReleaseError('lockstep', problems.join('; '));
  const dirOf = new Map(workspace.map((m) => [m.name, `packages/${m.name.split('/')[1]}`]));
  const entries = [];
  for (const name of publishOrder(packages)) {
    const r = await runNpm(['pack', join(repo, dirOf.get(name)), '--pack-destination', out, '--json', '--ignore-scripts'], process.env);
    if (r.status !== 0) throw new ReleaseError('pack', `npm pack ${name} failed:\n${r.out}`);
    const file = JSON.parse(r.out.slice(r.out.indexOf('['))).at(-1).filename.replace(/^@/, '').replace('/', '-');
    const bytes = readFileSync(join(out, file));
    const m = tarballManifest(bytes);
    if (m.name !== name || m.version !== version) throw new ReleaseError('pack', `${file} contains ${m.name}@${m.version}`);
    entries.push({ name, file, sha256: sha256Of(bytes), integrity: integrityOf(bytes) });
  }
  // The toolchain is recorded for the release binding (snapshot.mjs): a rebuild is compared under the same one.
  const npmVersion = (await runNpm(['--version'], process.env)).out.trim();
  const toolchain = { node: process.version, npm: npmVersion, platform: `${process.platform}-${process.arch}` };
  const manifest = JSON.stringify({ version, commit: o.commit ?? git('rev-parse', 'HEAD'), toolchain, packages: entries }, null, 2);
  writeFileSync(join(out, 'release-manifest.json'), manifest);
  const digest = sha256Of(Buffer.from(manifest));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `manifest-sha256=${digest}\n`);
  for (const e of entries) console.log(`${e.sha256}  ${e.file}`);
  console.log(`release-manifest.json sha256 ${digest} (${entries.length} packages, ${version})`);
}

/** The tarballs of a release manifest, verified against the manifest and against each other. */
export function loadRelease(manifestPath, { version, commit, manifestSha256 }) {
  const raw = readFileSync(manifestPath);
  if (manifestSha256 !== undefined && sha256Of(raw) !== manifestSha256) throw new ReleaseError('manifest', 'release-manifest.json does not match the digest the build job reported');
  const manifest = JSON.parse(raw.toString('utf8'));
  if (manifest.version !== version) throw new ReleaseError('manifest', `the manifest is for ${manifest.version}, not ${version}`);
  if (manifest.commit !== commit) throw new ReleaseError('manifest', `the manifest was built from ${manifest.commit}, not ${commit}`);
  const items = manifest.packages.map((e) => {
    const tarball = join(dirname(manifestPath), basename(e.file));
    const bytes = readFileSync(tarball);
    if (sha256Of(bytes) !== e.sha256) throw new ReleaseError('manifest', `${e.file} does not match its recorded sha256`);
    return { name: e.name, tarball, bytes, manifest: tarballManifest(bytes) };
  });
  const packages = describe(items.map((i) => i.manifest));
  const problems = lockstepProblems(packages, version);
  if (problems.length) throw new ReleaseError('lockstep', problems.join('; '));
  const order = publishOrder(packages);
  if (order.join() !== items.map((i) => i.name).join()) throw new ReleaseError('order', `the manifest order differs from the dependency order ${order.join(', ')}`);
  return items;
}

async function publish(o) {
  if (!o.manifest) throw new ReleaseError('usage', 'publish needs --manifest');
  // Split release: refused in every mode while SPLIT_PUBLICATION_ENABLED is false. Once enabled (A2 rule 10), every mode,
  // test mode included, first verifies the binding with every check of PUBLICATION_CHECKS (A2 rules 5 and 7).
  const split = hasBinding();
  if (o.execute && split && !SPLIT_PUBLICATION_ENABLED) throw new ReleaseError('not-authorized', SPLIT_REFUSAL);
  if (o.execute && split) {
    const blocked = splitPublishProblems(o);
    if (blocked.length) throw new ReleaseError('not-authorized', `publishing refused: ${blocked.join('; ')}`);
  }
  const problems = releaseProblems(o);
  if (problems.length) throw new ReleaseError('invalid-release', problems.join('; '));
  const registryUrl = allowedRegistry(o.registry);
  if (o.execute && !testMode) {
    const missing = [];
    if (process.env.GITHUB_ACTIONS !== 'true') missing.push('GitHub Actions');
    if (!process.env.ACTIONS_ID_TOKEN_REQUEST_URL) missing.push('an OIDC token (id-token: write)');
    if (process.env.SQLORBIT_REPOSITORY_VISIBILITY !== 'public') missing.push('a public repository (provenance, G10)');
    if (!o['manifest-sha256']) missing.push('--manifest-sha256 from the build job');
    if (!atLeast(process.version, MIN_NODE)) missing.push(`Node.js ${MIN_NODE.join('.')} or later`);
    const npmVersion = (await runNpm(['--version'], process.env)).out.trim();
    if (!atLeast(npmVersion, MIN_NPM)) missing.push(`npm ${MIN_NPM.join('.')} or later (found ${npmVersion})`);
    const blocked = split ? splitPublishProblems(o) : (await preflightProblems({ ...o, confirm: confirmation(o.version, o.commit) }, loadWorkspace(repo))).problems;
    if (blocked.length) missing.push(...blocked);
    if (missing.length) throw new ReleaseError('not-authorized', `publishing refused: ${missing.join('; ')}`);
  }
  if (o.execute && testMode && o.commit !== git('rev-parse', 'HEAD')) throw new ReleaseError('not-authorized', 'the approved commit is not checked out');
  const items = loadRelease(resolve(o.manifest), { version: o.version, commit: o.commit, manifestSha256: o['manifest-sha256'] });
  if (!testMode) {
    const expected = describe(loadWorkspace(repo)).map((p) => p.name).sort().join();
    if (items.map((i) => i.name).sort().join() !== expected) throw new ReleaseError('manifest', 'the release does not contain exactly the workspace packages');
  }
  const report = await runRelease({
    items,
    version: o.version,
    tag: o.tag,
    registry: httpRegistry(registryUrl),
    publisher: o.execute ? npmPublisher({ registry: registryUrl, provenance: !testMode }) : null,
    delayMs: testMode ? 10 : 2_000,
    log: (line) => console.log(line),
  });
  if (o.report) writeFileSync(o.report, JSON.stringify(report, null, 2));
  for (const w of report.warnings) console.log(`warning: ${w}`);
  const counts = {};
  for (const r of report.results) counts[r.status] = (counts[r.status] ?? 0) + 1;
  console.log(`${o.execute ? 'release' : 'dry run'}: ${Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(', ')}${report.complete ? '; complete' : ''}`);
  if (o.execute ? !report.complete : report.stoppedAt) process.exitCode = 1;
}

async function main() {
  const o = args(process.argv.slice(2));
  const command = o._[0];
  try {
    if (command === 'plan') plan();
    else if (command === 'preflight') await preflight(o);
    else if (command === 'pack') await pack(o);
    else if (command === 'publish') await publish(o);
    else throw new ReleaseError('usage', 'commands: plan, preflight, pack, publish');
  } catch (e) {
    console.error(`release ${command ?? ''}: ${e.code ? `${e.code}: ` : ''}${e.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
