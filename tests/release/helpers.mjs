/**
 * Test support for the release scripts: a disposable npm registry on 127.0.0.1 with fault injection,
 * an in-process publisher that speaks npm's publish protocol, and fixture tarballs that copy the real
 * workspace's dependency graph under the scope `@sqlorbit-fixture`. Nothing here can reach npmjs.org:
 * every URL is the mock's loopback address.
 */
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe as describePackages, integrityOf, loadWorkspace, publishOrder, sha256Of, tarballManifest } from '../../scripts/release/lib.mjs';

export const FIXTURE_SCOPE = '@sqlorbit-fixture';

/** A gzipped ustar archive of `files` ({ 'package/package.json': string | Buffer, … }). */
export function makeTarball(files, { level = 9 } = {}) {
  const blocks = [];
  for (const [path, content] of Object.entries(files)) {
    const data = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const header = Buffer.alloc(512);
    header.write(path, 0, 100);
    header.write('0000644\0', 100);
    header.write('0000000\0', 108);
    header.write('0000000\0', 116);
    header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124);
    header.write(`${(499162500).toString(8).padStart(11, '0')}\0`, 136);
    header.write('        ', 148);
    header.write('0', 156);
    header.write('ustar\0', 257);
    header.write('00', 263);
    let sum = 0;
    for (const b of header) sum += b;
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
    blocks.push(header, data, Buffer.alloc((512 - (data.length % 512)) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level });
}

const fixtureName = (name) => `${FIXTURE_SCOPE}/${name.split('/')[1]}`;

/**
 * Fixture packages with the real workspace's names (under the fixture scope) and internal dependency
 * edges, at `version`, not private. Writes the tarballs and a release-manifest.json to `dir`.
 */
export function fixtureRelease(repo, dir, { version = '0.1.0-alpha.1', commit = '0'.repeat(40), mutate = () => {} } = {}) {
  mkdirSync(dir, { recursive: true });
  const workspace = loadWorkspace(repo);
  const manifests = workspace.map((m) => {
    const dependencies = {};
    for (const dep of Object.keys(m.dependencies ?? {})) if (dep.startsWith('@sqlorbit/')) dependencies[fixtureName(dep)] = version;
    const manifest = { name: fixtureName(m.name), version, license: 'MIT', main: 'index.js', dependencies };
    mutate(manifest);
    return manifest;
  });
  const order = publishOrder(describePackages(manifests));
  const byName = new Map(manifests.map((m) => [m.name, m]));
  const entries = order.map((name) => {
    const manifest = byName.get(name);
    const bytes = makeTarball({ 'package/package.json': JSON.stringify(manifest, null, 2), 'package/index.js': `module.exports = ${JSON.stringify(name)};\n` });
    const file = `${name.slice(1).replace('/', '-')}-${version}.tgz`;
    writeFileSync(join(dir, file), bytes);
    return { name, file, sha256: sha256Of(bytes), integrity: integrityOf(bytes) };
  });
  const raw = JSON.stringify({ version, commit, packages: entries }, null, 2);
  writeFileSync(join(dir, 'release-manifest.json'), raw);
  const items = entries.map((e) => ({ name: e.name, tarball: join(dir, e.file), bytes: readFileSync(join(dir, e.file)) }));
  return { items, order, manifestPath: join(dir, 'release-manifest.json'), manifestSha256: sha256Of(Buffer.from(raw)) };
}

/**
 * A minimal npm registry: packuments, tarball downloads and publishes (PUT), with npm's rules that a
 * version cannot be published twice and that a publish needs a token. Faults are injected per method
 * and package: `status` answers with that status, `drop` closes the connection, `accept-then-fail`
 * stores the publish and then answers 500, `accept-then-drop` stores it and closes the connection.
 */
