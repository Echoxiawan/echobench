import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn, execFile, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { mkdir, readFile, stat } from 'node:fs/promises';
import { delimiter, extname, join, normalize, resolve } from 'node:path';
import { homedir } from 'node:os';
import { AppiumClient } from '../electron/appium-client.js';
import { configureAdbEnvironment, configureAdbServerPort, resolveAdbExecutable } from './adb.js';
import { buildAdbInputArgs, detectAndroidDisplayId, detectAndroidDisplayInfo } from './android-display.js';
import { repairAppiumCache } from './appium-cache.js';
import { analyzeElement, applyLiveMatches, isOccurrenceLocator, isScopedLocator, rectWithin, type LiveCandidateMatch } from '../electron/locator.js';
import { generateAiCase, testAiConnection } from './ai.js';
import { flattenElementTree } from './inspector.js';
import { generateJava } from '../electron/export-java.js';
import { generatePython } from '../electron/export-python.js';
import { runReplay, type ReplayAdapter } from '../electron/replay.js';
import { generateJavaScript, parseScript, stringifyExportScript, validateScript } from '../electron/script.js';
import { runDoctor } from './doctor.js';
import { applySimulatorStates, detectIosPlatformVersion, parseAdbDevices, parseSimctlStates, parseXctraceDevices } from './devices.js';
import { createIosSessionWithAutoWda, detectIosSigning, resolveXcodeDeveloperDir } from './ios-signing.js';
import { listWindowsIosDevices, windowsWda } from './windows-ios.js';
import { formatLogEntry, logger } from './logger.js';
import { BatchReplayManager, defaultBatchReportDir, resolveReportDir } from './batch-replay.js';
import { ScriptRepoManager } from './script-repo.js';
import { MultiDeviceManager } from './multi.js';
import { autoInstallDrivers, runInstall } from './setup.js';
import { getSystemInfo } from './system.js';
import { VideoStreamManager } from './video-stream.js';
import type { Device, KeyName, Locator, LocatorCandidate, MultiAction, MultiDeviceSelection, Point, ProjectScript, ReplayReport, ReportWebhookConfig, SessionConfig, Target, TargetMode } from '../src/types.js';
import { connectionEnvironmentError } from '../src/connection-diagnostic.js';
import { HttpError, mapApiError, readJsonBody, validateAttachSessionRequest, validateBatchStartRequest, validateSessionConfig } from './api-validation.js';

const run = promisify(execFile);
const projectRoot = process.env.ECHOBENCH_APP_ROOT?.trim() || process.cwd();
configureAndroidEnvironment();
configureAdbEnvironment({ appRoot: projectRoot });
const adbServer = configureAdbServerPort();
const client = new AppiumClient();
const video = new VideoStreamManager({
  logger,
  onAndroidDisplayChange: (deviceId, displayId) => {
    if (activeConfig?.platform === 'android' && activeConfig.deviceId === deviceId) {
      void client.setAndroidDisplayId(displayId).catch((cause) => {
        logger.warn('video', `同步 Appium currentDisplayId=${displayId} 失败`, cause);
      });
    }
  },
});
const multi = new MultiDeviceManager({ ensureAppium: startAppium, detectSigning: detectIosSigning, video });
const batch = new BatchReplayManager({ ensureAppium: startAppium, detectSigning: detectIosSigning, video, emit });
const scriptRepo = new ScriptRepoManager();

function usesAdbAndroid(): boolean { return activeConfig?.platform === 'android' && !attachedSession; }
const eventClients = new Set<ServerResponse>();
logger.setSink((entry) => emit('server-log', { line: formatLogEntry(entry) }));
const releaseUrl = 'https://github.com/Echoxiawan/echobench/releases/latest';

async function appVersion(): Promise<string> {
  try {
    const value = JSON.parse(await readFile(join(projectRoot, 'package.json'), 'utf8')) as { version?: unknown };
    return typeof value.version === 'string' ? value.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
let appiumProcess: ChildProcessWithoutNullStreams | null = null;
let appiumStartup: Promise<void> | null = null;
let activeConfig: SessionConfig | null = null;
let androidStayOnBackup: { deviceId: string; value: string } | null = null;
let recordingActive = false;
let attachedSession = false;
let attachedVideo: 'android' | 'ios' | 'none' = 'none';
let attachedMjpegPort: number | undefined;
let shuttingDown = false;
let browserCleanupTimer: NodeJS.Timeout | null = null;
let sessionMutation: Promise<void> = Promise.resolve();
let devicePollTimer: NodeJS.Timeout | null = null;
let devicePolling = false;
let deviceSnapshot = '';

function configureAndroidEnvironment(): void {
  const candidates = [
    process.env.ANDROID_SDK_ROOT,
    process.env.ANDROID_HOME,
    process.platform === 'darwin' ? join(homedir(), 'Library', 'Android', 'sdk') : undefined,
    process.platform === 'win32' && process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Android', 'Sdk') : undefined,
    process.platform === 'win32' ? join(homedir(), 'AppData', 'Local', 'Android', 'Sdk') : undefined,
    process.platform === 'linux' ? join(homedir(), 'Android', 'Sdk') : undefined,
  ].filter((value): value is string => Boolean(value));
  const sdkRoot = candidates.find((candidate) => existsSync(candidate));
  if (!sdkRoot) return;
  process.env.ANDROID_SDK_ROOT = sdkRoot;
  process.env.ANDROID_HOME = sdkRoot;
  const platformTools = join(sdkRoot, 'platform-tools');
  const pathEntries = (process.env.PATH ?? '').split(delimiter);
  if (existsSync(platformTools) && !pathEntries.includes(platformTools)) {
    process.env.PATH = `${platformTools}${delimiter}${process.env.PATH ?? ''}`;
  }
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/api/events') return openEventStream(response);
    if (url.pathname === '/api/video/android') {
      if (!activeConfig || activeConfig.platform !== 'android') return sendJson(response, 409, { error: '当前不是 Android 会话' });
      const clientId = url.searchParams.get('clientId') ?? undefined;
      if (attachedSession) {
        if (attachedVideo !== 'android') return sendJson(response, 409, { error: '附加会话没有可用的 Android 视频设备' });
        return await video.streamAndroid(activeConfig.deviceId, response, { clientId });
      }
      await wakeAndroid(activeConfig.deviceId);
      return await video.streamAndroid(activeConfig.deviceId, response, { clientId });
    }
    if (url.pathname === '/api/video/ios') {
      if (!activeConfig || activeConfig.platform !== 'ios') return sendJson(response, 409, { error: '当前不是 iOS 会话' });
      if (attachedSession && attachedVideo !== 'ios') return sendJson(response, 409, { error: '附加会话没有提供 WDA MJPEG 端口' });
      video.streamIos(response, attachedSession ? attachedMjpegPort ?? 9100 : 9100); return;
    }
    if (url.pathname === '/api/multi/video' && request.method === 'GET') {
      const deviceId = url.searchParams.get('deviceId') ?? '';
      if (!deviceId) return sendJson(response, 400, { error: '缺少 deviceId' });
      const clientId = url.searchParams.get('clientId') ?? undefined;
      return await multi.streamVideo(deviceId, response, clientId);
    }
    if (url.pathname === '/api/batch/video' && request.method === 'GET') {
      const deviceId = url.searchParams.get('deviceId') ?? '';
      if (!deviceId) return sendJson(response, 400, { error: '缺少 deviceId' });
      const clientId = url.searchParams.get('clientId') ?? undefined;
      return await batch.streamVideo(deviceId, response, clientId);
    }
    if (url.pathname.startsWith('/api/')) return await handleApi(request, response, url.pathname);
    await serveStatic(url.pathname, response);
  } catch (cause) {
    logger.error('http', `${request.method ?? 'GET'} ${request.url ?? '/'} 请求失败`, cause);
    const error = mapApiError(cause);
    sendJson(response, error.status, { error: error.message });
  }
});

