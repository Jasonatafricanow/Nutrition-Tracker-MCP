import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('package.json, package-lock.json, and server.json versions stay in sync', () => {
  const pkg = JSON.parse(readFileSync(resolve(ROOT, 'package.json'), 'utf8'));
  const lock = JSON.parse(readFileSync(resolve(ROOT, 'package-lock.json'), 'utf8'));
  const server = JSON.parse(readFileSync(resolve(ROOT, 'server.json'), 'utf8'));

  assert.equal(lock.version, pkg.version);
  assert.equal(lock.packages?.['']?.version, pkg.version);
  assert.equal(server.version, pkg.version);

  const ociPkgs = (server.packages || []).filter((p) => p.registryType === 'oci');
  assert.ok(ociPkgs.length > 0, 'server.json must declare an OCI package entry');
  for (const entry of ociPkgs) {
    assert.ok(
      entry.identifier.endsWith(`:${pkg.version}`),
      `OCI tag ${entry.identifier} must match package version ${pkg.version}`,
    );
  }

  const geminiExt = JSON.parse(readFileSync(resolve(ROOT, 'gemini-extension.json'), 'utf8'));
  assert.equal(geminiExt.version, pkg.version);
});
