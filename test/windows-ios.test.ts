import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import test from 'node:test';
import { AppiumClient } from '../electron/appium-client.js';
import { runDoctor } from '../server/doctor.js';
import {
  detectWindowsItunes,
  isIos17OrNewer,
  parseGoIosAppsForWda,
  parseGoIosDeviceList,
  parseWindowsServiceState,
} from '../server/windows-ios.js';
import { relevantConnectionChecks } from '../src/connection-diagnostic.js';

test('parseWindowsServiceState 准确识别 Apple Mobile Device Service 状态', () => {
  assert.equal(parseWindowsServiceState('SERVICE_NAME: Apple Mobile Device Service\n        STATE              : 4  RUNNING'), 'running');
  assert.equal(parseWindowsServiceState('SERVICE_NAME: Apple Mobile Device Service\n        STATE              : 1  STOPPED'), 'stopped');
  assert.equal(parseWindowsServiceState('[SC] EnumQueryServicesStatus:OpenService FAILED 1060'), 'missing');
});

test('detectWindowsItunes 覆盖已运行、已装未启动、未安装三种场景', async () => {
  const running = await detectWindowsItunes({
    exec: async () => ({ stdout: 'STATE : 4 RUNNING', stderr: '' }),
    pathExists: () => false,
  });
  assert.equal(running.status, 'ok');
  assert.equal(running.running, true);

  const stopped = await detectWindowsItunes({
    exec: async () => ({ stdout: 'STATE : 1 STOPPED', stderr: '' }),
    pathExists: () => true,
  });
  assert.equal(stopped.status, 'warn');
  assert.equal(stopped.installed, true);
  assert.equal(stopped.running, false);

  const missing = await detectWindowsItunes({
    exec: async () => { throw new Error('1060'); },
    pathExists: () => false,
  });
  assert.equal(missing.status, 'warn');
  assert.equal(missing.installed, false);
});

test('parseGoIosDeviceList 与 parseGoIosAppsForWda 兼容 JSON 和文本格式', () => {
  const list = parseGoIosDeviceList(JSON.stringify({
    deviceList: [
      { Udid: '00008101-000175502280001E', DeviceName: 'iPhone 12 Mini', ProductVersion: '15.2.1' },
      { Udid: '00008130-0011223344556677', DeviceName: 'iPhone 15 Pro', ProductVersion: '18.1' },
    ],
  }));
  assert.equal(list.length, 2);
  assert.equal(list[0].udid, '00008101-000175502280001E');
  assert.equal(list[0].productVersion, '15.2.1');
  assert.equal(isIos17OrNewer(list[0].productVersion), false);
  assert.equal(isIos17OrNewer(list[1].productVersion), true);

  const wda = parseGoIosAppsForWda(JSON.stringify([
    { CFBundleIdentifier: 'com.apple.mobilesafari' },
    { CFBundleIdentifier: 'com.company.WebDriverAgentRunner.xctrunner' },
  ]));
  assert.equal(wda, 'com.company.WebDriverAgentRunner.xctrunner');
});

test('Windows runDoctor 包含 itunes 与 go-ios 体检项，且连接诊断按 Windows iOS 检查', async () => {
  const report = await runDoctor({
    platform: 'win32',
    packageManager: 'winget',
    nodeVersion: 'v24.0.0',
    fetchStatus: async () => true,
    scrcpyServer: async () => 'C:\\EchoBench\\resources\\scrcpy-server',
    exec: async (file, args) => {
      if (file === 'sc' && args[0] === 'query') return { stdout: 'STATE : 4 RUNNING', stderr: '' };
      if (file.endsWith('ios.exe') || file === 'ios') return { stdout: 'go-ios v1.0.145', stderr: '' };
      if (args.includes('driver')) return { stdout: 'uiautomator2@8.7.0', stderr: '' };
      if (file.includes('adb')) return { stdout: 'Android Debug Bridge version 1.0.41', stderr: '' };
      if (file === 'scrcpy') return { stdout: 'scrcpy 3.2', stderr: '' };
      if (file === 'java') return { stdout: 'openjdk version "17.0.17"', stderr: '' };
      return { stdout: '', stderr: '' };
    },
  });

  assert.equal(report.system.capabilities.ios, true);
  const ids = new Set(report.checks.map((c) => c.id));
  assert.equal(ids.has('itunes'), true);
  assert.equal(ids.has('go-ios'), true);
  assert.equal(ids.has('xcode'), false);
  assert.equal(ids.has('driver-xcuitest'), false);

  const winIosChecks = relevantConnectionChecks(report, 'ios');
  assert.deepEqual(winIosChecks.map((c) => c.id).sort(), ['go-ios', 'itunes', 'node']);
});