server.listen(Number(process.env.PORT) || 4710, '127.0.0.1', () => {
  logger.info('server', `EchoBench 已启动：http://127.0.0.1:${Number(process.env.PORT) || 4710}`, { logFile: logger.path });
  setTimeout(() => { void logStartupEnvironment(); }, 800).unref();
  startDevicePolling();
});

async function handleApi(request: IncomingMessage, response: ServerResponse, path: string): Promise<void> {
  const method = request.method ?? 'GET';
  if (method === 'GET' && path === '/api/health') return sendJson(response, 200, { ok: true });
  if (method === 'GET' && path === '/api/app-info') {
    return sendJson(response, 200, {
      version: await appVersion(),
      releaseUrl,
      desktop: process.env.ECHOBENCH_DESKTOP === '1',
    });
  }
  if (method === 'POST' && path === '/api/session/attach') {
    const input = validateAttachSessionRequest(await readBody(request));
    const appiumUrl = input.appiumUrl.replace(/\/+$/, '');
    const sessionId = input.sessionId;
    if (input.platform === 'ios' && process.platform !== 'darwin' && process.platform !== 'win32') throw new HttpError(400, '当前操作系统不支持 iOS 自动化，仅 macOS / Windows 支持');
    const mjpegPort = input.mjpegPort;
    const state = await mutateSession(async () => {
      if (batch.isActive()) throw new HttpError(409, '批量回放正在运行中，请先停止批量回放后再附加会话');
      await multi.stop();
      await releaseSessionResources();
      const video = input.platform === 'android'
        ? (input.deviceId?.trim() ? 'android' : 'none')
        : (mjpegPort ? 'ios' : 'none');
      const attached = await client.attachSession(sessionId, input.platform, appiumUrl);
      attachedSession = true;
      attachedVideo = video;
      attachedMjpegPort = mjpegPort;
      activeConfig = { platform: input.platform, deviceId: input.deviceId?.trim() || sessionId };
      logger.info('session', '已附加外部 Appium 会话', { appiumUrl, sessionId, platform: input.platform, video });
      return { ...attached, attached: true, video };
    });
    return sendJson(response, 200, state);
  }
  if (method === 'GET' && path === '/api/devices') return sendJson(response, 200, await listDevices());
  if (method === 'POST' && path === '/api/server/start') { await startAppium(); return sendJson(response, 200, { ok: true }); }
  if (method === 'POST' && path === '/api/session') {
    const config = validateSessionConfig(await readBody(request));
    if (config.platform === 'ios' && process.platform !== 'darwin' && process.platform !== 'win32') {
      throw new HttpError(400, '当前操作系统不支持 iOS 自动化，仅 macOS / Windows 支持');
    }
    const environmentReport = await runDoctor();
    const environmentError = connectionEnvironmentError(environmentReport, config.platform);
    if (environmentError) throw new Error(environmentError);
    // Windows 下 iOS 真机直连 go-ios 转发的 WDA，无需启动 Appium；macOS iOS 与全平台 Android 正常拉起 Appium。
    if (!(config.platform === 'ios' && process.platform === 'win32')) {
      await startAppium();
    }
    logger.info('session', '创建 Appium 会话', {
      platform: config.platform,
      deviceId: config.deviceId,
      appPackage: config.packageName,
      appActivity: config.activity,
      bundleId: config.bundleId,
      appPath: Boolean(config.app),
    });
    const session = await mutateSession(async () => {
      if (batch.isActive()) throw new HttpError(409, '批量回放正在运行中，请先停止批量回放后再连接单设备');
      await multi.stop();
      await releaseSessionResources();
      if (config.platform === 'android') await prepareAndroidDevice(config.deviceId);
      if (config.platform === 'ios' && !config.platformVersion) {
        config.platformVersion = await detectIosPlatformVersion(config.deviceId);
      }
      try {
        const created = config.platform === 'ios'
          ? await createIosSessionWithAutoWda(config, (resolved) => client.createSession(resolved), {
            log: (level, msg, detail) => logger[level]('ios', msg, detail),
          })
          : await client.createSession(config);
        attachedSession = false;
        attachedVideo = config.platform;
        attachedMjpegPort = undefined;
        activeConfig = config;
        recordingActive = false;
        if (config.platform === 'android') {
          await syncActiveAndroidDisplay();
        }
        const fg = await detectSessionForegroundApp().catch(() => ({ appId: null, activity: null }));
        logger.info('session', '会话已创建', { sessionId: created.sessionId, width: created.width, height: created.height, foregroundApp: fg.appId ?? undefined });
        return { ...created, attached: false, video: config.platform, ...(fg.appId ? { foregroundApp: fg.appId } : {}), ...(fg.activity ? { foregroundActivity: fg.activity } : {}) };
      } catch (cause) {
        logger.error('session', '创建 Appium 会话失败', cause);
        if (config.platform === 'android') await restoreAndroidDevice(config.deviceId);
        const message = cause instanceof Error ? cause.message : String(cause);
        if (config.platform === 'ios' && /requires a development team|xcodebuild failed with code 65/i.test(message)) {
          const hint = 'iOS 真机需要 WebDriverAgent 签名：请填写 XCODE TEAM ID，或在 Xcode 中为 WebDriverAgentRunner 配置开发团队和 provisioning profile。';
          logger.warn('session', hint);
          throw new Error(`${message}\n${hint}`);
        }
        if (config.platform === 'ios' && /RemoteXPC tunnel|Tunnel registry port not found/i.test(message)) {
          const hint = 'iOS 18+ 真机需要通过 USB 连接，并先在项目目录运行 sudo node node_modules/appium/index.js driver run xcuitest tunnel-creation；纯 Wi-Fi 连接无法创建 RemoteXPC 隧道。';
          logger.warn('session', hint);
          throw new Error(`${message}\n${hint}`);
        }
        throw cause;
      }
    });
    return sendJson(response, 200, session);
  }
  if ((method === 'DELETE' && path === '/api/session') || (method === 'POST' && path === '/api/session/release')) {
    recordingActive = false;
    await mutateSession(releaseSessionResources);
    return sendJson(response, 200, { ok: true });
  }
  if (method === 'POST' && path === '/api/session/video/stop') {
    if (activeConfig?.platform === 'android') {
      await video.stopAndroid(activeConfig.deviceId).catch(() => undefined);
    }
    return sendJson(response, 200, { ok: true });
  }
  if (method === 'POST' && path === '/api/record/state') {
    const value = await readBody<{ recording?: boolean }>(request);
    recordingActive = value.recording === true;
    return sendJson(response, 200, { ok: true, recording: recordingActive });
  }
  if (method === 'POST' && path === '/api/multi/start') {
    const value = await readBody<{ devices?: MultiDeviceSelection[]; bundleId?: string }>(request);
    if (!Array.isArray(value.devices)) throw new HttpError(400, '缺少多端设备列表');
    logger.info('multi', '启动多端同步', { devices: value.devices.map((item) => item.deviceId), bundleId: value.bundleId });
    const status = await mutateSession(async () => {
      if (batch.isActive()) throw new HttpError(409, '批量回放正在运行中，请先停止批量回放后再启动多端同步');
      recordingActive = false;
      await releaseSessionResources();
      try {
        return await multi.start(value.devices!, typeof value.bundleId === 'string' ? value.bundleId : undefined);
      } catch (cause) {
        await multi.stop().catch(() => undefined);
        throw cause;
      }
    });
    return sendJson(response, 200, status);
  }
  if (method === 'GET' && path === '/api/multi/status') return sendJson(response, 200, multi.status());
  if (method === 'POST' && path === '/api/multi/stop') {
    await multi.stop();
    return sendJson(response, 200, { ok: true });
  }
  if (method === 'POST' && path === '/api/multi/device') {
    const value = await readBody<{ deviceId?: string; live?: boolean; sync?: boolean }>(request);
    if (!value.deviceId) throw new HttpError(400, '缺少设备 ID');
    return sendJson(response, 200, multi.setDevice(value.deviceId, { live: value.live, sync: value.sync }));
  }
  if (method === 'POST' && path === '/api/multi/action') {
    const value = await readBody<MultiAction>(request);
    return sendJson(response, 200, await multi.action(value));
  }
  if (method === 'GET' && path === '/api/multi/screenshot') {
    const deviceId = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('deviceId') ?? '';
    if (!deviceId) throw new HttpError(400, '缺少设备 ID');
    return sendJson(response, 200, { screenshot: await multi.screenshot(deviceId) });
  }
  if (method === 'POST' && path === '/api/batch/start') {
    const value = validateBatchStartRequest(await readBody(request));
    const status = await mutateSession(async () => {
      recordingActive = false;
      await multi.stop();
      await releaseSessionResources();
      return await batch.start(value);
    });
    return sendJson(response, 200, status);
  }
  if (method === 'GET' && path === '/api/batch/status') return sendJson(response, 200, batch.status());
  if (method === 'POST' && path === '/api/batch/stop') return sendJson(response, 200, await batch.stop());
  if (method === 'GET' && path === '/api/batch/screenshot') {
    const deviceId = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('deviceId') ?? '';
    if (!deviceId) throw new HttpError(400, '缺少设备 ID');
    return sendJson(response, 200, { screenshot: await batch.screenshot(deviceId) });
  }
  if (method === 'POST' && path === '/api/batch/live') {
    const value = await readBody<{ deviceId?: string; live?: boolean }>(request);
    if (!value.deviceId) throw new HttpError(400, '缺少设备 ID');
    return sendJson(response, 200, await batch.setDeviceLive(value.deviceId, value.live === true));
  }
  if (method === 'POST' && path === '/api/batch/retry-push') {
    const value = await readBody<{ executionId?: string }>(request);
    return sendJson(response, 200, await batch.retryPush(value.executionId));
  }
  if (method === 'POST' && path === '/api/batch/test-webhook') {
    const value = await readBody<{ webhook?: ReportWebhookConfig }>(request);
    if (!value.webhook) throw new HttpError(400, '缺少上报接口配置');
    return sendJson(response, 200, await batch.testWebhook(value.webhook));
  }
  if (method === 'GET' && path === '/api/batch/summary') {
    return sendJson(response, 200, batch.summaryReport());
  }
  if (method === 'POST' && path === '/api/batch/open-report-dir') {
    const value = await readBody<{ dir?: string }>(request);
    const targetDir = resolveReportDir(value.dir, batch.status().reportDir || defaultBatchReportDir());
    await mkdir(targetDir, { recursive: true });
    await openDirectoryInOs(targetDir);
    return sendJson(response, 200, { ok: true, path: targetDir });
  }
  if (method === 'POST' && path === '/api/batch/pick-report-dir') {
    const value = await readBody<{ defaultDir?: string }>(request);
    const picked = await pickDirectoryInOs(value.defaultDir?.trim());
    return sendJson(response, 200, picked ? { cancelled: false, path: picked } : { cancelled: true });
  }
  if (method === 'GET' && path === '/api/repo/config') {
    return sendJson(response, 200, await scriptRepo.getConfig());
  }
  if (method === 'POST' && path === '/api/repo/config') {
    const value = await readBody<Partial<import('../src/types.js').ScriptRepoConfig>>(request);
    return sendJson(response, 200, await scriptRepo.saveConfig(value));
  }
  if (method === 'GET' && path === '/api/repo/status') {
    return sendJson(response, 200, await scriptRepo.getStatus());
  }
  if (method === 'POST' && path === '/api/repo/init') {
    const value = await readBody<Partial<import('../src/types.js').ScriptRepoConfig> | undefined>(request).catch(() => undefined);
    return sendJson(response, 200, await scriptRepo.initOrClone(value));
  }
  if (method === 'POST' && path === '/api/repo/pull') {
    return sendJson(response, 200, await scriptRepo.pull());
  }
  if (method === 'POST' && path === '/api/repo/push') {
    const value = await readBody<{ message?: string }>(request);
    return sendJson(response, 200, await scriptRepo.push(String(value.message ?? '')));
  }
  if (method === 'GET' && path === '/api/repo/tree') {
    return sendJson(response, 200, await scriptRepo.getTree());
  }
  if (method === 'GET' && path === '/api/repo/file') {
    const reqUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
    const relPath = reqUrl.searchParams.get('path') ?? '';
    return sendJson(response, 200, await scriptRepo.readScript(relPath));
  }
  if (method === 'POST' && path === '/api/repo/file') {
    const value = await readBody<{ relativePath: string; script: ProjectScript; stripPrivateDevice?: boolean }>(request);
    return sendJson(response, 200, await scriptRepo.saveScript(value));
  }
  if (method === 'DELETE' && path === '/api/repo/file') {
    const reqUrl = new URL(request.url ?? '/', 'http://127.0.0.1');
    const relPath = reqUrl.searchParams.get('path') ?? '';
    return sendJson(response, 200, await scriptRepo.deleteScript(relPath));
  }
  if (method === 'POST' && path === '/api/repo/pick-dir') {
    const value = await readBody<{ defaultDir?: string }>(request);
    const picked = await pickDirectoryInOs(value.defaultDir?.trim());
    return sendJson(response, 200, picked ? { cancelled: false, path: picked } : { cancelled: true });
  }
  if (method === 'GET' && path === '/api/session/current-app') {
    const deviceId = new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('deviceId')?.trim() || undefined;
    return sendJson(response, 200, await detectSessionForegroundApp(deviceId));
  }
  if (method === 'GET' && path === '/api/session/screenshot') {
    if (usesAdbAndroid()) {
      const deviceId = activeConfig!.deviceId;
      const displayId = await syncActiveAndroidDisplay();
      const screenshot = displayId > 0
        ? await adbScreenshot(deviceId, displayId).catch(() => client.screenshot()).catch(() => adbScreenshot(deviceId))
        : await adbScreenshot(deviceId).catch(() => client.screenshot());
      return sendJson(response, 200, { screenshot });
    }
    return sendJson(response, 200, { screenshot: await client.screenshot() });
  }
  if (method === 'GET' && path === '/api/session/snapshot') {
    await syncActiveAndroidDisplay();
    return sendJson(response, 200, await client.snapshot());
  }
  if (method === 'GET' && path === '/api/session/elements') {
    const session = client.getSession();
    if (!session) throw new HttpError(409, '尚未连接设备会话');
    await syncActiveAndroidDisplay();
    const xml = await client.pageSource();
    return sendJson(response, 200, flattenElementTree(xml, session.platform, session.width, session.height));
  }
  if (method === 'POST' && path === '/api/session/elements/analyze') {
    const value = await readBody<{ path?: unknown }>(request);
    const nodePath = Array.isArray(value.path) && value.path.every((item) => Number.isInteger(item) && Number(item) >= 0)
      ? value.path.map(Number)
      : null;
    if (!nodePath) throw new HttpError(400, '元素路径无效');
    const session = client.getSession();
    if (!session) throw new HttpError(409, '尚未连接设备会话');
    await syncActiveAndroidDisplay();
    const xml = await client.pageSource();
    return sendJson(response, 200, analyzeElement(xml, nodePath, session.platform, session.width, session.height));
  }
  if (method === 'POST' && path === '/api/session/source/refresh') {
    await syncActiveAndroidDisplay();
    await client.refreshSource();
    return sendJson(response, 200, { ok: true });
  }
  if (method === 'POST' && path === '/api/session/tap') {
    const value = await readBody<{ x: number; y: number; record?: boolean; recordMode?: TargetMode }>(request);
    const recording = value.record === true;
    const coordinateOnly = recording && value.recordMode === 'coordinate';
    recordingActive = recording;
    const displayId = await syncActiveAndroidDisplay();
    let recorded;
    if (coordinateOnly) {
      recorded = client.inspectCoordinateOnly(value.x, value.y);
    } else {
      if (recording && activeConfig?.platform === 'ios') await client.ensureSourceAfterAction();
      // 自有 Android 用最新树；自有 iOS 非录制时读缓存；附加会话统一按需读取最新树。
      recorded = attachedSession
        ? await client.inspectFresh(value.x, value.y).catch(() => client.inspectCached(value.x, value.y))
        : activeConfig?.platform === 'ios'
          ? client.inspectCached(value.x, value.y)
          : await client.inspectFresh(value.x, value.y).catch(() => client.inspectCached(value.x, value.y));
      if (recording) {
        let target = await verifyRecordedTarget(recorded.target);
        // 自动跳转/异步加载可能改变页面但还没经历一次操作；校验失败时强制换一棵新树再试一次。
        if (!target.candidates?.some((candidate) => candidate.verified) && (activeConfig?.platform === 'ios' || attachedSession)) {
          await client.refreshSource();
          const retry = client.inspectCached(value.x, value.y);
          target = await verifyRecordedTarget(retry.target);
          recorded = { ...retry };
        }
        recorded = { ...recorded, target };
      }
    }
    if (usesAdbAndroid()) {
      await runAndroidInput(activeConfig!.deviceId, displayId, ['tap', String(value.x), String(value.y)]);
      client.markAction();
    } else {
      await client.tapPoint(value.x, value.y);
    }
    if (recording) {
      const target = recorded.target;
      logger.info('record', `记录点击「${target.label ?? '坐标目标'}」`, {
        displayId,
        strategy: target.locator?.strategy,
        value: target.locator?.value.slice(0, 240),
        verified: target.candidates?.some((candidate) => candidate.verified),
        warning: target.warning,
      });
    }
    scheduleSourceRefresh();
    return sendJson(response, 200, recorded);
  }
  if (method === 'POST' && path === '/api/session/inspect') {
    const value = await readBody<{ x: number; y: number }>(request);
    if (!client.getSession()) throw new HttpError(409, '尚未连接设备会话');
    await syncActiveAndroidDisplay();
    return sendJson(response, 200, await client.inspectFresh(value.x, value.y));
  }
  // 录制滑动锚点只读缓存树：iOS XCTest 的 page source 快照会加载分页控件并改变滚动位置。
  if (method === 'POST' && path === '/api/session/inspect-cached') {
    const value = await readBody<{ x: number; y: number }>(request);
    if (!client.getSession()) throw new HttpError(409, '尚未连接设备会话');
    await syncActiveAndroidDisplay();
    return sendJson(response, 200, client.inspectCached(value.x, value.y));
  }
  if (method === 'POST' && path === '/api/session/input') {
    const value = await readBody<{ target: Target; value: string; clearFirst: boolean }>(request);
    await syncActiveAndroidDisplay();
    await client.input(value.target, value.value, value.clearFirst);
    scheduleSourceRefresh();
    return sendJson(response, 200, { ok: true });
  }
  if (method === 'POST' && path === '/api/session/swipe') {
    const value = await readBody<{ direction: 'up' | 'down' | 'left' | 'right'; duration: number; start?: Point; end?: Point }>(request);
    const session = client.getSession();
    if (!session) throw new HttpError(409, '尚未连接设备会话');
    const start = value.start ? normalizePoint(value.start, session.width, session.height) : undefined;
    const end = value.end ? normalizePoint(value.end, session.width, session.height) : undefined;
    if ((start && !end) || (!start && end)) throw new HttpError(400, '滑动起止坐标必须同时提供');
    const displayId = await syncActiveAndroidDisplay();
    if (usesAdbAndroid()) {
      await androidSwipe(activeConfig!.deviceId, value.direction, value.duration, start, end, displayId);
      client.markAction();
    } else await client.swipe(value.direction, value.duration, start, end);
    // iOS 滑动后不抓 page source：XCTest 快照会加载分页/滚动控件并改变滚动位置，导致刚滑完的页面回弹。
    scheduleSourceRefresh({ skipIos: true });
    return sendJson(response, 200, { ok: true });
  }
  if (method === 'POST' && path === '/api/session/back') {
    const displayId = await syncActiveAndroidDisplay();
    if (usesAdbAndroid()) {
      await runAndroidInput(activeConfig!.deviceId, displayId, ['keyevent', '4']);
      client.markAction();
    } else await client.back();
    scheduleSourceRefresh();
    return sendJson(response, 200, { ok: true });
  }
  if (method === 'POST' && path === '/api/session/double-tap') {
    const value = await readBody<{ target: Target }>(request);
    requireGestureTarget(value.target);
    await syncActiveAndroidDisplay();
    await client.doubleTap(value.target);
    scheduleSourceRefresh();
    return sendJson(response, 200, { ok: true });
  }
  if (method === 'POST' && path === '/api/session/long-press') {
    const value = await readBody<{ target: Target; duration?: number }>(request);
    requireGestureTarget(value.target);
    await syncActiveAndroidDisplay();
    await client.longPress(value.target, clampInteger(value.duration ?? 800, 100, 10_000));
    scheduleSourceRefresh();
    return sendJson(response, 200, { ok: true });
  }
  if (method === 'POST' && path === '/api/session/pinch') {
    const value = await readBody<{ target?: Target; direction?: 'in' | 'out'; scale?: number; duration?: number }>(request);
    if (value.direction !== undefined && value.direction !== 'in' && value.direction !== 'out') throw new HttpError(400, 'pinch 方向必须是 in 或 out');
    if (value.target) requireGestureTarget(value.target);
    await syncActiveAndroidDisplay();
    await client.pinch(value.target, value.direction ?? 'out', clampNumber(value.scale ?? 2, 0.1, 5), clampInteger(value.duration ?? 600, 100, 5000));
    scheduleSourceRefresh();
    return sendJson(response, 200, { ok: true });
  }
  if (method === 'POST' && path === '/api/locator/verify') {
    const value = await readBody<{ target: Target }>(request);
    if (!client.getSession()) throw new HttpError(409, '尚未连接设备会话');
    await syncActiveAndroidDisplay();
    const candidates = value.target.candidates ?? [];
    if (candidates.length === 0) return sendJson(response, 200, value.target);
    const results = await Promise.all(candidates.map((candidate) => probeCandidate(candidate.locator)));
    return sendJson(response, 200, applyLiveMatches(value.target, results.filter((result) => !result.error || result.matches >= 0)));
  }
  if (method === 'POST' && path === '/api/session/keys') {
    const value = await readBody<{ text?: string; key?: KeyName }>(request);
    let typed = true;
    const displayId = await syncActiveAndroidDisplay();
    if (value.key) await pressKey(value.key, displayId);
    else if (value.text) {
      if (usesAdbAndroid()) {
        await androidTypeText(activeConfig!.deviceId, value.text, displayId);
        typed = client.hasEditableFocus();
        client.markAction();
      } else typed = await client.typeText(value.text);
    }
    scheduleSourceRefresh();
    return sendJson(response, 200, { ok: true, typed });
  }
  if (method === 'GET' && path === '/api/session/focus') {
    await syncActiveAndroidDisplay();
    const snapshot = await client.typingSnapshot();
    if (recordingActive && snapshot.target) snapshot.target = await verifyRecordedTarget(snapshot.target);
    return sendJson(response, 200, snapshot);
  }
  if (method === 'POST' && path === '/api/script/yaml') return send(response, 200, stringifyExportScript(validateScript(await readBody(request))), 'application/yaml; charset=utf-8');
  if (method === 'POST' && path === '/api/script/parse') return sendJson(response, 200, parseScript((await readBody<{ content: string }>(request)).content));
  if (method === 'POST' && path === '/api/script/javascript') return send(response, 200, generateJavaScript(validateScript(await readBody(request))), 'text/javascript; charset=utf-8');
  if (method === 'POST' && path === '/api/script/python') return send(response, 200, generatePython(validateScript(await readBody(request))), 'text/x-python; charset=utf-8');
  if (method === 'POST' && path === '/api/script/java') return send(response, 200, generateJava(validateScript(await readBody(request))), 'text/x-java; charset=utf-8');
  if (method === 'POST' && path === '/api/ai/test') {
    const body = await readBody<{ config?: unknown }>(request);
    return sendJson(response, 200, await testAiConnection(body.config));
  }
  if (method === 'POST' && path === '/api/ai/export') {
    const body = await readBody<{ script?: unknown; config?: unknown; title?: unknown }>(request);
    const script = validateScript(body.script);
    const title = typeof body.title === 'string' ? body.title : '';
    const result = await generateAiCase(script, body.config, title);
    logger.info('ai', 'AI 用例导出完成', { file: result.filename });
    return sendJson(response, 200, result);
  }
  if (method === 'POST' && path === '/api/script/replay') {
    const payload = await readBody<unknown>(request);
    const envelope = payload && typeof payload === 'object' && 'script' in payload
      ? payload as { script: unknown; startIndex?: unknown }
      : { script: payload };
    const script = validateScript(envelope.script);
    if (script.steps.length === 0) throw new HttpError(400, '脚本没有可回放的步骤');
    const requestedStart = typeof envelope.startIndex === 'number' && Number.isFinite(envelope.startIndex) ? Math.trunc(envelope.startIndex) : 0;
    if (requestedStart < 0 || requestedStart >= script.steps.length) throw new HttpError(400, '起始步骤超出范围');
    return sendJson(response, 200, await replay(script, requestedStart));
  }
  if (method === 'GET' && path === '/api/logs') {
    const requested = Number(new URL(request.url ?? '/', 'http://127.0.0.1').searchParams.get('limit') ?? 500);
    const limit = Number.isFinite(requested) ? Math.max(1, Math.min(2000, requested)) : 500;
    return sendJson(response, 200, {
      path: logger.path,
      lines: logger.lines(limit),
      size: logger.currentSize,
      maxBytes: logger.maxBytes,
      maxBackups: logger.maxBackups,
      maxLineLength: logger.maxLineLength,
    });
  }
  if (method === 'GET' && path === '/api/doctor') return sendJson(response, 200, await runDoctor());
  if (method === 'GET' && path === '/api/system') return sendJson(response, 200, await getSystemInfo());
  if (method === 'POST' && path === '/api/setup/install') {
    const value = await readBody<{ id?: unknown }>(request);
    const id = typeof value.id === 'string' ? value.id : '';
    if (!id) throw new HttpError(400, '缺少要安装的组件');
    const result = await runInstall(id);
    return sendJson(response, 200, result);
  }
  sendJson(response, 404, { error: '接口不存在' });
}

