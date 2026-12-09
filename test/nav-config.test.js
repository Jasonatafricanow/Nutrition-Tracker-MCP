import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createServer } from 'node:net';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PKG_VERSION = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

async function freePort() {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function stopChild(child) {
  if (child.exitCode !== null) return;
  await new Promise((resolve) => {
    child.once('exit', resolve);
    child.kill();
    setTimeout(resolve, 1500);
  });
}

async function startServer(extraEnv = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nutrition-nav-'));
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    NUTRITION_HOME: dir,
    NUTRITION_TIME_ZONE: 'Asia/Shanghai',
    ...extraEnv,
  };
  delete env.DB_PATH;
  delete env.HOUSEHOLD_CONFIG;
  delete env.HOUSEHOLD_DATA_DIR;
  if (!Object.hasOwn(extraEnv, 'NUTRITION_NAV_LINKS_JSON')) delete env.NUTRITION_NAV_LINKS_JSON;
  if (!Object.hasOwn(extraEnv, 'NUTRITION_HUB_TITLE')) delete env.NUTRITION_HUB_TITLE;
  if (!Object.hasOwn(extraEnv, 'NUTRITION_EVERYDAY_PACKS')) delete env.NUTRITION_EVERYDAY_PACKS;

  const child = spawn(process.execPath, ['server.js', '--no-stdio'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  for (let i = 0; i < 80; i++) {
    if (child.exitCode !== null) throw Error('Server exited early: ' + stderr);
    try {
      const r = await fetch(url + '/api/health');
      if (r.ok) {
        return {
          url,
          dir,
          async close() {
            await stopChild(child);
            rmSync(dir, { recursive: true, force: true });
          },
        };
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 40));
  }
  await stopChild(child);
  rmSync(dir, { recursive: true, force: true });
  throw Error('Server start timeout: ' + stderr);
}

test('CLI --version and --help exit cleanly without creating any database', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nutrition-cli-'));
  try {
    const env = { ...process.env, NUTRITION_HOME: dir };
    delete env.DB_PATH;

    for (const flag of ['--version', '-v']) {
      const res = spawnSync(process.execPath, ['server.js', flag], { cwd: ROOT, env, encoding: 'utf8' });
      assert.equal(res.status, 0);
      assert.equal(res.stdout.trim(), PKG_VERSION);
    }

    for (const flag of ['--help', '-h']) {
      const res = spawnSync(process.execPath, ['server.js', flag], { cwd: ROOT, env, encoding: 'utf8' });
      assert.equal(res.status, 0);
      assert.match(res.stdout, /DB_PATH/);
      assert.match(res.stdout, /NUTRITION_HOME/);
      assert.match(res.stdout, /HEALTH_WEBHOOK_TOKEN/);
      assert.match(res.stdout, /NUTRITION_EVERYDAY_PACKS/);
      assert.match(res.stdout, /--demo/);
      assert.match(res.stdout, /--no-stdio/);
    }

    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('default session returns empty navLinks, health endpoint reports metadata, and DB lands in NUTRITION_HOME', async () => {
  const s = await startServer();
  try {
    const health = await (await fetch(s.url + '/api/health')).json();
    assert.deepEqual(health, {
      ok: true,
      service: 'nutrition-tracker-mcp',
      version: PKG_VERSION,
      household: false,
      packs: ['core'],
    });

    const session = await (await fetch(s.url + '/api/session')).json();
    assert.ok(session.csrfToken?.length >= 32);
    assert.equal(session.hubTitle, '面板');
    assert.deepEqual(session.navLinks, []);

    assert.equal(existsSync(path.join(s.dir, 'nutrition.db')), true);

    const html = await (await fetch(s.url + '/')).text();
    assert.match(html, /<nav class="pb-hub" id="pb-hub" hidden><\/nav>/);
    assert.match(html, /--pb-hub-bg:/);
    assert.match(html, /function renderHubNav\(/);
    assert.match(html, /document\.createElement\("a"\)/);
    assert.doesNotMatch(html, /\/app\/piweb|\/app\/proxypanel|\/app\/stock|家里的面板|xiyue/i);
  } finally {
    await s.close();
  }
});

test('NUTRITION_NAV_LINKS_JSON allows relative/http(s) links and strips unsafe schemes and invalid items', async () => {
  const rawLinks = [
    { key: 'chat', label: '助手', href: '/app/assistant/chat' },
    { key: 'nutrition', label: '健康', href: '/app/nutrition/', current: true },
    { key: 'docs', label: '文档', href: 'https://example.org/docs' },
    { key: 'local', label: '内网', href: 'http://127.0.0.1:8765/v1/health' },
    { key: 'xss1', label: '恶意1', href: 'javascript:alert(1)' },
    { key: 'xss2', label: '恶意2', href: '  JaVaScRiPt:void(0)  ' },
    { key: 'xss3', label: '恶意3', href: 'data:text/html,<script>alert(1)</script>' },
    { key: 'proto', label: '协议相对', href: '//evil.example/phish' },
    { key: 'bslash', label: '反斜杠', href: '/\\evil.example/phish' },
    { key: 'empty', label: '   ', href: '/valid' },
    { key: 'long', label: 'A'.repeat(41), href: '/valid' },
    { key: 'nohref', label: '无链接' },
    'not-an-object',
  ];
  const s = await startServer({
    NUTRITION_HUB_TITLE: '我的服务导航',
    NUTRITION_NAV_LINKS_JSON: JSON.stringify(rawLinks),
    NUTRITION_EVERYDAY_PACKS: 'kitchen,meds',
  });
  try {
    const session = await (await fetch(s.url + '/api/session')).json();
    assert.equal(session.hubTitle, '我的服务导航');
    assert.deepEqual(session.navLinks, [
      { key: 'chat', label: '助手', href: '/app/assistant/chat', current: false },
      { key: 'nutrition', label: '健康', href: '/app/nutrition/', current: true },
      { key: 'docs', label: '文档', href: 'https://example.org/docs', current: false },
      { key: 'local', label: '内网', href: 'http://127.0.0.1:8765/v1/health', current: false },
    ]);

    const health = await (await fetch(s.url + '/api/health')).json();
    assert.deepEqual(health.packs.sort(), ['core', 'kitchen', 'meds']);
  } finally {
    await s.close();
  }
});

test('malformed NUTRITION_NAV_LINKS_JSON falls back cleanly to empty array', async () => {
  const s = await startServer({ NUTRITION_NAV_LINKS_JSON: '{not-json' });
  try {
    const session = await (await fetch(s.url + '/api/session')).json();
    assert.equal(session.hubTitle, '面板');
    assert.deepEqual(session.navLinks, []);
  } finally {
    await s.close();
  }
});
