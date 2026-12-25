import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const SIDECAR_DIR = path.join(PLUGIN_ROOT, 'sidecars', 'quota-panel');

// 1. Validate manifests and files
const pluginJson = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, 'plugin.json'), 'utf8'));
assert.equal(pluginJson.name, 'quota-monitor');
assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, pluginJson.logo)), 'logo file must exist');

const sidecarJson = JSON.parse(fs.readFileSync(path.join(SIDECAR_DIR, 'sidecar.json'), 'utf8'));
assert.equal(sidecarJson.restart_policy, 'always');
assert.equal(sidecarJson.has_web_ui, true);
assert.equal(sidecarJson.ui_config.views[0].entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
assert.ok(fs.existsSync(path.join(SIDECAR_DIR, sidecarJson.args[0])), 'server.mjs must exist');

const widgetBytes = fs.readFileSync(path.join(SIDECAR_DIR, 'desktop-widget.ps1'));
assert.equal(widgetBytes[0], 0xef, 'desktop-widget.ps1 must have UTF-8 BOM for Windows PowerShell 5.1');
assert.equal(widgetBytes[1], 0xbb);
assert.equal(widgetBytes[2], 0xbf);
assert.notEqual(widgetBytes[3], 0xef, 'desktop-widget.ps1 must not have duplicate UTF-8 BOM');
console.log('[PASS] Manifest, file structure & UTF-8 BOM checks');

// 2. Spin up mock Connect-RPC Language Server (loopback only)
const EXPECTED_CSRF = 'test-csrf-token-12345';
let geminiFrac = 0.84;
let claudeFrac = 0.42;
let promptCredits = 500;
let rpcCalls = 0;

const mockLs = http.createServer((req, res) => {
  if (req.url === '/exa.language_server_pb.LanguageServerService/GetUserStatus') {
    rpcCalls += 1;
    assert.equal(req.headers['x-codeium-csrf-token'], EXPECTED_CSRF);
    assert.equal(req.headers['connect-protocol-version'], '1');
    const reset5h = new Date(Date.now() + 3.5 * 3600000).toISOString();
    const resetWeek = new Date(Date.now() + 96 * 3600000).toISOString();
    const body = {
      userStatus: {
        name: 'Test User',
        email: 'tester@example.com',
        planStatus: {
          planInfo: {
            teamsTier: 'TEAMS_TIER_PRO',
            planName: 'Google AI Pro',
            monthlyPromptCredits: 1000,
            monthlyFlowCredits: 2000,
            canBuyMoreCredits: true,
          },
          availablePromptCredits: promptCredits,
          availableFlowCredits: 1600,
          availableCredits: 250,
          overageEnabled: true,
        },
        cascadeModelConfigData: {
          clientModelConfigs: [
            {
              label: 'Gemini 4 Neon (High)',
              modelOrAlias: { model: 'gemini-4-neon-high' },
              isRecommended: true,
              supportsImages: true,
              quotaInfo: { remainingFraction: geminiFrac, resetTime: reset5h },
            },
            {
              label: 'Gemini 4 Carbon (Medium)',
              modelOrAlias: { model: 'gemini-4-carbon-medium' },
              supportsImages: true,
              quotaInfo: { remainingFraction: geminiFrac, resetTime: reset5h },
            },
            {
              label: 'Claude Sonnet 4.5',
              modelOrAlias: { model: 'claude-sonnet-4.5' },
              supportsImages: true,
              quotaInfo: { remainingFraction: claudeFrac, resetTime: resetWeek },
            },
          ],
        },
      },
    };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
    return;
  }
  res.writeHead(404);
  res.end('{}');
});

await new Promise((resolve) => mockLs.listen(0, '127.0.0.1', resolve));
const mockPort = mockLs.address().port;

const probeSrv = http.createServer();
await new Promise((resolve) => probeSrv.listen(0, '127.0.0.1', resolve));
const sidecarPort = probeSrv.address().port;
await new Promise((resolve) => probeSrv.close(resolve));

const tmpDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-qm-test-'));

const child = spawn(process.execPath, ['server.mjs'], {
  cwd: SIDECAR_DIR,
  env: {
    ...process.env,
    ANTIGRAVITY_SIDECAR_WEB_PORT: String(sidecarPort),
    ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${mockPort}`,
    ANTIGRAVITY_CSRF_TOKEN: EXPECTED_CSRF,
    ANTIGRAVITY_EXECUTABLE_DATA_DIR: tmpDataDir,
    QUOTA_MONITOR_POLL_MS: '60000',
    QUOTA_MONITOR_NO_WIDGET: '1',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});

let stdoutBuf = '';
let stderrBuf = '';
child.stdout.on('data', (d) => (stdoutBuf += d.toString()));
child.stderr.on('data', (d) => (stderrBuf += d.toString()));

async function waitForListening() {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    if (stdoutBuf.includes(`http://127.0.0.1:${sidecarPort}`)) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Sidecar did not start. stdout=${stdoutBuf} stderr=${stderrBuf}`);
}

try {
  await waitForListening();
  console.log('[PASS] Sidecar booted on dynamic ANTIGRAVITY_SIDECAR_WEB_PORT');

  const base = `http://127.0.0.1:${sidecarPort}`;

  const htmlRes = await fetch(`${base}/`);
  assert.equal(htmlRes.status, 200);
  const html = await htmlRes.text();
  assert.ok(html.includes('Quota Monitor'));

  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.service, 'quota-monitor');
  console.log('[PASS] Static HTML & /health verified');

  const q1 = await (await fetch(`${base}/api/quota`)).json();
  assert.equal(q1.connected, true);
  assert.equal(q1.snapshot.account.planName, 'Google AI Pro');
  assert.equal(q1.snapshot.summary.totalModels, 3);
  assert.equal(q1.snapshot.summary.totalPools, 2);
  assert.equal(q1.snapshot.summary.lowestRemainingPct, 42);
  assert.equal(q1.snapshot.credits.prompt.available, 500);
  assert.equal(q1.snapshot.credits.ai.available, 250);
  console.log('[PASS] Quota normalization, pool grouping & credits verified');

  // SSE stream + live delta
  const sseEvents = [];
  const sseAbort = new AbortController();
  const sseReady = new Promise((resolve, reject) => {
    const req = http.get(`${base}/api/events`, (res) => {
      assert.equal(res.statusCode, 200);
      assert.ok(res.headers['content-type'].includes('text/event-stream'));
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk.toString();
        const parts = buf.split('\n\n');
        buf = parts.pop();
        for (const p of parts) {
          const evMatch = p.match(/^event:\s*(.+)$/m);
          const dataMatch = p.match(/^data:\s*(.+)$/m);
          if (evMatch && dataMatch) {
            sseEvents.push({ event: evMatch[1].trim(), data: JSON.parse(dataMatch[1]) });
            if (evMatch[1].trim() === 'snapshot' && sseEvents.length === 1) resolve();
          }
        }
      });
    });
    req.on('error', reject);
    sseAbort.signal.addEventListener('abort', () => req.destroy());
  });

  await sseReady;

  geminiFrac = 0.78;
  promptCredits = 485;
  const q2 = await (await fetch(`${base}/api/refresh`, { method: 'POST' })).json();
  assert.equal(q2.snapshot.credits.prompt.available, 485);

  await new Promise((r) => setTimeout(r, 150));
  sseAbort.abort();

  const deltaEv = sseEvents.find((e) => e.event === 'delta');
  assert.ok(deltaEv, 'SSE should emit delta event');
  assert.equal(deltaEv.data.events.find((e) => e.kind === 'drop').deltaPct, -6);
  assert.equal(deltaEv.data.events.find((e) => e.kind === 'credit').deltaValue, -15);
  console.log('[PASS] Real-time SSE snapshot + delta push verified');

  const wStatus = await (await fetch(`${base}/api/widget`)).json();
  assert.equal(wStatus.autoStart, true);
  const wUpdated = await (
    await fetch(`${base}/api/widget`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoStart: false }),
    })
  ).json();
  assert.equal(wUpdated.widget.autoStart, false);
  console.log('[PASS] Widget API & persistence verified');

  assert.ok(rpcCalls >= 2);
  console.log('ALL TESTS PASSED!');
} finally {
  child.kill('SIGTERM');
  await new Promise((r) => setTimeout(r, 200));
  mockLs.close();
  fs.rmSync(tmpDataDir, { recursive: true, force: true });
}