async function logStartupEnvironment(): Promise<void> {
  try {
    const system = await getSystemInfo();
    logger.info('startup', `环境检查开始：${system.osName} (${system.platform}) · 包管理器 ${system.packageManager} · iOS ${system.capabilities.ios ? '支持' : '不支持'}`);
    logger.info('startup', 'ADB 配置', {
      path: resolveAdbExecutable(),
      endpoint: adbServer.socket ?? (adbServer.port ? `tcp:127.0.0.1:${adbServer.port}` : 'adb 默认'),
      isolated: adbServer.isolated,
    });
    const initial = await runDoctor();
    for (const check of initial.checks) {
      const level = check.status === 'ok' ? 'info' : check.status === 'warn' ? 'warn' : 'error';
      logger[level]('startup', `${check.status.toUpperCase()} ${check.name}: ${check.detail}${check.required ? ' [必需]' : ''}${check.status !== 'ok' && check.installable ? ' [可安装]' : ''}${check.status !== 'ok' && check.fix ? `；建议：${check.fix}` : ''}`);
    }
    logMissingSummary(initial);
    const attempted = await autoInstallDrivers();
    if (attempted.length > 0) {
      logger.info('startup', `驱动自动安装结束：${attempted.join('、')}；重新检查环境`);
      const final = await runDoctor();
      for (const check of final.checks.filter((item) => attempted.includes(item.id))) {
        logger[check.status === 'ok' ? 'info' : 'warn']('startup', `安装后 ${check.name}: ${check.status.toUpperCase()} · ${check.detail}`);
      }
      logMissingSummary(final);
    }
  } catch (cause) {
    logger.warn('startup', '启动环境检查失败', cause);
  }
}

