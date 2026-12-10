/**
 * The GitHub Actions workflows as text, and the readers the workflow tests share (no YAML parser is installed). Used
 * by tests/ci/release-workflow.test.mjs and by the private tests/ci/self-hosted-workflows.private.test.mjs; moved
 * unchanged out of release-workflow.test.mjs (Step 257 T-1).
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = join(repo, '.github', 'workflows');
export const workflows = Object.fromEntries(readdirSync(dir).filter((f) => /\.ya?ml$/.test(f)).map((f) => [f, readFileSync(join(dir, f), 'utf8').replace(/\r\n/g, '\n')]));

/** The steps of a workflow: each `- ` item with its indented continuation lines. */
export const steps = (text) => text.split(/\n(?= +- )/).filter((s) => /^ +- (uses|run|name):/.test(s));
/** `jobs.<id>` blocks, by id. */
export function jobs(text) {
  const body = text.slice(text.indexOf('\njobs:\n') + 7);
  const out = {};
  for (const block of body.split(/\n(?=  [a-z][\w-]*:\n)/)) {
    const id = /^ {2}([a-z][\w-]*):/.exec(block)?.[1];
    if (id) out[id] = block;
  }
  return out;
}
export const permissionsOf = (block) => {
  const m = /\n {4}permissions:\n((?: {6}[a-z-]+: [a-z]+\n)+)/.exec(`${block}\n`);
  return m ? Object.fromEntries(m[1].trim().split('\n').map((l) => l.trim().split(': '))) : null;
};

/** The workflows that run on the owner's self-hosted Linux runner. They are private: never in the public snapshot. */
export const SELF_HOSTED = ['self-hosted-compat.yml', 'self-hosted-e2e.yml', 'self-hosted-encoding.yml', 'self-hosted-install.yml', 'self-hosted-linux.yml', 'self-hosted-mysql.yml'];
