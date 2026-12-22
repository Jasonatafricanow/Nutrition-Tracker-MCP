import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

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
    setTimeout(resolve, 1500).unref();
  });
}

function rawHttp(port, method, reqPath, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method, path: reqPath, headers },
      (res) => {
        if (reqPath.startsWith('/api/stream') && res.statusCode === 200) {
          res.destroy();
          return resolve({ status: res.statusCode, headers: res.headers, body: '' });
        }
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
      }
    );
    req.on('error', reject);
    if (body !== null) req.write(body);
    req.end();
  });
}

async function startDashboard(extraEnv = {}, withHousehold = false) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'nutrition-sec-'));
  const port = await freePort();
  const env = {
    ...process.env,
    PORT: String(port),
    HOST: '127.0.0.1',
    DB_PATH: path.join(dir, 'test.db'),
    NUTRITION_TIME_ZONE: 'Asia/Shanghai',
    ...extraEnv,
  };
  if (!Object.hasOwn(extraEnv, 'NUTRITION_API_TOKEN')) delete env.NUTRITION_API_TOKEN;
  if (!Object.hasOwn(extraEnv, 'HEALTH_WEBHOOK_TOKEN')) delete env.HEALTH_WEBHOOK_TOKEN;
  if (!Object.hasOwn(extraEnv, 'DASHBOARD_ALLOWED_HOSTS')) delete env.DASHBOARD_ALLOWED_HOSTS;
  if (withHousehold) {
    const hhCfg = path.join(dir, 'household.json');
    writeFileSync(hhCfg, JSON.stringify({ timeZone: 'Asia/Shanghai', members: [{ id: 'alice', name: 'Alice', mode: 'performance' }] }));
    env.HOUSEHOLD_CONFIG = hhCfg;
    env.HOUSEHOLD_DATA_DIR = dir;
  } else {
    delete env.HOUSEHOLD_CONFIG;
    delete env.HOUSEHOLD_DATA_DIR;
  }

  const child = spawn(process.execPath, ['server.js', '--no-stdio'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw Error('Server exited early: ' + stderr);
    try {
      const r = await rawHttp(port, 'GET', '/api/health', { Host: `127.0.0.1:${port}` });
      if (r.status === 200) {
        return {
          port,
          url: `http://127.0.0.1:${port}`,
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

test('P1-31: strict Host allowlist blocks DNS rebinding across all Express routes and honors DASHBOARD_ALLOWED_HOSTS', async () => {
  const s = await startDashboard({ DASHBOARD_ALLOWED_HOSTS: 'nas.local,custom.local:8443' }, true);
  try {
    // Untrusted Host rejected with 403 across ALL routes
    const routes = [
      ['GET', '/'],
      ['GET', '/api/health'],
      ['GET', '/api/snapshot'],
      ['GET', '/api/advisory'],
      ['GET', '/api/stream'],
      ['GET', '/api/session'],
      ['GET', '/api/household'],
      ['POST', '/api/mcp-dispatch'],
    ];
    for (const [method, p] of routes) {
      const r = await rawHttp(
        s.port,
        method,
        p,
        { Host: `evil.rebind.example:${s.port}`, 'Content-Type': 'application/json' },
        method === 'POST' ? '{}' : null
      );
      assert.equal(r.status, 403, `expected 403 on ${method} ${p} for untrusted Host`);
    }

    // Allowed loopback hosts and DASHBOARD_ALLOWED_HOSTS pass
    for (const okHost of [`localhost:${s.port}`, `127.0.0.1:${s.port}`, `[::1]:${s.port}`, 'nas.local', 'custom.local:8443']) {
      const r = await rawHttp(s.port, 'GET', '/api/snapshot', { Host: okHost });
      assert.equal(r.status, 200, `expected 200 for allowed Host ${okHost}`);
    }
    // Wrong port for explicit host:port entry rejected
    const wrongPort = await rawHttp(s.port, 'GET', '/api/snapshot', { Host: 'custom.local:9999' });
    assert.equal(wrongPort.status, 403);

    // Cross-site Sec-Fetch-Site and cross-origin Origin / Referer rejected across API routes
    for (const p of ['/api/snapshot', '/api/advisory', '/api/stream', '/api/session', '/api/household']) {
      const rSite = await rawHttp(s.port, 'GET', p, { Host: `127.0.0.1:${s.port}`, 'Sec-Fetch-Site': 'cross-site' });
      assert.equal(rSite.status, 403, `expected 403 for Sec-Fetch-Site: cross-site on ${p}`);
      const rOrig = await rawHttp(s.port, 'GET', p, { Host: `127.0.0.1:${s.port}`, Origin: 'https://evil.example' });
      assert.equal(rOrig.status, 403, `expected 403 for cross-origin Origin on ${p}`);
      const rRef = await rawHttp(s.port, 'GET', p, { Host: `127.0.0.1:${s.port}`, Referer: 'https://evil.example/page' });
      assert.equal(rRef.status, 403, `expected 403 for cross-origin Referer on ${p}`);
    }

    // Defensive HTTP headers on HTML and API responses
    const htmlRes = await rawHttp(s.port, 'GET', '/', { Host: `127.0.0.1:${s.port}` });
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(htmlRes.headers['x-frame-options'], 'DENY');
    assert.match(htmlRes.headers['content-security-policy'] || '', /default-src 'self'/);
    assert.match(htmlRes.headers['content-security-policy'] || '', /frame-ancestors 'none'/);
  } finally {
    await s.close();
  }
});

test('P1-31: /api/session does not bypass NUTRITION_API_TOKEN or non-loopback auth', async () => {
  const token = 'nutrition-api-secret-token-0123456789';
  const s = await startDashboard({ NUTRITION_API_TOKEN: token });
  try {
    // Unauthenticated /api/session MUST NOT leak write-capable csrfToken
    const unauthSession = await rawHttp(s.port, 'GET', '/api/session', { Host: `127.0.0.1:${s.port}` });
    assert.equal(unauthSession.status, 401);
    assert.ok(!unauthSession.body.includes('csrfToken'));

    // Authenticated /api/session succeeds
    const authSession = await rawHttp(s.port, 'GET', '/api/session', {
      Host: `127.0.0.1:${s.port}`,
      Authorization: `Bearer ${token}`,
    });
    assert.equal(authSession.status, 200);
    const { csrfToken } = JSON.parse(authSession.body);
    assert.ok(csrfToken?.length >= 32);

    // Even with csrfToken, /api/mcp-dispatch requires NUTRITION_API_TOKEN when configured
    const csrfOnly = await rawHttp(
      s.port,
      'POST',
      '/api/mcp-dispatch',
      {
        Host: `127.0.0.1:${s.port}`,
        'Content-Type': 'application/json',
        'X-Nutrition-CSRF': csrfToken,
      },
      JSON.stringify({ tool: 'get_snapshot', args: {} })
    );
    assert.equal(csrfOnly.status, 401);

    // Non-JSON Content-Type rejected with 415
    const badCt = await rawHttp(
      s.port,
      'POST',
      '/api/mcp-dispatch',
      {
        Host: `127.0.0.1:${s.port}`,
        'Content-Type': 'text/plain',
        Authorization: `Bearer ${token}`,
      },
      JSON.stringify({ tool: 'get_snapshot', args: {} })
    );
    assert.equal(badCt.status, 415);

    // Valid Bearer + JSON succeeds
    const okWrite = await rawHttp(
      s.port,
      'POST',
      '/api/mcp-dispatch',
      {
        Host: `127.0.0.1:${s.port}`,
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      JSON.stringify({ tool: 'set_profile', args: { goalKcal: -250 } })
    );
    assert.equal(okWrite.status, 200);
  } finally {
    await s.close();
  }

  // Non-loopback bind (0.0.0.0) without NUTRITION_API_TOKEN fails closed on /api/session and /api/mcp-dispatch
  const sLan = await startDashboard({ HOST: '0.0.0.0' });
  try {
    const lanSession = await rawHttp(sLan.port, 'GET', '/api/session', { Host: `127.0.0.1:${sLan.port}` });
    assert.equal(lanSession.status, 401);
    const lanWrite = await rawHttp(
      sLan.port,
      'POST',
      '/api/mcp-dispatch',
      { Host: `127.0.0.1:${sLan.port}`, 'Content-Type': 'application/json' },
      JSON.stringify({ tool: 'set_profile', args: { goalKcal: -250 } })
    );
    assert.equal(lanWrite.status, 401);
  } finally {
    await sLan.close();
  }
});

test('P1-32: viewport.html eliminates dynamic inline onclick handlers and uses delegated listeners', () => {
  const html = readFileSync(path.join(ROOT, 'viewport.html'), 'utf8');
  for (const fn of ['keepDish', 'dropRecipe', 'doseFix', 'doseRemove', 'cookedMenu', 'editMeal', 'delMeal', 'editHouseholdMeal', 'loadHouseholdMeals']) {
    const re = new RegExp(`onclick="[^"]*${fn}\\(`);
    assert.doesNotMatch(html, re, `Found unsafe inline onclick calling ${fn}()`);
  }
  assert.match(html, /data-stock-act="keep-dish"/);
  assert.match(html, /data-stock-act="drop-recipe"/);
  assert.match(html, /data-stock-act="dose-fix"/);
  assert.match(html, /data-stock-act="dose-remove"/);
  assert.match(html, /\$\('stock-cards'\)\.addEventListener\('click',onStockActionClick\)/);

  // Verify embedded script parses with zero JS syntax errors
  const match = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(match, 'viewport.html must contain a <script> tag');
  assert.doesNotThrow(() => new vm.Script(match[1], { filename: 'viewport.html' }));
});