function logMissingSummary(report: Awaited<ReturnType<typeof runDoctor>>): void {
  const missing = report.checks.filter((check) => check.required && check.status !== 'ok');
  if (missing.length === 0) {
    logger.info('startup', '必需环境检查通过');
    return;
  }
  const autoSystem = report.system.packageManager === 'brew' || report.system.packageManager === 'winget';
  const items = missing.map((check) => `${check.name}${check.installable ? (autoSystem || check.id.startsWith('driver-') ? '（自动安装）' : '（需手动安装）') : '（需手动处理）'}`);
  logger.warn('startup', `缺少必需环境：${items.join('；')}`);
}

async function startAppium(): Promise<void> {
  await repairAppiumCache(projectRoot);
  if (await isAppiumHealthy()) return;
  if (appiumStartup) return appiumStartup;
  appiumStartup = new Promise((resolve, reject) => {
    const appiumEntry = join(projectRoot, 'node_modules', 'appium', 'index.js');
    logger.info('appium', '启动 Appium 服务', { port: 4723, entry: appiumEntry });
    // 自动确保完整 Xcode DEVELOPER_DIR（避免新电脑 xcode-select 指向 CommandLineTools 导致 WDA 编译失败）；
    // 同时不强制设置 APPIUM_XCUITEST_PREFER_DEVICECTL，保证 iOS 15/16 与 USB 真机都能通过 usbmuxd 正常发现。
    const developerDir = resolveXcodeDeveloperDir();
    const appiumEnv: NodeJS.ProcessEnv = { ...process.env, ...(developerDir ? { DEVELOPER_DIR: developerDir } : {}) };
    appiumProcess = spawn(process.execPath, [appiumEntry, '--port', '4723', '--base-path', '/'], { cwd: projectRoot, env: appiumEnv });
    let finished = false;
    const timer = setTimeout(() => settle(new Error('Appium 服务启动超时')), 30_000);
    const settle = (error?: Error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      if (error) { logger.error('appium', 'Appium 服务启动失败', error); appiumStartup = null; reject(error); } else resolve();
    };
    const relay = (chunk: Buffer) => {
      const raw = chunk.toString();
      const line = raw.trimEnd();
      if (line) logger.info('appium', line);
      if (/listener started|Appium REST http interface listener/i.test(raw)) settle();
    };
    appiumProcess.stdout.on('data', relay);
    appiumProcess.stderr.on('data', relay);
    appiumProcess.once('error', settle);
    appiumProcess.once('exit', (code) => {
      appiumProcess = null;
      appiumStartup = null;
      logger.warn('appium', `Appium 服务退出：${code ?? 'unknown'}`);
      if (!finished) settle(new Error(`Appium 服务退出：${code}`));
    });
  });
  return appiumStartup;
}