test('AppiumClient 在 wdaDirectUrl 模式下直连 WDA 并映射原生 /wda/* 接口', async () => {
  const requests: Array<{ method: string; url: string; body: unknown }> = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const raw = Buffer.concat(chunks).toString('utf8');
    const body = raw ? JSON.parse(raw) : undefined;
    requests.push({ method: req.method ?? 'GET', url: req.url ?? '/', body });

    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/session' && req.method === 'POST') {
      res.end(JSON.stringify({ value: { sessionId: 'wda-sess-1', capabilities: {} } }));
      return;
    }
    if (req.url === '/session/wda-sess-1/window/rect') {
      res.end(JSON.stringify({ value: { x: 0, y: 0, width: 390, height: 844 } }));
      return;
    }
    if (req.url === '/session/wda-sess-1/wda/activeAppInfo') {
      res.end(JSON.stringify({ value: { bundleId: 'com.demo.ios' } }));
      return;
    }
    if (req.url === '/session/wda-sess-1/wda/apps/terminate') {
      res.end(JSON.stringify({ value: true }));
      return;
    }
    res.end(JSON.stringify({ value: null }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;

  try {
    const client = new AppiumClient();
    const state = await client.createSession({
      platform: 'ios',
      deviceId: '00008101-000175502280001E',
      bundleId: 'com.demo.ios',
      wdaDirectUrl: `http://127.0.0.1:${port}`,
      skipSourceCache: true,
    });
    assert.equal(state.sessionId, 'wda-sess-1');
    assert.equal(state.width, 390);

    const active = await client.currentApp();
    assert.equal(active, 'com.demo.ios');
    assert.equal(await client.terminateApp('com.demo.ios'), true);
    await client.activateApp('com.demo.ios');
    await client.openDeepLink('demo://home');
    await client.doubleTap({ label: 'btn', mode: 'coordinate', coordinate: { xRatio: 0.5, yRatio: 0.5 } });
    await client.longPress({ label: 'btn', mode: 'coordinate', coordinate: { xRatio: 0.5, yRatio: 0.5 } }, 800);
    await client.closeSession();

    const urls = requests.map((r) => `${r.method} ${r.url}`);
    assert.ok(urls.includes('POST /session'));
    assert.ok(urls.includes('GET /session/wda-sess-1/wda/activeAppInfo'));
    assert.ok(urls.includes('POST /session/wda-sess-1/wda/apps/terminate'));
    assert.ok(urls.includes('POST /session/wda-sess-1/wda/apps/activate'));
    assert.ok(urls.includes('POST /session/wda-sess-1/url'));
    assert.ok(urls.includes('POST /session/wda-sess-1/wda/doubleTap'));
    assert.ok(urls.includes('POST /session/wda-sess-1/wda/touchAndHold'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('AppiumClient wdaDirectUrl 兼容低版本 WDA（/window/size 与 /wda/tap/0 降级）', async () => {
  const requests: string[] = [];
  const server = createServer(async (req, res) => {
    for await (const _chunk of req) { /* consume */ }
    requests.push(`${req.method} ${req.url}`);
    if (req.url === '/session' && req.method === 'POST') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ sessionId: 'legacy-wda-1', value: {} }));
      return;
    }
    if (req.url === '/session/legacy-wda-1/window/rect' || req.url === '/session/legacy-wda-1/actions') {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ value: { error: 'unknown command', message: 'not implemented' } }));
      return;
    }
    if (req.url === '/session/legacy-wda-1/window/size') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ value: { width: 375, height: 667 } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ value: null }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  try {
    const client = new AppiumClient();
    const state = await client.createSession({
      platform: 'ios',
      deviceId: 'legacy-ios-12',
      wdaDirectUrl: `http://127.0.0.1:${port}`,
      skipSourceCache: true,
    });
    assert.equal(state.sessionId, 'legacy-wda-1');
    assert.equal(state.width, 375);
    assert.equal(state.height, 667);

    await client.tapPoint(100, 200);
    assert.ok(requests.includes('GET /session/legacy-wda-1/window/size'));
    assert.ok(requests.includes('POST /session/legacy-wda-1/wda/tap/0'));
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
