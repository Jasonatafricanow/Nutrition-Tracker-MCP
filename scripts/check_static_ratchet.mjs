#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const EMPTY_CATCH_RE = new RegExp('(?:\\bcatch\\s*(?:\\([^)]*\\))?|\\.catch\\s*\\(\\s*(?:\\([^)]*\\)|[A-Za-z_$][\\w$]*)?\\s*=>)\\s*\\{(?:\\s|\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)*\\}', 'g');
const USELESS_CATCH_RE = new RegExp('\\bcatch\\s*\\(\\s*([A-Za-z_$][\\w$]*)\\s*\\)\\s*\\{\\s*throw\\s+\\1\\s*;?\\s*\\}', 'g');
const REQUIRED_HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'];

const argv = process.argv.slice(2);
let root = process.cwd();
let baselinePath = resolve(root, 'scripts/static-ratchet-baseline.json');
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--root') root = resolve(process.cwd(), argv[++i]);
  else if (argv[i] === '--baseline') baselinePath = resolve(process.cwd(), argv[++i]);
}

const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
const failures = [];
const rootJs = readdirSync(root).filter((f) => f.endsWith('.js')).sort();
const scriptFiles = readdirSync(join(root, 'scripts'))
  .filter((f) => f.endsWith('.mjs') || f.endsWith('.js'))
  .map((f) => `scripts/${f}`)
  .sort();

let totalEmpty = 0;
let totalUseless = 0;
for (const rel of [...rootJs, ...scriptFiles]) {
  const abs = join(root, rel);
  const syntax = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8' });
  if (syntax.status !== 0) failures.push(`syntax error in ${rel}: ${(syntax.stderr || '').trim()}`);
  const src = readFileSync(abs, 'utf8');
  const emptyCount = (src.match(EMPTY_CATCH_RE) || []).length;
  const uselessCount = (src.match(USELESS_CATCH_RE) || []).length;
  totalEmpty += emptyCount;
  totalUseless += uselessCount;
  const maxEmpty = baseline.emptyCatches[rel] ?? 0;
  if (emptyCount > maxEmpty) failures.push(`${rel}: empty catches ${emptyCount} > baseline ${maxEmpty}`);
  if (uselessCount > (baseline.maxUselessCatches ?? 0)) failures.push(`${rel}: useless catches ${uselessCount} > 0`);
  if (rootJs.includes(rel)) {
    const lines = src.split('\n').length - (src.endsWith('\n') ? 1 : 0);
    const maxLines = baseline.maxFileLines[rel] ?? baseline.defaultMaxFileLines;
    if (lines > maxLines) failures.push(`${rel}: ${lines} lines > ceiling ${maxLines}`);
  }
}

const { TOOL_DEFS } = await import(pathToFileURL(join(root, 'engine.js')).href);
const serverSrc = readFileSync(join(root, 'server.js'), 'utf8');
const toolKeys = Object.keys(TOOL_DEFS).sort();
for (const name of toolKeys) {
  const def = TOOL_DEFS[name];
  if (typeof def?.description !== 'string' || !def.description.trim()) failures.push(`TOOL_DEFS.${name}: missing description`);
  if (!def?.shape || typeof def.shape !== 'object') failures.push(`TOOL_DEFS.${name}: missing shape`);
  for (const hint of REQUIRED_HINTS) {
    if (typeof def?.annotations?.[hint] !== 'boolean') failures.push(`TOOL_DEFS.${name}: annotations.${hint} must be boolean`);
  }
  if (!serverSrc.includes(`mcp.registerTool('${name}'`)) failures.push(`server.js: missing TOOL_DEFS.${name}`);
}
for (const m of serverSrc.matchAll(/engineTool\('([^']+)'\)/g)) {
  if (!Object.hasOwn(TOOL_DEFS, m[1])) failures.push(`server.js: unknown engineTool('${m[1]}')`);
}
if (!serverSrc.includes("if(!['everyday','compact','full'].includes(surface))")) {
  failures.push("server.js: MCP_TOOL_SURFACE allowlist drifted from ['everyday','compact','full']");
}
const evStart = serverSrc.indexOf("if (surface==='everyday') {");
const evEnd = evStart === -1 ? -1 : serverSrc.indexOf('\n  }', evStart);
const everydayBlock = evStart === -1 || evEnd === -1 ? '' : serverSrc.slice(evStart, evEnd);
const everydayTools = [...everydayBlock.matchAll(/mcp\.registerTool\('([^']+)'/g)].map((m) => m[1]).sort();
if (everydayTools.join(',') !== 'nutrition_execute,nutrition_query') {
  failures.push(`server.js: everyday surface tools drifted (${everydayTools.join(', ')})`);
}

if (failures.length > 0) {
  console.error(`[static-ratchet] FAIL (${failures.length} violation(s)):`);
  for (const msg of failures) console.error(`  - ${msg}`);
  process.exit(1);
}
const maxEmptyTotal = Object.values(baseline.emptyCatches).reduce((a, b) => a + b, 0);
console.log(`[static-ratchet] PASS: ${rootJs.length + scriptFiles.length} files | syntax=OK | emptyCatches=${totalEmpty}/${maxEmptyTotal} | uselessCatches=${totalUseless}/0 | TOOL_DEFS=${toolKeys.length} | surfaces=everyday(2),compact,full`);