async function isAppiumHealthy(): Promise<boolean> {
  try { const response = await fetch('http://127.0.0.1:4723/status', { signal: AbortSignal.timeout(800) }); return response.ok; } catch { return false; }
}

function startDevicePolling(): void {
  if (devicePollTimer) return;
  devicePollTimer = setInterval(() => { void pollDevices(); }, 4000);
  devicePollTimer.unref();
}

async function pollDevices(): Promise<void> {
  if (devicePolling || eventClients.size === 0) return;
  devicePolling = true;
  try {
    const devices = await listDevices();
    const snapshot = JSON.stringify(devices.map((device) => [device.id, device.name, device.platform, device.status, device.simulator === true]));
    if (snapshot === deviceSnapshot) return;
    deviceSnapshot = snapshot;
    emit('devices', { devices, scannedAt: Date.now() });
    logger.info('devices', `设备列表变化：${devices.length} 台`, {
      devices: devices.map((device) => `${device.platform}:${device.name}:${device.status}`),
    });
  } catch (cause) {
    logger.warn('devices', '自动发现设备失败', cause);
  } finally {
    devicePolling = false;
  }
}

async function listDevices(): Promise<Device[]> {
  const devices: Device[] = [];
  try {
    const { stdout } = await run(resolveAdbExecutable(), ['devices', '-l'], { timeout: 8000 });
    devices.push(...parseAdbDevices(stdout));
  } catch (cause) {
    logger.warn('devices', 'ADB 设备发现失败', cause);
  }
  if (process.platform === 'darwin') {
    try {
      const { stdout } = await run('xcrun', ['xctrace', 'list', 'devices'], { timeout: 8000 });
      const parsed = parseXctraceDevices(stdout);
      const simulatorStates = await run('xcrun', ['simctl', 'list', 'devices', '--json'], { timeout: 8000 })
        .then((result) => parseSimctlStates(result.stdout))
        .catch(() => new Map<string, 'device' | 'offline'>());
      devices.push(...applySimulatorStates(parsed, simulatorStates));
    } catch { /* 未配置 Xcode 时不影响 Android。 */ }
  } else if (process.platform === 'win32') {
    try {
      devices.push(...await listWindowsIosDevices());
    } catch { /* 未安装 iTunes / go-ios 时不影响 Android。 */ }
  }
  return devices;
}