export async function startMockRegistry({ token, latestOnFirstPublish = true, forceLatest = false } = {}) {
  const packages = new Map();
  const faults = [];
  const hideAfterPublish = new Map();
  const hidden = new Map();
  const requests = [];
  let base = '';

  const view = (name) => {
    const p = packages.get(name);
    const versions = {};
    for (const [v, e] of p.versions) {
      versions[v] = { ...e.manifest, name, version: v, dist: { integrity: e.integrity, shasum: createHash('sha1').update(e.bytes).digest('hex'), tarball: `${base}${name}/-/${name.split('/')[1]}-${v}.tgz` } };
    }
    return { name, 'dist-tags': { ...p.tags }, versions };
  };
  const store = (name, version, manifest, bytes, tags) => {
    const p = packages.get(name) ?? { versions: new Map(), tags: {} };
    if (p.versions.has(version)) return false;
    const first = p.versions.size === 0;
    p.versions.set(version, { manifest, bytes, integrity: integrityOf(bytes) });
    Object.assign(p.tags, tags);
    if (forceLatest || (first && latestOnFirstPublish && !p.tags.latest)) p.tags.latest = version;
    packages.set(name, p);
    if (hideAfterPublish.has(name)) hidden.set(name, hideAfterPublish.get(name));
    return true;
  };
  const send = (res, status, body) => {
    const data = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
    res.writeHead(status, { 'content-type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json', 'content-length': data.length });
    res.end(data);
  };
  const takeFault = (method, name) => {
    const f = faults.find((x) => x.method === method && (x.name === name || x.name === '*') && x.times > 0);
    if (f) f.times--;
    return f;
  };

  const server = createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const path = decodeURIComponent(new URL(req.url, base).pathname);
      const tgz = /^\/(@[^/]+\/[^/]+)\/-\/([^/]+\.tgz)$/.exec(path);
      const name = tgz ? tgz[1] : path.slice(1);
      requests.push({ method: req.method, name, tarball: Boolean(tgz) });
      const fault = takeFault(req.method, name);
      if (fault?.kind === 'drop') return req.socket.destroy();
      if (fault?.kind === 'status') return send(res, fault.status, { error: `injected ${fault.status}` });
      if (req.method === 'GET') {
        const p = packages.get(name);
        if (tgz) {
          const v = p && [...p.versions].find(([version]) => tgz[2] === `${name.split('/')[1]}-${version}.tgz`);
          return v ? send(res, 200, v[1].bytes) : send(res, 404, { error: 'not found' });
        }
        if (p && (hidden.get(name) ?? 0) > 0) {
          hidden.set(name, hidden.get(name) - 1);
          return send(res, 404, { error: 'not found' });
        }
        return p ? send(res, 200, view(name)) : send(res, 404, { error: 'not found' });
      }
      if (req.method === 'PUT') {
        if (req.headers.authorization !== `Bearer ${token}`) return send(res, 401, { error: 'authentication required' });
        const doc = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        const [version] = Object.keys(doc.versions);
        const bytes = Buffer.from(Object.values(doc._attachments)[0].data, 'base64');
        if (!store(name, version, doc.versions[version], bytes, doc['dist-tags'] ?? {})) return send(res, 403, { error: `You cannot publish over the previously published versions: ${version}.` });
        if (fault?.kind === 'accept-then-fail') return send(res, 500, { error: 'injected after storing' });
        if (fault?.kind === 'accept-then-drop') return req.socket.destroy();
        return send(res, 200, { ok: true });
      }
      send(res, 405, { error: 'method not allowed' });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}/`;
  return {
    base,
    port: server.address().port,
    requests,
    puts: (name) => requests.filter((r) => r.method === 'PUT' && (name === undefined || r.name === name)).length,
    inject: (method, name, kind, { times = 1, status = 503 } = {}) => faults.push({ method, name, kind, times, status }),
    clearFaults: () => faults.splice(0),
    hideAfterPublish: (name, reads) => hideAfterPublish.set(name, reads),
    seed: (name, version, bytes, tags) => store(name, version, tarballManifest(bytes), bytes, tags),
    tags: (name) => ({ ...(packages.get(name)?.tags ?? {}) }),
    has: (name, version) => Boolean(packages.get(name)?.versions.has(version)),
    close: () => new Promise((r) => server.close(r)),
  };
}

/** Publishes the way the npm CLI does (one PUT with the tarball attached), for in-process tests. */
export function fetchPublisher(base, token) {
  return {
    async publish(tarball, tag) {
      const bytes = readFileSync(tarball);
      const manifest = tarballManifest(bytes);
      const body = {
        _id: manifest.name,
        name: manifest.name,
        'dist-tags': { [tag]: manifest.version },
        versions: { [manifest.version]: { ...manifest, dist: { integrity: integrityOf(bytes) } } },
        access: 'public',
        _attachments: { [`${manifest.name}-${manifest.version}.tgz`]: { content_type: 'application/octet-stream', data: bytes.toString('base64'), length: bytes.length } },
      };
      let res;
      try {
        res = await fetch(`${base}${manifest.name.replace('/', '%2f')}`, { method: 'PUT', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
      } catch (e) {
        const err = new Error(`network: ${e.message}`);
        err.transient = true;
        throw err;
      }
      if (!res.ok) {
        const err = new Error(`E${res.status}`);
        err.transient = res.status >= 500 || res.status === 429;
        throw err;
      }
    },
  };
}

/** An environment for the npm CLI that only knows the mock registry and the fixture token. */
export function isolatedNpmEnv(dir, mock, token) {
  mkdirSync(join(dir, 'npm-cache'), { recursive: true });
  const userconfig = join(dir, 'npmrc');
  const host = `//127.0.0.1:${mock.port}/`;
  writeFileSync(userconfig, `registry=${mock.base}\n${host}:_authToken=${token}\n`);
  writeFileSync(join(dir, 'global-npmrc'), '');
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(npm_config_|npm_package_|npm_lifecycle_|NPM_|NODE_AUTH_TOKEN$|ACTIONS_ID_TOKEN_REQUEST_)/i.test(k)) continue;
    env[k] = v;
  }
  return {
    ...env,
    npm_config_userconfig: userconfig,
    npm_config_globalconfig: join(dir, 'global-npmrc'),
    npm_config_cache: join(dir, 'npm-cache'),
    npm_config_registry: mock.base,
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    // npm's own retries (with backoff of up to a minute) would only slow the injected failures down;
    // the release script's retry is what is under test.
    npm_config_fetch_retries: '0',
    SQLORBIT_RELEASE_TEST: '1',
  };
}

