import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ACCEPTED, evaluate, findUsage } from './audit-gate.mjs';

const GHSA_URL = 'https://github.com/advisories/GHSA-q7qp-rjg7-q26m';
const clone = (v) => structuredClone(v);

/** The accepted multer advisory exactly as npm 11 reported it for this repository. */
const multerAdvisory = () => ({
  source: 1243083,
  name: 'multer',
  dependency: 'multer',
  title: 'multer vulnerable to Denial of Service via a pending asynchronous fileFilter after request teardown',
  url: GHSA_URL,
  severity: 'high',
  cwe: ['CWE-248', 'CWE-404'],
  cvss: { score: 7.5, vectorString: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:N/I:N/A:H' },
  range: '>=2.0.0 <2.5.0',
});

const counts = (vulns) => {
  const c = { info: 0, low: 0, moderate: 0, high: 0, critical: 0 };
  for (const v of Object.values(vulns)) c[v.severity]++;
  return { ...c, total: Object.keys(vulns).length };
};
const report = (vulns) => ({ auditReportVersion: 2, vulnerabilities: vulns, metadata: { vulnerabilities: counts(vulns), dependencies: { total: 183 } } });

const acceptedVulns = () => ({
  '@nestjs/platform-express': {
    name: '@nestjs/platform-express',
    severity: 'high',
    isDirect: true,
    via: ['multer'],
    effects: [],
    range: '10.4.18 - 10.4.22 || 11.1.2 - 12.2.0',
    nodes: ['node_modules/@nestjs/platform-express'],
    fixAvailable: true,
  },
  multer: {
    name: 'multer',
    severity: 'high',
    isDirect: false,
    via: [multerAdvisory()],
    effects: ['@nestjs/platform-express'],
    range: '2.0.0 - 2.4.0',
    nodes: ['node_modules/multer'],
    fixAvailable: true,
  },
});

const advisoryEntry = (name, severity, id = 'GHSA-xxxx-yyyy-zzzz') => ({
  name,
  severity,
  isDirect: false,
  via: [{ source: 1, name, dependency: name, title: `${name} test advisory`, url: `https://github.com/advisories/${id}`, severity, range: '<9.9.9' }],
  effects: [],
  range: '<9.9.9',
  nodes: [`node_modules/${name}`],
  fixAvailable: false,
});

/** The relevant part of package-lock.json, as in the repository. */
const lockfile = () => ({
  lockfileVersion: 3,
  packages: {
    '': { name: 'sqlorbit-monorepo', devDependencies: { typescript: '~6.0.3' } },
    'examples/nestjs-typeorm-mariadb': { dependencies: { '@nestjs/platform-express': '^11.1.0' } },
    'packages/core': { version: '0.1.0-alpha.0' },
    'packages/nestjs': {
      version: '0.1.0-alpha.0',
      devDependencies: { '@nestjs/platform-express': '^11.1.0' },
      peerDependencies: { '@nestjs/platform-express': '^11.0.0' },
    },
    'node_modules/@nestjs/core': {
      version: '11.2.8',
      peerDependencies: { '@nestjs/platform-express': '^11.0.0' },
      peerDependenciesMeta: { '@nestjs/platform-express': { optional: true } },
    },
    'node_modules/@nestjs/platform-express': { version: '11.2.8', dependencies: { multer: '2.4.0', express: '5.2.1' } },
    'node_modules/multer': { version: '2.4.0' },
  },
});

const manifests = () => ({ 'examples/nestjs-typeorm-mariadb': { private: true }, 'packages/nestjs': { private: true } });

function run({ exitCode = 1, stdout, vulns = acceptedVulns(), lock = lockfile(), mf = manifests(), usage = { 'GHSA-q7qp-rjg7-q26m': [] }, spawnError } = {}) {
  return evaluate({ exitCode, stdout: stdout ?? JSON.stringify(report(vulns)), lock, manifests: mf, usage, spawnError });
}

const assertFails = (result, pattern) => {
  assert.equal(result.ok, false, `expected failure, got ${JSON.stringify(result)}`);
  assert.ok(result.errors.some((e) => pattern.test(e)), `no error matching ${pattern}: ${JSON.stringify(result.errors)}`);
  assert.equal(result.warnings.length, 0, 'no exception is reported as applied when the gate fails');
};

describe('dependency security gate', () => {
  it('passes with no vulnerabilities (1)', () => {
    const lock = lockfile();
    lock.packages['node_modules/multer'].version = '2.5.0';
    const r = run({ exitCode: 0, vulns: {}, lock });
    assert.deepEqual(r, { ok: true, errors: [], warnings: [], notices: [] });
  });

  it('passes with exactly the accepted advisory and reports it as a warning (2)', () => {
    const r = run();
    assert.equal(r.ok, true, JSON.stringify(r.errors));
    assert.equal(r.warnings.length, 1);
    assert.match(r.warnings[0], /GHSA-q7qp-rjg7-q26m/);
    assert.match(r.warnings[0], /multer 2\.4\.0/);
    assert.match(r.warnings[0], /not fixed/);
  });

  it('fails on a new High advisory (3)', () => {
    assertFails(run({ vulns: { lodash: advisoryEntry('lodash', 'high') } }), /HIGH GHSA-xxxx-yyyy-zzzz in lodash/);
  });

  it('fails on a new Critical advisory (4)', () => {
    assertFails(run({ vulns: { lodash: advisoryEntry('lodash', 'critical') } }), /CRITICAL GHSA-xxxx-yyyy-zzzz in lodash/);
  });

  describe('accepted advisory plus another advisory (5)', () => {
    it('fails when another package has a High advisory', () => {
      assertFails(run({ vulns: { ...acceptedVulns(), lodash: advisoryEntry('lodash', 'high') } }), /HIGH GHSA-xxxx-yyyy-zzzz in lodash \(.*\): not accepted/);
    });

    it('still reports the known advisory when the gate fails, without applying its exception', () => {
      const r = run({ vulns: { ...acceptedVulns(), lodash: advisoryEntry('lodash', 'high') } });
      assert.equal(r.warnings.length, 0);
      assert.ok(r.notices.some((n) => /GHSA-q7qp-rjg7-q26m \(multer, high\) is also reported.*not applied/.test(n)), JSON.stringify(r.notices));
    });

    it('fails on a second advisory in multer itself (the exception covers one advisory, not the package)', () => {
      const vulns = acceptedVulns();
      vulns.multer.via.push({ ...multerAdvisory(), source: 2, url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc', title: 'another multer issue', range: '<3.0.0' });
      assertFails(run({ vulns }), /HIGH GHSA-aaaa-bbbb-cccc in multer \(another multer issue\): not accepted/);
    });

    it('fails on a Critical advisory in @nestjs/platform-express itself', () => {
      const vulns = acceptedVulns();
      vulns['@nestjs/platform-express'].severity = 'critical';
      vulns['@nestjs/platform-express'].via.push(advisoryEntry('@nestjs/platform-express', 'critical').via[0]);
      assertFails(run({ vulns }), /CRITICAL GHSA-xxxx-yyyy-zzzz in @nestjs\/platform-express \(.*\): not accepted/);
    });

    it('passes with a notice when the other advisory is below High', () => {
      const r = run({ vulns: { ...acceptedVulns(), lodash: advisoryEntry('lodash', 'moderate') } });
      assert.equal(r.ok, true, JSON.stringify(r.errors));
      assert.equal(r.warnings.length, 1);
      assert.match(r.notices[0], /moderate GHSA-xxxx-yyyy-zzzz in lodash \(.*\): below the gate threshold/);
    });
  });

  describe('fails closed on malformed or unavailable audit data (6)', () => {
    const cases = [
      ['npm cannot be started', { spawnError: 'spawn npm ENOENT' }, /could not run/],
      ['unexpected exit code', { exitCode: 2 }, /exited with code 2/],
      ['terminated process', { exitCode: null }, /exited with code null/],
      ['empty output', { stdout: '' }, /not valid JSON/],
      ['truncated JSON', { stdout: JSON.stringify(report(acceptedVulns())).slice(0, 200) }, /not valid JSON/],
      ['JSON that is not an object', { stdout: '[]' }, /not a JSON object/],
      ['npm audit error object (e.g. registry unreachable)', { stdout: JSON.stringify({ error: { code: 'ENOAUDIT', summary: 'Your configured registry does not support audit requests.' } }) }, /npm audit reported an error/],
      ['older report format', { stdout: JSON.stringify({ ...report(acceptedVulns()), auditReportVersion: 1 }) }, /unsupported auditReportVersion/],
      ['missing vulnerabilities', { stdout: JSON.stringify({ auditReportVersion: 2, metadata: report({}).metadata }) }, /missing "vulnerabilities"/],
      ['missing counts', { stdout: JSON.stringify({ auditReportVersion: 2, vulnerabilities: {} }) }, /metadata.vulnerabilities/],
      ['counts that do not match the entries', { stdout: JSON.stringify({ ...report(acceptedVulns()), metadata: report({}).metadata }) }, /metadata reports 0 high, entries contain 2/],
      ['exit code 1 without vulnerabilities', { exitCode: 1, vulns: {} }, /exited with code 1 but reported no vulnerabilities/],
      ['exit code 0 with High vulnerabilities', { exitCode: 0 }, /exited with code 0 but reported High/],
    ];
    for (const [name, input, pattern] of cases) it(name, () => assertFails(run(input), pattern));

    it('unknown severity', () => {
      const vulns = acceptedVulns();
      vulns.multer.severity = 'severe';
      const bad = report(vulns);
      bad.metadata.vulnerabilities = report(acceptedVulns()).metadata.vulnerabilities;
      assertFails(run({ stdout: JSON.stringify(bad) }), /unknown severity/);
    });

    it('malformed advisory in "via"', () => {
      const vulns = acceptedVulns();
      vulns.multer.via = [{ name: 'multer' }];
      assertFails(run({ vulns }), /malformed advisory/);
    });

    it('"via" naming a package without its own entry', () => {
      const vulns = acceptedVulns();
      vulns['@nestjs/platform-express'].via = ['busboy'];
      assertFails(run({ vulns }), /via "busboy" has no entry of its own/);
    });

    it('an entry whose severity its advisories do not explain', () => {
      const vulns = { ...acceptedVulns(), lodash: advisoryEntry('lodash', 'moderate') };
      vulns.lodash.severity = 'critical';
      assertFails(run({ vulns }), /lodash"\]: severity critical does not match its sources \(highest: moderate\)/);
    });

    it('an entry claiming less than the entry it comes via', () => {
      const vulns = { ...acceptedVulns(), dep: { ...advisoryEntry('dep', 'moderate'), via: ['multer'] } };
      assertFails(run({ vulns }), /dep"\]: severity moderate does not match its sources \(highest: high\)/);
    });

    it('missing lockfile data', () => assertFails(run({ lock: {} }), /no "packages" map/));
    it('missing lockfile data with an empty report', () => assertFails(run({ exitCode: 0, vulns: {}, lock: {} }), /no "packages" map/));
    it('source scan not run', () => assertFails(run({ usage: {} }), /source scan .* did not run/));

    it('an empty report while the vulnerable multer is installed (incomplete audit data)', () => {
      assertFails(run({ exitCode: 0, vulns: {} }), /did not report this advisory although multer 2\.4\.0 is installed/);
    });

    it('other findings, but not the assessed advisory, while the vulnerable multer is installed', () => {
      assertFails(run({ vulns: { lodash: advisoryEntry('lodash', 'moderate') } }), /did not report this advisory/);
    });
  });

  describe('fails when the assessed dependency path or version changes (7)', () => {
    const mutate = (fn) => {
      const lock = lockfile();
      fn(lock.packages);
      return lock;
    };

    it('unexpected multer version', () => {
      assertFails(run({ lock: mutate((p) => (p['node_modules/multer'].version = '2.4.1')) }), /multer version is 2\.4\.1, assessed: 2\.4\.0/);
    });

    it('a second, nested copy of multer', () => {
      assertFails(run({ lock: mutate((p) => (p['node_modules/foo/node_modules/multer'] = { version: '2.3.0' })) }), /multer is installed at/);
    });

    it('a new package depending on multer', () => {
      assertFails(run({ lock: mutate((p) => (p['node_modules/express-fileupload-x'] = { version: '1.0.0', dependencies: { multer: '^2.0.0' } })) }), /new dependent of multer: node_modules\/express-fileupload-x/);
    });

    it('a different @nestjs/platform-express version', () => {
      assertFails(run({ lock: mutate((p) => (p['node_modules/@nestjs/platform-express'].version = '11.2.9')) }), /platform-express version is 11\.2\.9, assessed: 11\.2\.8/);
    });

    it('@nestjs/platform-express no longer pinning multer 2.4.0', () => {
      assertFails(run({ lock: mutate((p) => (p['node_modules/@nestjs/platform-express'].dependencies.multer = '^2.4.0')) }), /requires multer "\^2\.4\.0"/);
    });

    it('a published package depending on @nestjs/platform-express at runtime', () => {
      assertFails(run({ lock: mutate((p) => (p['packages/nestjs'].dependencies = { '@nestjs/platform-express': '^11.0.0' })) }), /packages\/nestjs depends on @nestjs\/platform-express through dependencies, devDependencies, peerDependencies/);
      assertFails(run({ lock: mutate((p) => (p['packages/core'].dependencies = { '@nestjs/platform-express': '^11.0.0' })) }), /new dependent of @nestjs\/platform-express: packages\/core/);
    });

    it('the example app no longer private', () => {
      assertFails(run({ mf: { ...manifests(), 'examples/nestjs-typeorm-mariadb': { private: false } } }), /is not a private workspace/);
    });

    it('@nestjs/core peer no longer optional', () => {
      assertFails(run({ lock: mutate((p) => delete p['node_modules/@nestjs/core'].peerDependenciesMeta) }), /no longer optional/);
    });

    it('advisory data changed (severity or affected range)', () => {
      const critical = acceptedVulns();
      critical.multer.via[0].severity = 'critical';
      critical.multer.severity = 'critical';
      critical['@nestjs/platform-express'].severity = 'critical';
      assertFails(run({ vulns: critical }), /GHSA-q7qp-rjg7-q26m on multer no longer matches its assessment \(severity/);
      const range = acceptedVulns();
      range.multer.via[0].range = '>=2.0.0 <2.6.0';
      assertFails(run({ vulns: range }), /no longer matches its assessment \(range/);
    });

    it('audit reports multer at a different path', () => {
      const vulns = acceptedVulns();
      vulns.multer.nodes = ['node_modules/@nestjs/platform-express/node_modules/multer'];
      assertFails(run({ vulns }), /multer found at/);
    });

    it('another package now vulnerable through multer or @nestjs/platform-express', () => {
      const vulns = acceptedVulns();
      vulns.multer.effects.push('some-uploader');
      vulns['some-uploader'] = { name: 'some-uploader', severity: 'high', isDirect: false, via: ['multer'], effects: [], range: '*', nodes: ['node_modules/some-uploader'], fixAvailable: false };
      assertFails(run({ vulns }), /unexpected audit entry some-uploader/);
    });

    it('@nestjs/platform-express missing from the audit chain', () => {
      const vulns = acceptedVulns();
      delete vulns['@nestjs/platform-express'];
      vulns.multer.effects = [];
      assertFails(run({ vulns }), /assessed audit entry @nestjs\/platform-express is missing/);
    });

    it('the affected feature (multer upload handling) used in this repository', () => {
      assertFails(run({ usage: { 'GHSA-q7qp-rjg7-q26m': ['examples/nestjs-typeorm-mariadb/src/upload.controller.ts'] } }), /affected feature is now used in examples/);
    });
  });

  describe('source scan for the affected feature', () => {
    const pattern = ACCEPTED[0].affectedUsage;

    it('recognises every way of loading multer, not only the bare name in single or double quotes', () => {
      for (const text of ["require('multer')", 'from "multer"', 'require(`multer`)', "import('multer/lib/x')", 'from "multer/storage/disk"', "import x from '@nestjs/platform-express/multer'"]) {
        assert.match(text, pattern);
      }
      for (const text of ['const multerless = 1;', "'multers'", '// multer is mentioned here']) assert.doesNotMatch(text, pattern);
    });

    it('throws on a directory it cannot read: an unscanned tree is not "no usage"', () => {
      const root = mkdtempSync(join(tmpdir(), 'so-audit-gate-'));
      try {
        assert.throws(() => findUsage(root, ['does-not-exist'], pattern), /ENOENT/);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('finds upload interceptors and multer imports, and skips node_modules and excluded paths', () => {
      const root = mkdtempSync(join(tmpdir(), 'so-audit-gate-'));
      try {
        const write = (rel, text) => {
          mkdirSync(join(root, rel, '..'), { recursive: true });
          writeFileSync(join(root, rel), text);
        };
        write('examples/app/src/upload.controller.ts', "@UseInterceptors(FileInterceptor('file', { fileFilter }))");
        write('packages/x/src/storage.ts', "import multer from 'multer';");
        write('packages/x/src/plain.ts', 'export const files = 1; // "profile" is not a match');
        write('packages/x/node_modules/dep/index.js', "require('multer')");
        write('tests/security/gate.mjs', "'multer'");
        assert.deepEqual(findUsage(root, ['packages', 'examples', 'tests'], pattern, ['tests/security']).sort(), [
          'examples/app/src/upload.controller.ts',
          'packages/x/src/storage.ts',
        ]);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    });
  });

  // The command CI runs, against this repository's lockfile and source tree, with a stand-in for npm.
  describe('command line', () => {
    const gate = fileURLToPath(new URL('./audit-gate.mjs', import.meta.url));
    const fakeNpm = `const fs = require('node:fs');
fs.writeFileSync(process.env.FAKE_NPM_ARGS, JSON.stringify(process.argv.slice(2)));
process.stdout.write(process.env.FAKE_NPM_STDOUT);
process.exitCode = Number(process.env.FAKE_NPM_EXIT);
`;
    const cli = ({ stdout, exit = 1, script = gate, npmPath }) => {
      const dir = mkdtempSync(join(tmpdir(), 'so-audit-gate-cli-'));
      try {
        const fake = join(dir, 'npm-cli.cjs');
        const args = join(dir, 'args.json');
        writeFileSync(fake, fakeNpm);
        const env = { ...process.env, npm_execpath: npmPath ?? fake, FAKE_NPM_ARGS: args, FAKE_NPM_STDOUT: stdout, FAKE_NPM_EXIT: String(exit) };
        const r = spawnSync(process.execPath, [typeof script === 'function' ? script(dir) : script], { env, encoding: 'utf8' });
        return { status: r.status, out: r.stdout, args: existsSync(args) ? JSON.parse(readFileSync(args, 'utf8')) : null };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const accepted = () => JSON.stringify(report(acceptedVulns()));
    /**
     * A disposable repository that still holds the assessed chain (`lockfile()`: platform-express 11.2.8, multer 2.4.0),
     * with a copy of the gate script, the two private workspace manifests and no use of the affected feature. Since
     * 2026-11-11 this repository's own lockfile resolves 11.2.9 and multer 2.5.0, so the tests of the exception's
     * command-line behavior run here instead (the internal remediation record, not published).
     */
    const assessedRepo = (dir) => {
      const repo = join(dir, 'repo');
      for (const d of ['tests/security', 'packages/nestjs', 'examples/nestjs-typeorm-mariadb']) mkdirSync(join(repo, d), { recursive: true });
      writeFileSync(join(repo, 'tests', 'security', 'audit-gate.mjs'), readFileSync(gate));
      writeFileSync(join(repo, 'package-lock.json'), JSON.stringify(lockfile()));
      writeFileSync(join(repo, 'packages', 'nestjs', 'package.json'), JSON.stringify({ name: '@sqlorbit/nestjs', private: true }));
      writeFileSync(join(repo, 'examples', 'nestjs-typeorm-mariadb', 'package.json'), JSON.stringify({ name: 'example', private: true }));
      return join(repo, 'tests', 'security', 'audit-gate.mjs');
    };

    it('accepted advisory: exit 0, a warning annotation naming it (in a repository that still holds the assessed chain)', () => {
      const r = cli({ stdout: accepted(), script: assessedRepo });
      assert.equal(r.status, 0, r.out);
      assert.match(r.out, /^::warning title=Accepted dependency advisory::.*GHSA-q7qp-rjg7-q26m/m);
      assert.match(r.out, /Dependency security gate: PASSED/);
    });

    it('audits every dependency type, whatever the environment would omit', () => {
      assert.deepEqual(cli({ stdout: accepted() }).args, ['audit', '--json', '--include=dev', '--include=optional', '--include=peer']);
    });

    it('new Critical advisory: exit 1, an error annotation, and the known advisory still named', () => {
      const r = cli({ stdout: JSON.stringify(report({ ...acceptedVulns(), lodash: advisoryEntry('lodash', 'critical') })) });
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /^::error title=Dependency security gate::CRITICAL GHSA-xxxx-yyyy-zzzz in lodash/m);
      assert.match(r.out, /^::notice title=npm audit::GHSA-q7qp-rjg7-q26m/m);
      assert.doesNotMatch(r.out, /^::warning/m);
      assert.match(r.out, /Dependency security gate: FAILED/);
    });

    const failures = [
      ['malformed output', { stdout: '{ not json' }, /not valid JSON/],
      ['empty output with an unexpected exit code', { stdout: '', exit: 2 }, /exited with code 2/],
      ['an npm audit error object', { stdout: JSON.stringify({ error: { code: 'ENOTFOUND', summary: 'registry unreachable' } }) }, /npm audit reported an error/],
      ['npm that cannot start', { stdout: '', npmPath: join(tmpdir(), 'so-audit-gate-no-such-npm.cjs') }, /not valid JSON/],
      ['an empty report while the vulnerable multer is installed', { stdout: JSON.stringify(report({})), exit: 0, script: assessedRepo }, /did not report this advisory/],
      // This repository since 2026-11-11 (platform-express 11.2.9, multer 2.5.0): a report of the advisory cannot be
      // accepted, because the installed chain is no longer the assessed one.
      ['the accepted advisory reported against this repository\'s lockfile, which no longer holds the assessed chain', { stdout: accepted() }, /multer version is 2\.5\.0, assessed: 2\.4\.0: reassess/],
    ];
    for (const [name, input, pattern] of failures) {
      it(`${name}: exit 1, no warning`, () => {
        const r = cli(input);
        assert.equal(r.status, 1, r.out);
        assert.match(r.out, pattern);
        assert.doesNotMatch(r.out, /^::warning/m);
      });
    }

    it('runs when started through a symlink, instead of exiting 0 without auditing', () => {
      const r = cli({
        stdout: JSON.stringify(report({ lodash: advisoryEntry('lodash', 'critical') })),
        script: (dir) => {
          const link = join(dir, 'link');
          symlinkSync(dirname(gate), link, 'junction');
          return join(link, basename(gate));
        },
      });
      assert.equal(r.status, 1, r.out);
      assert.match(r.out, /Dependency security gate: FAILED/);
    });
  });
});