async function replay(script: ProjectScript, startIndex = 0): Promise<ReplayReport> {
  const session = client.getSession();
  if (!session) throw new HttpError(409, '尚未连接设备会话');
  logger.info('replay', '开始回放', { steps: script.steps.length, startIndex, platform: session.platform });
  const adapter: ReplayAdapter = {
    session: () => session,
    findElement: (locator) => client.findElementId(locator),
    findElements: (locator) => client.findElementIds(locator),
    elementReady: (elementId) => client.elementReady(elementId),
    elementRect: (elementId) => client.elementRect(elementId).catch(() => null),
    elementValue: (elementId) => client.elementValue(elementId),
    elementAttribute: (elementId, name) => client.elementAttribute(elementId, name),
    click: (elementId) => client.clickElement(elementId),
    tapAt: (x, y) => client.tapPoint(x, y),
    inputAt: (x, y, text, clearFirst) => client.inputAt(x, y, text, clearFirst),
    setValue: (elementId, text, clearFirst) => client.setElementValue(elementId, text, clearFirst),
    doubleTap: (target) => client.doubleTap(target),
    longPress: (target, duration) => client.longPress(target, duration),
    pinch: (target, direction, scale, duration) => client.pinch(target, direction, scale, duration),
    swipe: async (step) => {
      const displayId = await syncActiveAndroidDisplay();
      const start = step.startRatio
        ? { x: Math.round(step.startRatio.xRatio * session.width), y: Math.round(step.startRatio.yRatio * session.height) }
        : step.start;
      const end = step.endRatio
        ? { x: Math.round(step.endRatio.xRatio * session.width), y: Math.round(step.endRatio.yRatio * session.height) }
        : step.end;
      if (usesAdbAndroid()) await androidSwipe(activeConfig!.deviceId, step.direction, step.duration, start, end, displayId);
      else await client.swipe(step.direction, step.duration, start, end);
    },
    back: async () => {
      const displayId = await syncActiveAndroidDisplay();
      if (usesAdbAndroid()) await runAndroidInput(activeConfig!.deviceId, displayId, ['keyevent', '4']);
      else await client.back();
    },
    pageSource: async () => {
      await syncActiveAndroidDisplay();
      return client.pageSource();
    },
    currentApp: async () => usesAdbAndroid() ? currentAndroidApp(activeConfig?.deviceId) : client.currentApp(),
  };
  const report = await runReplay(adapter, script, emit, startIndex);
  const failed = report.results.find((result) => result.status === 'failed');
  logger[report.status === 'passed' ? 'info' : 'warn']('replay', `回放${report.status === 'passed' ? '完成' : '失败'}`, {
    duration: report.duration,
    startIndex,
    failedStep: failed ? failed.index + 1 : undefined,
    message: failed?.message,
  });
  return report;
}

/** Android 直接走 adb 截图，比 Appium 截图快，用于首屏兜底；支持多虚拟屏指定 displayId 并校验 PNG 魔数。 */
function adbScreenshot(deviceId: string, displayId = 0): Promise<string> {
  return new Promise((resolve, reject) => {
    const args = ['-s', deviceId, 'exec-out', 'screencap', '-p'];
    if (displayId > 0) args.push('-d', String(displayId));
    execFile(resolveAdbExecutable(), args, { encoding: 'buffer', maxBuffer: 25 * 1024 * 1024, timeout: 8_000 }, (error, stdout) => {
      if (error) {
        reject(error);
        return;
      }
      const buffer = Buffer.from(stdout);
      const isPng = buffer.byteLength > 128
        && buffer[0] === 0x89
        && buffer[1] === 0x50
        && buffer[2] === 0x4e
        && buffer[3] === 0x47;
      if (!isPng) {
        reject(new Error(`adb screencap 未返回有效 PNG（displayId=${displayId}，size=${buffer.byteLength}）`));
        return;
      }
      resolve(buffer.toString('base64'));
    });
  });
}

/** 连接和重连画面时唤醒设备，避免息屏/锁屏状态下拿到纯黑首帧。 */
async function wakeAndroid(deviceId: string): Promise<void> {
  await run(resolveAdbExecutable(), ['-s', deviceId, 'shell', 'input', 'keyevent', '224']).catch(() => undefined);
  await run(resolveAdbExecutable(), ['-s', deviceId, 'shell', 'wm', 'dismiss-keyguard']).catch(() => undefined);
}

/** 会话期间保持屏幕常亮，并在断开时恢复设备原来的设置。 */
async function prepareAndroidDevice(deviceId: string): Promise<void> {
  await wakeAndroid(deviceId);
  try {
    const { stdout } = await run(resolveAdbExecutable(), ['-s', deviceId, 'shell', 'settings', 'get', 'global', 'stay_on_while_plugged_in']);
    const value = stdout.trim();
    if (/^\d+$/.test(value)) androidStayOnBackup = { deviceId, value };
  } catch { /* 部分设备不允许读取该设置。 */ }
  await run(resolveAdbExecutable(), ['-s', deviceId, 'shell', 'svc', 'power', 'stayon', 'true']).catch(() => undefined);
}

async function restoreAndroidDevice(deviceId: string): Promise<void> {
  const backup = androidStayOnBackup;
  androidStayOnBackup = null;
  if (!backup || backup.deviceId !== deviceId) return;
  await run(resolveAdbExecutable(), ['-s', deviceId, 'shell', 'settings', 'put', 'global', 'stay_on_while_plugged_in', backup.value]).catch(() => undefined);
}

async function resolveActiveAndroidDisplayId(deviceId: string): Promise<number> {
  const activeStreamDisplay = video.getAndroidDisplayId(deviceId);
  if (activeStreamDisplay !== null) return activeStreamDisplay;
  return detectAndroidDisplayId(deviceId);
}

/** 同步 Appium UiAutomator2 的 currentDisplayId 与当前展示的视频画面一致，保证所见即所点即所录。 */
async function syncActiveAndroidDisplay(): Promise<number> {
  if (!activeConfig || activeConfig.platform !== 'android') return 0;
  const displayId = await resolveActiveAndroidDisplayId(activeConfig.deviceId);
  await client.setAndroidDisplayId(displayId).catch((cause) => {
    logger.warn('session', `同步 Android currentDisplayId=${displayId} 失败`, cause);
  });
  return displayId;
}

