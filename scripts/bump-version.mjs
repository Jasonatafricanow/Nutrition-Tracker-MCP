#!/usr/bin/env node
/**
 * Bump Nutrition-Tracker-MCP version across all manifests in lockstep.
 *
 * Usage:
 *   node scripts/bump-version.mjs 5.7.1
 *   node scripts/bump-version.mjs 5.7.1 --dry-run
 *   node scripts/bump-version.mjs 5.7.1 --tag
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const IMAGE_TAG_RE = /ghcr\.io\/jasonatafricanow\/nutrition-tracker-mcp:\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/g;

function updateJson(relPath, mutator, dryRun) {
  const full = resolve(ROOT, relPath);
  const raw = readFileSync(full, 'utf8');
  const data = JSON.parse(raw);
  mutator(data);
  const next = JSON.stringify(data, null, 2) + '\n';
  const changed = next !== raw;
  if (changed && !dryRun) {
    writeFileSync(full, next, 'utf8');
  }
  return changed;
}

function updateText(relPath, replacer, dryRun) {
  const full = resolve(ROOT, relPath);
  const raw = readFileSync(full, 'utf8');
  const next = replacer(raw);
  const changed = next !== raw;
  if (changed && !dryRun) {
    writeFileSync(full, next, 'utf8');
  }
  return changed;
}

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const doTag = args.includes('--tag');
const rawVersion = args.find((a) => !a.startsWith('-'));

if (!rawVersion) {
  console.error('Usage: node scripts/bump-version.mjs <version> [--dry-run] [--tag]');
  process.exit(2);
}

const version = rawVersion.replace(/^v/, '');
if (!SEMVER_RE.test(version)) {
  console.error(`error: invalid version '${rawVersion}'`);
  process.exit(2);
}

const touched = [
  ['package.json', updateJson('package.json', (d) => { d.version = version; }, dryRun)],
  ['package-lock.json', updateJson('package-lock.json', (d) => {
    d.version = version;
    if (d.packages && d.packages['']) d.packages[''].version = version;
  }, dryRun)],
  ['server.json', updateJson('server.json', (d) => {
    d.version = version;
    for (const pkg of d.packages || []) {
      if (pkg.registryType === 'oci') {
        const base = pkg.identifier.split(':').slice(0, -1).join(':');
        pkg.identifier = `${base}:${version}`;
      } else if (pkg.registryType === 'npm') {
        pkg.version = version;
      }
    }
  }, dryRun)],
  ['gemini-extension.json', updateJson('gemini-extension.json', (d) => {
    d.version = version;
    for (const srv of Object.values(d.mcpServers || {})) {
      if (Array.isArray(srv.args)) {
        srv.args = srv.args.map((a) =>
          typeof a === 'string' ? a.replace(IMAGE_TAG_RE, `ghcr.io/jasonatafricanow/nutrition-tracker-mcp:${version}`) : a,
        );
      }
    }
  }, dryRun)],
  ['.mcp.json', updateText('.mcp.json', (t) => t.replace(IMAGE_TAG_RE, `ghcr.io/jasonatafricanow/nutrition-tracker-mcp:${version}`), dryRun)],
  ['README.md', updateText('README.md', (t) => t.replace(IMAGE_TAG_RE, `ghcr.io/jasonatafricanow/nutrition-tracker-mcp:${version}`), dryRun)],
  ['llms.txt', updateText('llms.txt', (t) => t.replace(IMAGE_TAG_RE, `ghcr.io/jasonatafricanow/nutrition-tracker-mcp:${version}`), dryRun)],
];

const prefix = dryRun ? '[dry-run] ' : '';
for (const [name, changed] of touched) {
  console.log(`${prefix}${name}: ${changed ? 'updated' : 'unchanged'}`);
}

if (doTag) {
  if (dryRun) {
    console.log(`[dry-run] would commit and create tag v${version}`);
    process.exit(0);
  }
  const files = touched.map(([name]) => name);
  execFileSync('git', ['-C', ROOT, 'add', ...files], { stdio: 'inherit' });
  execFileSync('git', ['-C', ROOT, 'commit', '-m', `chore(release): bump version to v${version}`], { stdio: 'inherit' });
  execFileSync('git', ['-C', ROOT, 'tag', '-a', `v${version}`, '-m', `v${version}`], { stdio: 'inherit' });
  console.log(`Created commit and tag v${version}. Push with: git push && git push origin v${version}`);
}
