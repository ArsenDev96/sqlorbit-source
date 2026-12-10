'use strict';
const fs = require('node:fs');
const path = require('node:path');

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};

/**
 * Loads the prebuilt dashboard files into memory once. Only files that exist
 * in dist/ at load time can ever be served (an allow-list by construction).
 */
function loadDashboardAssets(dir = path.join(__dirname, 'dist')) {
  const files = new Map();
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    throw new Error(`SQLOrbit: dashboard assets not found in ${dir}. Run "npm run build" in the SQLOrbit repository.`);
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name);
    const type = Object.hasOwn(CONTENT_TYPES, ext) ? CONTENT_TYPES[ext] : undefined;
    if (!type) continue;
    files.set(entry.name, { contentType: type, body: fs.readFileSync(path.join(dir, entry.name)) });
  }
  if (!files.has('index.html')) throw new Error(`SQLOrbit: ${dir} does not contain index.html`);
  return { get: (name) => files.get(name), names: () => [...files.keys()] };
}

module.exports = { loadDashboardAssets };