/** 执行 adb shell input；在非 0 号虚拟屏自动附加 `-d <displayId>`，老系统不支持 `-d` 时降级回原命令。 */
async function runAndroidInput(deviceId: string, displayId: number, inputArgs: string[]): Promise<void> {
  const primaryArgs = buildAdbInputArgs(deviceId, displayId, inputArgs);
  try {
    await run(resolveAdbExecutable(), primaryArgs);
  } catch (error) {
    if (displayId <= 0) throw error;
    logger.warn('session', `adb input -d ${displayId} 失败，尝试降级执行`, error);
    await run(resolveAdbExecutable(), buildAdbInputArgs(deviceId, 0, inputArgs));
  }
}

async function currentAndroidApp(deviceId?: string): Promise<string | null> {
  if (!deviceId) return null;
  try {
    const info = await detectAndroidDisplayInfo(deviceId);
    if (info.focusedPackage) return info.focusedPackage;
    const { stdout } = await run(resolveAdbExecutable(), ['-s', deviceId, 'shell', 'dumpsys', 'window']);
    const match = stdout.match(/mCurrentFocus=Window\{[^}]*?\s([A-Za-z0-9_.]+)\//)
      ?? stdout.match(/mFocusedApp=ActivityRecord\{[^}]*?\s([A-Za-z0-9_.]+)\//);
    return match?.[1] ?? null;
  } catch { return null; }
}

async function androidSwipe(deviceId: string, direction: 'up' | 'down' | 'left' | 'right', duration: number, start?: Point, end?: Point, displayId = 0): Promise<void> {
  const session = client.getSession();
  if (!session) throw new HttpError(409, '尚未连接设备会话');
  const points = (start && end ? [start.x, start.y, end.x, end.y] : {
    up: [session.width * .5, session.height * .78, session.width * .5, session.height * .25],
    down: [session.width * .5, session.height * .25, session.width * .5, session.height * .78],
    left: [session.width * .8, session.height * .5, session.width * .2, session.height * .5],
    right: [session.width * .2, session.height * .5, session.width * .8, session.height * .5],
  }[direction]).map(Math.round);
  const boundedDuration = Math.max(100, Math.min(5000, Math.round(duration)));
  await runAndroidInput(deviceId, displayId, ['swipe', ...points.map(String), String(boundedDuration)]);
}

function normalizePoint(point: Point, width: number, height: number): Point {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) throw new HttpError(400, '滑动坐标必须是有效数字');
  return {
    x: Math.max(0, Math.min(width, Math.round(point.x))),
    y: Math.max(0, Math.min(height, Math.round(point.y))),
  };
}

function requireGestureTarget(target: Target | undefined): void {
  if (!target || (!target.locator && !target.coordinate && !target.bounds)) throw new HttpError(400, '手势需要控件定位器或坐标目标');
}

/**
 * 记录期间才在 iOS 后台刷新控件树；Android 操作后同时检查前台虚拟屏是否切换（如 MuMu 12 多标签打开 App）。
 * skipIos 用于滑动：XCTest 的 page source 快照会加载分页/滚动控件并改变滚动位置，
 * 滑动刚结束时抓取会让页面回弹；下一次录制点击会由 ensureSourceAfterAction 按需刷新。
 */
function scheduleSourceRefresh(options: { skipIos?: boolean } = {}): void {
  if (options.skipIos && activeConfig?.platform === 'ios') return;
  if (activeConfig?.platform === 'ios' && !recordingActive) return;
  const delay = activeConfig?.platform === 'ios' ? 600 : 250;
  const deviceId = activeConfig?.platform === 'android' ? activeConfig.deviceId : null;
  setTimeout(() => {
    if (activeConfig?.platform !== 'ios' || recordingActive) void client.refreshSource();
    if (deviceId && activeConfig?.deviceId === deviceId) {
      void video.syncAndroidDisplay(deviceId);
    }
  }, delay).unref();
}

/** 录制时只校验少量候选：主定位优先，命中唯一且落在目标范围内就停止。 */
async function verifyRecordedTarget(target: Target): Promise<Target> {
  const candidates = target.candidates ?? [];
  if (candidates.length === 0) return target;
  const ordered = [...candidates].sort((a, b) => verificationRank(target, a) - verificationRank(target, b)).slice(0, 5);
  const results: LiveCandidateMatch[] = [];
  for (const candidate of ordered) {
    const result = await probeCandidate(candidate.locator);
    results.push(result);
    const stable = !isOccurrenceLocator(candidate.locator) || isScopedLocator(candidate.locator);
    if (stable && result.matches === 1 && (!result.bounds || rectWithin(target.bounds, result.bounds))) break;
  }
  return applyLiveMatches(target, results);
}

function verificationRank(target: Target, candidate: LocatorCandidate): number {
  const isPrimary = target.locator
    && candidate.locator.strategy === target.locator.strategy
    && candidate.locator.value === target.locator.value;
  if (isPrimary) return -1;
  if (isScopedLocator(candidate.locator)) return 0;
  if (candidate.verified) return 1;
  if (candidate.role === 'recommended') return 2;
  if (candidate.role === 'alternative') return 3;
  return 4;
}

async function probeCandidate(locator: Locator): Promise<LiveCandidateMatch> {
  try {
    const ids = await client.findElementIds(locator, 2000);
    if (ids.length !== 1) return { locator, matches: ids.length };
    const bounds = await client.elementBounds(ids[0], 2000).catch(() => null);
    if (!bounds) return { locator, matches: 1, error: '读取元素范围失败' };
    return { locator, matches: 1, bounds };
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    return { locator, matches: -1, error: detail.slice(0, 200) };
  }
}

function clampInteger(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, Math.round(value))) : min;
}

function clampNumber(value: number, min: number, max: number): number {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : min;
}

const ANDROID_KEY_CODES: Record<KeyName, string> = { backspace: '67', enter: '66', tab: '61', escape: '111', delete: '112', left: '21', up: '19', right: '22', down: '20' };
// XCUITest 会把 W3C 键码里的退格和回车转成真实按键，其余方向键在 iOS 上先不映射。
const IOS_KEY_CODES: Partial<Record<KeyName, string>> = { backspace: '\uE003', enter: '\uE007', delete: '\uE017' };

async function pressKey(key: KeyName, displayId = 0): Promise<void> {
  if (usesAdbAndroid()) {
    await runAndroidInput(activeConfig!.deviceId, displayId, ['keyevent', ANDROID_KEY_CODES[key]]);
    client.markAction();
    return;
  }
  const code = IOS_KEY_CODES[key];
  if (code) await client.typeText(code);
}

/** Android 用 adb 逐字输入：与 Appium setValue 不同，它会在光标处追加而不会覆盖已有内容。 */
async function androidTypeText(deviceId: string, text: string, displayId = 0): Promise<void> {
  const normalized = text.replace(/[\r\n]+/g, ' ');
  if (!normalized) return;
  await runAndroidInput(deviceId, displayId, ['text', `'${normalized.replaceAll("'", "'\\''")}'`]);
}

function openEventStream(response: ServerResponse): void {
  if (browserCleanupTimer) clearTimeout(browserCleanupTimer);
  browserCleanupTimer = null;
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
  response.write(': connected\n\n');
  eventClients.add(response);
  response.on('close', () => {
    eventClients.delete(response);
    if (eventClients.size > 0 || shuttingDown) return;
    browserCleanupTimer = setTimeout(() => {
      browserCleanupTimer = null;
      if (eventClients.size === 0) void mutateSession(async () => {
        await releaseSessionResources();
        await multi.stop();
        await batch.stop();
        await stopManagedAppium();
      });
    }, 5000);
    browserCleanupTimer.unref();
  });
}