// ---------------------------------------------------------------------------------------------------
// Stand-ins for Gitleaks and TruffleHog (privacy gate tests). Each returns raw output in the scanner's own format, as
// if from a run over a target mounted at /scan/; the real gate (privacy.mjs) judges it. They never run a scanner.

/** Raw Gitleaks output: `findings` are report entries ({ RuleID, File (under /scan/), StartLine, Secret }). */
export function gitleaksRaw(files, { findings = [], skipped = [], exitCode = findings.length ? 1 : 0, scannedBytes } = {}) {
  const total = [...files].filter(([p]) => !skipped.includes(p)).reduce((n, [, b]) => n + b.length, 0);
  const report = findings.map((f) => ({ Description: 'fixture', StartLine: 1, EndLine: 1, StartColumn: 1, EndColumn: 1, Match: f.Secret, Commit: '', ...f }));
  const log = [
    ...skipped.map((p) => `DBG file: global allowlist path=/scan/${p}`),
    `INF scanned ~${scannedBytes ?? total} bytes (${scannedBytes ?? total} bytes) in 1ms`,
    findings.length ? `WRN leaks found: ${findings.length}` : 'INF no leaks found',
  ].join('\n');
  return { exitCode, signal: null, error: null, stdout: '', stderr: `${log}\n`, report: JSON.stringify(report) };
}

/** Raw TruffleHog output (--json, log level 4): `findings` are { DetectorName, file (relative), line, Raw }. */
export function trufflehogRaw(files, { findings = [], skipped = [], exitCode = findings.length ? 183 : 0, volume, unnamed = [] } = {}) {
  const log = [];
  for (const [p] of files) {
    if (unnamed.includes(p)) continue;
    log.push(JSON.stringify({ level: 'info-3', msg: 'scanning file', path: `/scan/${p}` }));
    if (skipped.includes(p)) log.push(JSON.stringify({ level: 'info-4', msg: 'skipping file: extension is ignored', path: `/scan/${p}` }));
  }
  let bytes = 0;
  let chunks = 0;
  for (const [p, b] of files) {
    if (skipped.includes(p)) continue;
    for (let s = 0; s < b.length; s += 10240) {
      bytes += Math.min(b.length - s, 10240 + 3072);
      chunks++;
    }
  }
  log.push(JSON.stringify({ level: 'info-0', msg: 'finished scanning', chunks, bytes, verified_secrets: 0, unverified_secrets: findings.length, ...volume }));
  const stdout = findings.map((f) => JSON.stringify({
    SourceMetadata: { Data: { Filesystem: { file: `/scan/${f.file}`, line: f.line ?? 1 } } }, DetectorName: f.DetectorName, Verified: false, Raw: f.Raw,
  })).join('\n');
  return { exitCode, signal: null, error: null, stdout: stdout ? `${stdout}\n` : '', stderr: `${log.join('\n')}\n` };
}

/**
 * A scanner runtime for privacy.mjs runPrivacyGate. Each of `gitleaks` and `trufflehog` is a function
 * ({ label, files }) => raw (default: a clean run), or { missing: 'why' } for a scanner that is not there.
 *
 * `pinned` (a SCANNER_PINS-shaped object) makes the stand-ins report the docker runtime and the pinned image identity
 * instead of the 'fixture' runtime. TEST FIXTURE: they still run no real scanner. The gate, and a binding, can check
 * only what a report says ran (R2-01); this is how the split-release tests get a report that makes the claim.
 */
export function fakeScanners({ gitleaks, trufflehog, pinned = null } = {}) {
  const identity = (name, version) => (pinned
    ? { runtime: 'docker', version: pinned[name].image.split(':').pop(), image: pinned[name].image, imageId: pinned[name].imageId }
    : { runtime: 'fixture', version });
  const one = (name, behaviour, clean) => {
    if (behaviour && typeof behaviour === 'object') return { identity: () => identity(name, 'fixture'), missing: () => behaviour.missing, prefix: '/scan/', run: () => { throw new Error('a missing scanner must not run'); } };
    return { identity: () => identity(name, `${name}-fixture`), missing: () => null, prefix: '/scan/', run: (dir, out, t) => (behaviour ?? clean)(t) };
  };
  return {
    gitleaks: one('gitleaks', gitleaks, (t) => gitleaksRaw(t.files)),
    trufflehog: one('trufflehog', trufflehog, (t) => trufflehogRaw(t.files)),
  };
}