function emit(event: string, data: unknown): void {
  for (const response of eventClients) response.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

async function readBody<T = unknown>(request: IncomingMessage): Promise<T> {
  return readJsonBody<T>(request, request.headers['content-length']);
}

async function serveStatic(pathname: string, response: ServerResponse): Promise<void> {
  const requested = pathname === '/' ? 'index.html' : pathname.slice(1);
  const safePath = normalize(requested).replace(/^(\.\.(\/|\\|$))+/, '');
  let filePath = join(projectRoot, 'dist', safePath);
  try { if (!(await stat(filePath)).isFile()) throw new Error('非文件'); } catch { filePath = join(projectRoot, 'dist', 'index.html'); }
  const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png' };
  send(response, 200, await readFile(filePath), types[extname(filePath)] ?? 'application/octet-stream');
}

function sendJson(response: ServerResponse, status: number, value: unknown): void { send(response, status, JSON.stringify(value), 'application/json; charset=utf-8'); }
function send(response: ServerResponse, status: number, value: string | Buffer, type: string): void {
  if (response.headersSent) return;
  response.writeHead(status, { 'content-type': type, 'x-content-type-options': 'nosniff' });
  response.end(value);
}

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const eventClient of eventClients) eventClient.end();
  eventClients.clear();
  if (browserCleanupTimer) clearTimeout(browserCleanupTimer);
  browserCleanupTimer = null;
  if (devicePollTimer) clearInterval(devicePollTimer);
  devicePollTimer = null;
  try { await mutateSession(releaseSessionResources); } catch { /* 退出时忽略已失效会话。 */ }
  try { await multi.stop(); } catch { /* 退出时忽略已失效会话。 */ }
  try { await batch.stop(); } catch { /* 退出时忽略已失效会话。 */ }
  try { await windowsWda.stopAll(); } catch { /* 退出时忽略已停止的 WDA 通道。 */ }
  if (appiumProcess) await terminateChild(appiumProcess);
  if (adbServer.isolated) await run(resolveAdbExecutable(), ['kill-server']).catch(() => undefined);
  await new Promise<void>((resolve) => server.close(() => resolve()));
}
async function releaseSessionResources(): Promise<void> {
  logger.info('session', '释放会话资源');
  try {
    await video.close();
    if (attachedSession) client.detachSession();
    else await client.closeSession();
  } finally {
    if (usesAdbAndroid()) await restoreAndroidDevice(activeConfig!.deviceId);
    if (process.platform === 'win32' && activeConfig?.platform === 'ios' && activeConfig.deviceId) {
      await windowsWda.stop(activeConfig.deviceId).catch(() => undefined);
    }
    attachedSession = false;
    attachedVideo = 'none';
    attachedMjpegPort = undefined;
    activeConfig = null;
    logger.info('session', '会话资源已释放');
  }
}
async function stopManagedAppium(): Promise<void> {
  if (!appiumProcess) return;
  await terminateChild(appiumProcess);
  appiumProcess = null;
  appiumStartup = null;
}
function mutateSession<T>(operation: () => Promise<T>): Promise<T> {
  const result = sessionMutation.then(operation, operation);
  sessionMutation = result.then(() => undefined, () => undefined);
  return result;
}
async function terminateChild(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve) => {
    const forceTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 3000);
    forceTimer.unref();
    child.once('exit', () => { clearTimeout(forceTimer); resolve(); });
    if (!child.kill('SIGTERM')) { clearTimeout(forceTimer); resolve(); }
  });
}
const IGNORED_SYSTEM_APPS = [
  /^com\.apple\.springboard$/i,
  /^com\.android\.systemui$/i,
  /launcher/i,
  /^com\.miui\.home$/i,
  /^com\.huawei\.android\.launcher$/i,
  /^com\.oppo\.launcher$/i,
  /^com\.vivo\.launcher$/i,
];

function isSystemLauncherApp(appId: string | null | undefined): boolean {
  if (!appId) return true;
  return IGNORED_SYSTEM_APPS.some((pattern) => pattern.test(appId.trim()));
}

async function detectAndroidForegroundByAdb(deviceId: string): Promise<{ appId: string | null; activity: string | null }> {
  try {
    const { stdout } = await run(resolveAdbExecutable(), ['-s', deviceId, 'shell', 'dumpsys', 'window'], { timeout: 5000 });
    const match = stdout.match(/mCurrentFocus=Window\{[^}]*?\s([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/)
      ?? stdout.match(/mFocusedApp=ActivityRecord\{[^}]*?\s([A-Za-z0-9_.]+)\/([A-Za-z0-9_.$]+)/);
    if (match) {
      const pkg = match[1];
      const act = match[2];
      if (!isSystemLauncherApp(pkg)) return { appId: pkg, activity: act };
      return { appId: null, activity: null };
    }
  } catch { /* 降级走通用检测。 */ }
  const pkg = await currentAndroidApp(deviceId);
  return !isSystemLauncherApp(pkg) ? { appId: pkg, activity: null } : { appId: null, activity: null };
}

async function detectSessionForegroundApp(fallbackAndroidDeviceId?: string): Promise<{ appId: string | null; activity: string | null }> {
  const session = client.getSession();
  if (!session) {
    // 即使当前未建立 Appium 会话，只要传入在线 Android deviceId 也可通过 adb 探测前台应用包名。
    if (fallbackAndroidDeviceId) return detectAndroidForegroundByAdb(fallbackAndroidDeviceId);
    return { appId: null, activity: null };
  }
  if (session.platform === 'android' && usesAdbAndroid() && activeConfig?.deviceId) {
    return detectAndroidForegroundByAdb(activeConfig.deviceId);
  }
  const appId = await client.currentApp().catch(() => null);
  return !isSystemLauncherApp(appId) ? { appId, activity: null } : { appId: null, activity: null };
}

async function pickDirectoryInOs(defaultDir?: string): Promise<string | null> {
  if (process.platform === 'darwin') {
    const startDir = defaultDir ? resolveReportDir(defaultDir) : '';
    const script = startDir && existsSync(startDir)
      ? `POSIX path of (choose folder with prompt "选择批量回放报告保存目录" default location POSIX file "${startDir.replaceAll('"', '\\"')}")`
      : 'POSIX path of (choose folder with prompt "选择批量回放报告保存目录")';
    try {
      const { stdout } = await run('osascript', ['-e', script], { timeout: 120_000 });
      const chosen = String(stdout ?? '').trim().replace(/\/+$/, '');
      return chosen || null;
    } catch {
      return null;
    }
  }
  if (process.platform === 'win32') {
    const ps = 'Add-Type -AssemblyName System.Windows.Forms; $d = New-Object System.Windows.Forms.FolderBrowserDialog; $d.Description = "选择批量回放报告保存目录"; if ($d.ShowDialog() -eq "OK") { Write-Output $d.SelectedPath }';
    try {
      const { stdout } = await run('powershell', ['-NoProfile', '-Command', ps], { timeout: 120_000 });
      const chosen = String(stdout ?? '').trim();
      return chosen || null;
    } catch {
      return null;
    }
  }
  try {
    const { stdout } = await run('zenity', ['--file-selection', '--directory', '--title=选择批量回放报告保存目录'], { timeout: 120_000 });
    const chosen = String(stdout ?? '').trim();
    return chosen || null;
  } catch {
    return null;
  }
}

async function openDirectoryInOs(dirPath: string): Promise<void> {
  if (process.platform === 'darwin') {
    await run('open', [dirPath], { timeout: 5000 });
    return;
  }
  if (process.platform === 'win32') {
    await run('explorer.exe', [dirPath], { timeout: 5000 }).catch(() => undefined);
    return;
  }
  await run('xdg-open', [dirPath], { timeout: 5000 });
}

process.once('SIGINT', () => void shutdown().finally(() => process.exit(0)));
process.once('SIGTERM', () => void shutdown().finally(() => process.exit(0)));
