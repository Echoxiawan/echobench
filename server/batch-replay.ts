import { execFile } from 'node:child_process';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ServerResponse } from 'node:http';
import { AppiumClient } from '../electron/appium-client.js';
import { runReplay, type ReplayAdapter } from '../electron/replay.js';
import { validateScript } from '../electron/script.js';
import { resolveAdbExecutable } from './adb.js';
import { buildAdbInputArgs, detectAndroidDisplayId } from './android-display.js';
import { detectIosPlatformVersion } from './devices.js';
import { createIosSessionWithAutoWda, type SigningSelection } from './ios-signing.js';
import { windowsWda } from './windows-ios.js';
import { logger } from './logger.js';
import type { VideoStreamManager } from './video-stream.js';
import type {
  BatchCaseExecutionRecord,
  BatchCaseItem,
  BatchCaseReport,
  BatchDeviceStatus,
  BatchDispatchMode,
  BatchInitialPageConfig,
  BatchProgressUpdate,
  BatchStartRequest,
  BatchStatus,
  BatchStepReport,
  BatchSummaryReport,
  MultiDeviceSelection,
  Platform,
  ProjectScript,
  ReplayReport,
  ReportWebhookConfig,
  SessionConfig,
  SessionState,
  Step,
  Target,
  WebhookTestResult,
} from '../src/types.js';

const execFileAsync = promisify(execFile);
const MAX_BATCH_DEVICES = 12;
const naturalFileNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

/** 按文件名进行自然排序（如 1 < 2 < 9 < 10 < 11、a < b < c），同音同值时再按区分大小写兜底稳定排序。 */
export function compareCaseFileName(a: string, b: string): number {
  const diff = naturalFileNameCollator.compare(a, b);
  if (diff !== 0) return diff;
  return a.localeCompare(b, undefined, { numeric: true });
}

export interface BatchDeviceDriver {
  createSession(config: SessionConfig): Promise<SessionState>;
  closeSession(): Promise<void>;
  getSession(): SessionState | null;
  screenshot(): Promise<string>;
  terminateApp(appId: string): Promise<boolean>;
  activateApp(appId: string): Promise<void>;
  startAndroidActivity(appPackage: string, appActivity: string): Promise<void>;
  openDeepLink(url: string, appId?: string): Promise<void>;
  toReplayAdapter(options?: {
    androidDisplayId?: () => Promise<number>;
    androidRunInput?: (displayId: number, args: string[]) => Promise<void>;
    androidCurrentApp?: () => Promise<string | null>;
  }): ReplayAdapter;
}

export interface BatchDeps {
  ensureAppium: () => Promise<void>;
  detectSigning: (deviceId: string, bundleId?: string) => Promise<SigningSelection | null>;
  detectIosPlatformVersion?: (deviceId: string) => Promise<string | undefined>;
  video: Pick<VideoStreamManager, 'streamAndroid' | 'stopAndroid' | 'streamIos' | 'getAndroidDisplayId'>;
  emit?: (event: string, data: unknown) => void;
  defaultReportDir?: string;
  fetchImpl?: typeof fetch;
  createDriver?: (device: MultiDeviceSelection) => BatchDeviceDriver;
  adbExec?: (deviceId: string, args: string[], timeout?: number) => Promise<{ stdout: string; stderr: string }>;
  adbScreencap?: (deviceId: string, displayId?: number) => Promise<string>;
  allocatePorts?: (platform: Platform, usedPorts: Set<number>, index: number) => Promise<{ systemPort?: number; wdaLocalPort?: number; mjpegServerPort: number }>;
}

interface ActiveBatchDevice {
  selection: MultiDeviceSelection;
  status: BatchDeviceStatus;
  driver?: BatchDeviceDriver;
  mjpegPort?: number;
  stayOnBackup?: string;
}

interface InternalBatchRun {
  runId: string;
  platform: Platform;
  dispatchMode: BatchDispatchMode;
  liveStream: boolean;
  startedAt: number;
  finishedAt?: number;
  stopping: boolean;
  abortController: AbortController;
  reportRoot: string;
  runDir: string;
  casesDir: string;
  summaryPath: string;
  initialPage: BatchInitialPageConfig;
  webhook: ReportWebhookConfig;
  devices: Map<string, ActiveBatchDevice>;
  records: BatchCaseExecutionRecord[];
  totalTasks: number;
  caseSequence: number;
  summaryWriteChain: Promise<void>;
  pendingDeliveries: Set<Promise<void>>;
  lastEmitAt: number;
}

export function defaultBatchReportDir(): string {
  const dataDir = process.env.ECHOBENCH_DATA_DIR?.trim();
  return join(dataDir || process.cwd(), 'reports');
}

/** 支持自定义报告目录中的 ~ 路径展开并转为绝对路径。 */
export function resolveReportDir(customDir?: string, fallbackDir = defaultBatchReportDir()): string {
  const raw = customDir?.trim();
  if (!raw) return resolve(fallbackDir);
  if (raw === '~') return homedir();
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return resolve(join(homedir(), raw.slice(2)));
  }
  return resolve(raw);
}

class RealBatchDriver implements BatchDeviceDriver {
  private readonly client = new AppiumClient();

  createSession(config: SessionConfig): Promise<SessionState> {
    return this.client.createSession(config);
  }

  closeSession(): Promise<void> {
    return this.client.closeSession();
  }

  getSession(): SessionState | null {
    return this.client.getSession();
  }

  screenshot(): Promise<string> {
    return this.client.screenshot();
  }

  terminateApp(appId: string): Promise<boolean> {
    return this.client.terminateApp(appId);
  }

  activateApp(appId: string): Promise<void> {
    return this.client.activateApp(appId);
  }

  startAndroidActivity(appPackage: string, appActivity: string): Promise<void> {
    return this.client.startAndroidActivity(appPackage, appActivity);
  }

  openDeepLink(url: string, appId?: string): Promise<void> {
    return this.client.openDeepLink(url, appId);
  }

  toReplayAdapter(options: {
    androidDisplayId?: () => Promise<number>;
    androidRunInput?: (displayId: number, args: string[]) => Promise<void>;
    androidCurrentApp?: () => Promise<string | null>;
  } = {}): ReplayAdapter {
    const client = this.client;
    return {
      session: () => {
        const s = client.getSession();
        if (!s) throw new Error('设备会话未就绪');
        return s;
      },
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
        const session = client.getSession();
        if (!session) throw new Error('设备会话未就绪');
        if (session.platform === 'android' && options.androidDisplayId && options.androidRunInput) {
          const displayId = await options.androidDisplayId();
          const points = resolveSwipePoints(step, session.width, session.height);
          const duration = Math.max(100, Math.min(5000, Math.round(step.duration)));
          await options.androidRunInput(displayId, ['swipe', ...points.map(String), String(duration)]);
          client.markAction();
          return;
        }
        await client.swipe(step.direction, step.duration, step.start, step.end, step.startRatio, step.endRatio);
      },
      back: async () => {
        const session = client.getSession();
        if (!session) throw new Error('设备会话未就绪');
        if (session.platform === 'android' && options.androidDisplayId && options.androidRunInput) {
          const displayId = await options.androidDisplayId();
          await options.androidRunInput(displayId, ['keyevent', '4']);
          client.markAction();
          return;
        }
        await client.back();
      },
      pageSource: () => client.pageSource(),
      currentApp: () => (options.androidCurrentApp ? options.androidCurrentApp() : client.currentApp()),
    };
  }
}

export class BatchReplayManager {
  private current: InternalBatchRun | null = null;
  private runningPromise: Promise<void> | null = null;
  private activeFlag = false;

  constructor(private readonly deps: BatchDeps) {}

  isActive(): boolean {
    return this.activeFlag;
  }

  status(): BatchStatus {
    return this.statusSnapshot(true);
  }

  private progressStatus(): BatchProgressUpdate {
    const { records: _records, ...progress } = this.statusSnapshot(false);
    return progress;
  }

  private statusSnapshot(includeRecords: boolean): BatchStatus {
    const run = this.current;
    if (!run) {
      return {
        active: false,
        stopping: false,
        liveStream: false,
        reportDir: this.deps.defaultReportDir ?? defaultBatchReportDir(),
        totalTasks: 0,
        completedTasks: 0,
        passedTasks: 0,
        failedTasks: 0,
        devices: [],
        records: [],
      };
    }
    const devices = [...run.devices.values()].map((device) => ({ ...device.status }));
    const passedTasks = devices.reduce((total, device) => total + device.passedCount, 0);
    const failedTasks = devices.reduce((total, device) => total + device.failedCount, 0);
    return {
      active: this.activeFlag,
      stopping: run.stopping,
      runId: run.runId,
      platform: run.platform,
      dispatchMode: run.dispatchMode,
      liveStream: run.liveStream,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      reportDir: run.reportRoot,
      summaryPath: run.summaryPath,
      totalTasks: run.totalTasks,
      completedTasks: run.records.length,
      passedTasks,
      failedTasks,
      devices,
      records: includeRecords ? run.records.map((record) => ({
        report: record.report,
        delivery: { ...record.delivery },
      })) : [],
    };
  }

  summaryReport(): BatchSummaryReport | null {
    const run = this.current;
    if (!run) return null;
    return this.buildSummary(run);
  }

  async start(request: BatchStartRequest): Promise<BatchStatus> {
    if (this.activeFlag) throw new Error('已有批量回放正在运行，请先停止后再启动新批次');
    if (request.platform !== 'android' && request.platform !== 'ios') {
      throw new Error('请选择有效的批量回放目标平台');
    }
    if (request.platform === 'ios' && process.platform !== 'darwin' && process.platform !== 'win32' && !this.deps.createDriver) {
      throw new Error('当前操作系统不支持 iOS 自动化，仅 macOS / Windows 支持');
    }
    const dispatchMode: BatchDispatchMode = request.dispatchMode === 'shard' ? 'shard' : 'matrix';

    const uniqueDevices = new Map<string, MultiDeviceSelection>();
    for (const item of request.devices ?? []) {
      if (!item?.deviceId) continue;
      if (item.platform !== request.platform) {
        throw new Error(`设备「${item.name || item.deviceId}」平台与目标平台 ${request.platform} 不一致`);
      }
      uniqueDevices.set(item.deviceId, item);
    }
    const selectedDevices = [...uniqueDevices.values()];
    if (selectedDevices.length === 0) throw new Error('请至少选择一台目标平台的在线设备');
    if (selectedDevices.length > MAX_BATCH_DEVICES) {
      throw new Error(`单次批量回放最多支持 ${MAX_BATCH_DEVICES} 台设备`);
    }

    const enabledCases = (request.cases ?? []).filter((item) => item && item.enabled);
    if (enabledCases.length === 0) throw new Error('请至少导入并启用 1 份 YAML 用例');

    const validatedCases: BatchCaseItem[] = enabledCases.map((item) => {
      const parsed = validateScript(item.script);
      if (parsed.platform !== request.platform) {
        throw new Error(`用例「${item.fileName}」平台为 ${parsed.platform}，与选定平台 ${request.platform} 不一致`);
      }
      if (parsed.steps.length === 0) {
        throw new Error(`用例「${item.fileName}」没有任何步骤`);
      }
      return { ...item, script: parsed };
    }).sort((a, b) => compareCaseFileName(a.fileName, b.fileName));

    const initialPage = normalizeInitialPage(request.initialPage, request.platform);
    const webhook = normalizeWebhook(request.webhook);

    const startedAt = Date.now();
    const runId = buildRunId(startedAt);
    const reportRoot = resolveReportDir(request.reportDir, this.deps.defaultReportDir ?? defaultBatchReportDir());
    const runDir = join(reportRoot, runId);
    const casesDir = join(runDir, 'cases');
    const summaryPath = join(runDir, 'summary.json');
    await mkdir(casesDir, { recursive: true });

    const totalTasks = dispatchMode === 'matrix'
      ? validatedCases.length * selectedDevices.length
      : validatedCases.length;

    const devices = new Map<string, ActiveBatchDevice>();
    for (const selection of selectedDevices) {
      devices.set(selection.deviceId, {
        selection,
        status: {
          deviceId: selection.deviceId,
          name: selection.name,
          platform: selection.platform,
          phase: 'idle',
          width: 0,
          height: 0,
          live: Boolean(request.liveStream),
          completedCount: 0,
          totalAssigned: dispatchMode === 'matrix' ? validatedCases.length : undefined,
          passedCount: 0,
          failedCount: 0,
        },
      });
    }

    const run: InternalBatchRun = {
      runId,
      platform: request.platform,
      dispatchMode,
      liveStream: Boolean(request.liveStream),
      startedAt,
      stopping: false,
      abortController: new AbortController(),
      reportRoot,
      runDir,
      casesDir,
      summaryPath,
      initialPage,
      webhook,
      devices,
      records: [],
      totalTasks,
      caseSequence: 0,
      summaryWriteChain: Promise.resolve(),
      pendingDeliveries: new Set(),
      lastEmitAt: 0,
    };

    this.current = run;
    this.activeFlag = true;
    await this.writeSummaryFile(run);
    this.emitUpdate(run, true);

    this.runningPromise = this.executeRun(run, validatedCases).finally(() => {
      this.activeFlag = false;
      this.emitUpdate(run, true);
    });

    return this.status();
  }

  async stop(): Promise<BatchStatus> {
    const run = this.current;
    if (!run || !this.activeFlag) return this.status();
    run.stopping = true;
    run.abortController.abort();
    this.emitUpdate(run, true);
    if (this.runningPromise) {
      await this.runningPromise.catch(() => undefined);
    }
    return this.status();
  }

  async waitForIdle(): Promise<void> {
    if (this.runningPromise) await this.runningPromise.catch(() => undefined);
  }

  async setDeviceLive(deviceId: string, live: boolean): Promise<BatchStatus> {
    const run = this.current;
    if (!run) throw new Error('当前没有批量回放会话');
    const device = run.devices.get(deviceId);
    if (!device) throw new Error('设备不在当前批量回放队列中');
    device.status.live = live;
    if (!live && device.selection.platform === 'android') {
      await this.deps.video.stopAndroid(deviceId).catch(() => undefined);
    }
    this.emitUpdate(run, true);
    return this.status();
  }

  async streamVideo(deviceId: string, response: ServerResponse, clientId?: string): Promise<void> {
    const run = this.current;
    if (!run || !this.activeFlag) throw new Error('当前没有运行中的批量回放');
    const device = run.devices.get(deviceId);
    if (!device) throw new Error('设备不在当前批量回放队列中');
    if (device.selection.platform === 'android') {
      await this.deps.video.streamAndroid(deviceId, response, { bitRate: 2_000_000, maxSize: 960, maxFps: 15, clientId });
      return;
    }
    if (!device.mjpegPort) throw new Error('该 iOS 设备没有可用的 MJPEG 端口');
    this.deps.video.streamIos(response, device.mjpegPort);
  }

  async screenshot(deviceId: string): Promise<string> {
    const run = this.current;
    if (!run) throw new Error('当前没有批量回放记录');
    const device = run.devices.get(deviceId);
    if (!device) throw new Error('设备不在当前批量回放队列中');
    if (device.selection.platform === 'android') {
      const displayId = this.deps.video.getAndroidDisplayId(deviceId) ?? await detectAndroidDisplayId(deviceId).catch(() => 0);
      if (this.deps.adbScreencap) return this.deps.adbScreencap(deviceId, displayId);
      return displayId > 0
        ? adbScreenshot(deviceId, displayId).catch(() => adbScreenshot(deviceId))
        : adbScreenshot(deviceId);
    }
    if (!device.driver) throw new Error('该设备尚未建立会话');
    return device.driver.screenshot();
  }

  async retryPush(executionId?: string): Promise<BatchStatus> {
    const run = this.current;
    if (!run) throw new Error('当前没有可重推的批量报告');
    if (!run.webhook.enabled || !run.webhook.url) throw new Error('未启用或未配置上报接口地址');
    const targets = executionId
      ? run.records.filter((item) => item.report.executionId === executionId)
      : run.records.filter((item) => item.delivery.pushStatus === 'failed');
    if (targets.length === 0) return this.status();
    await Promise.allSettled(targets.map((record) => this.pushCaseReport(run, record)));
    this.emitUpdate(run, true);
    return this.status();
  }

  async testWebhook(webhook: ReportWebhookConfig): Promise<WebhookTestResult> {
    const normalized = normalizeWebhook({ ...webhook, enabled: true });
    const fetchFn = this.deps.fetchImpl ?? fetch;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    for (const h of normalized.headers) {
      if (h.key.trim()) headers[h.key.trim()] = h.value;
    }
    const payload = {
      reportVersion: 1,
      eventType: 'ping',
      source: 'echobench',
      sentAt: formatIsoWithOffset(new Date()),
      meta: normalized.extraMeta,
    };
    const started = Date.now();
    try {
      const response = await fetchFn(normalized.url, {
        method: normalized.method,
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(normalized.timeoutMs),
      });
      const latencyMs = Date.now() - started;
      if (response.ok) {
        return { ok: true, status: response.status, latencyMs, message: `HTTP ${response.status}` };
      }
      const text = await response.text().catch(() => '');
      return {
        ok: false,
        status: response.status,
        latencyMs,
        message: `HTTP ${response.status}${text ? ` · ${text.slice(0, 120)}` : ''}`,
      };
    } catch (cause) {
      return {
        ok: false,
        latencyMs: Date.now() - started,
        message: errorMessage(cause),
      };
    }
  }

  private async executeRun(run: InternalBatchRun, cases: BatchCaseItem[]): Promise<void> {
    logger.info('batch', '启动批量回放', {
      runId: run.runId,
      platform: run.platform,
      dispatchMode: run.dispatchMode,
      devices: [...run.devices.keys()],
      cases: cases.map((c) => c.fileName),
      liveStream: run.liveStream,
    });

    try {
      if (!this.deps.createDriver && !(run.platform === 'ios' && process.platform === 'win32')) {
        await this.deps.ensureAppium();
      }
      const usedPorts = new Set<number>();
      let shardCursor = 0;

      const deviceList = [...run.devices.values()];
      await Promise.all(deviceList.map((device, index) => this.runDeviceWorker(
        run,
        device,
        index,
        usedPorts,
        () => {
          if (shardCursor >= cases.length) return null;
          const next = cases[shardCursor];
          shardCursor += 1;
          return next;
        },
        cases,
      )));
    } catch (cause) {
      logger.error('batch', '批量回放启动异常', cause);
      for (const device of run.devices.values()) {
        if (device.status.phase === 'idle' || device.status.phase === 'connecting') {
          device.status.phase = run.stopping ? 'stopped' : 'failed';
          device.status.error = errorMessage(cause);
        }
      }
    } finally {
      await Promise.allSettled([...run.devices.values()].map((device) => this.teardownDevice(run, device)));
      await Promise.allSettled([...run.pendingDeliveries]);
      run.finishedAt = Date.now();
      await this.writeSummaryFile(run).catch((cause) => {
        logger.warn('batch', '写入最终汇总报告失败', cause);
      });
      logger.info('batch', '批量回放结束', {
        runId: run.runId,
        total: run.totalTasks,
        completed: run.records.length,
        passed: run.records.filter((r) => r.report.status === 'passed').length,
        failed: run.records.filter((r) => r.report.status === 'failed').length,
      });
    }
  }

  private async runDeviceWorker(
    run: InternalBatchRun,
    device: ActiveBatchDevice,
    deviceIndex: number,
    usedPorts: Set<number>,
    takeShardCase: () => BatchCaseItem | null,
    allCases: BatchCaseItem[],
  ): Promise<void> {
    let matrixCursor = 0;
    const nextCase = (): BatchCaseItem | null => {
      if (run.stopping || run.abortController.signal.aborted) return null;
      if (run.dispatchMode === 'matrix') {
        if (matrixCursor >= allCases.length) return null;
        const item = allCases[matrixCursor];
        matrixCursor += 1;
        return item;
      }
      return takeShardCase();
    };

    try {
      await this.connectDevice(run, device, deviceIndex, usedPorts, allCases[0]?.script);
    } catch (cause) {
      const msg = errorMessage(cause);
      device.status.phase = run.stopping ? 'stopped' : 'failed';
      device.status.error = msg;
      logger.warn('batch', `批量设备连接失败：${device.selection.name}`, { deviceId: device.selection.deviceId, message: msg });
      if (run.dispatchMode === 'matrix') {
        // 多机同测模式下，该设备未跑完的用例标记为失败并逐条保存与推送，保证矩阵覆盖结果完整可追溯。
        let remaining: BatchCaseItem | null;
        while ((remaining = nextCase()) !== null) {
          this.recordAbortedOrConnectFailedCase(run, device, remaining, `设备连接失败：${msg}`);
        }
      }
      this.emitUpdate(run, true);
      return;
    }

    let previousFailed = false;
    let item: BatchCaseItem | null;
    while ((item = nextCase()) !== null) {
      if (run.stopping || run.abortController.signal.aborted) break;
      const caseResult = await this.executeSingleCase(run, device, item, previousFailed);
      previousFailed = caseResult.status === 'failed';
    }

    device.status.currentCaseTitle = undefined;
    device.status.currentFileName = undefined;
    device.status.currentStepIndex = undefined;
    device.status.currentStepTotal = undefined;
    device.status.currentStepDescription = undefined;
    device.status.phase = run.stopping ? 'stopped' : 'completed';
    this.emitUpdate(run, true);
  }

  private async connectDevice(
    run: InternalBatchRun,
    device: ActiveBatchDevice,
    deviceIndex: number,
    usedPorts: Set<number>,
    sampleScript?: ProjectScript,
  ): Promise<void> {
    device.status.phase = 'connecting';
    this.emitUpdate(run, true);

    const deviceId = device.selection.deviceId;
    const ports = this.deps.allocatePorts
      ? await this.deps.allocatePorts(run.platform, usedPorts, deviceIndex)
      : await allocateDevicePorts(run.platform, usedPorts, deviceIndex);

    const driver = this.deps.createDriver
      ? this.deps.createDriver(device.selection)
      : new RealBatchDriver();

    if (run.platform === 'android') {
      if (!this.deps.createDriver) {
        await prepareAndroid(this.adbExecFn(), device);
      }
      const config: SessionConfig = {
        platform: 'android',
        deviceId,
        packageName: run.initialPage.packageName || sampleScript?.capabilities.appPackage,
        activity: run.initialPage.activity || sampleScript?.capabilities.appActivity,
        app: sampleScript?.capabilities.app,
        systemPort: ports.systemPort,
        mjpegServerPort: ports.mjpegServerPort,
        skipSourceCache: !run.liveStream,
      };
      const session = await driver.createSession(config);
      device.driver = driver;
      device.status.width = session.width;
      device.status.height = session.height;
      return;
    }

    const bundleId = run.initialPage.bundleId || sampleScript?.capabilities.bundleId;
    const platformVersion = this.deps.detectIosPlatformVersion
      ? await this.deps.detectIosPlatformVersion(deviceId)
      : await detectIosPlatformVersion(deviceId);
    const derivedDataPath = join(homedir(), '.echobench', 'batch-wda', safeName(deviceId));
    if (!this.deps.createDriver) {
      await mkdir(derivedDataPath, { recursive: true });
    }
    const config: SessionConfig = {
      platform: 'ios',
      deviceId,
      platformVersion,
      bundleId,
      app: sampleScript?.capabilities.app,
      wdaLocalPort: ports.wdaLocalPort,
      mjpegServerPort: ports.mjpegServerPort,
      derivedDataPath,
      multiDevice: true,
      skipSourceCache: !run.liveStream,
    };
    const session = this.deps.createDriver
      ? await driver.createSession(config)
      : await createIosSessionWithAutoWda(config, (resolved) => driver.createSession(resolved), {
        detectSigning: this.deps.detectSigning,
        log: (level, msg, detail) => logger[level]('batch', msg, detail),
      });
    device.driver = driver;
    device.mjpegPort = ports.mjpegServerPort;
    device.status.width = session.width;
    device.status.height = session.height;
  }

  private async executeSingleCase(
    run: InternalBatchRun,
    device: ActiveBatchDevice,
    item: BatchCaseItem,
    previousFailed: boolean,
  ): Promise<BatchCaseReport> {
    const startedMs = Date.now();
    const caseTitle = item.script.name || item.fileName;
    device.status.phase = 'resetting';
    device.status.currentCaseTitle = caseTitle;
    device.status.currentFileName = item.fileName;
    device.status.currentStepIndex = 0;
    device.status.currentStepTotal = item.script.steps.length;
    device.status.currentStepDescription = '准备初始页面…';
    this.emitUpdate(run, true);

    const adapter = this.adapterFor(device);
    const initialResult = await this.resetInitialPage(run, device, item.script, adapter, previousFailed);

    let replayReport: ReplayReport | null = null;
    let error: string | null = null;

    if (initialResult.status === 'failed') {
      error = initialResult.message ?? '初始页面复位失败';
    } else if (run.stopping || run.abortController.signal.aborted) {
      error = '批量回放已中止';
    } else {
      device.status.phase = 'running';
      device.status.currentStepDescription = '开始执行步骤…';
      this.emitUpdate(run, true);
      try {
        replayReport = await runReplay(
          adapter,
          item.script,
          (event, data) => {
            if (event === 'replay-progress' && data && typeof data === 'object') {
              const p = data as { index?: number; total?: number; description?: string; status?: string };
              if (typeof p.index === 'number') device.status.currentStepIndex = p.index + 1;
              if (typeof p.total === 'number') device.status.currentStepTotal = p.total;
              if (typeof p.description === 'string') device.status.currentStepDescription = p.description;
              this.emitUpdate(run, false);
            }
          },
          0,
          { signal: run.abortController.signal },
        );
        if (replayReport.status === 'failed') {
          const failedStep = replayReport.results.find((r) => r.status === 'failed');
          error = failedStep
            ? `第 ${failedStep.index + 1} 步失败：${failedStep.message ?? '未知错误'}`
            : '用例执行失败';
        }
      } catch (cause) {
        error = errorMessage(cause);
      }
    }

    const finishedMs = Date.now();
    const status: 'passed' | 'failed' = initialResult.status !== 'failed' && replayReport?.status === 'passed' ? 'passed' : 'failed';
    const steps: BatchStepReport[] = item.script.steps.map((step, index) => {
      const r = replayReport?.results[index];
      const { targetMode, target } = describeStepTarget(step);
      return {
        index: index + 1,
        action: step.action,
        description: step.description,
        targetMode,
        target,
        status: r?.status ?? 'skipped',
        durationMs: r?.duration ?? 0,
        attempts: r?.attempts ?? 0,
        retried: r?.retried ?? 0,
        waitedMs: r?.waited ?? 0,
        message: r?.message ?? null,
      };
    });

    const resolvedMeta = resolveCaseMeta(run, item.script);
    const report: BatchCaseReport = {
      reportVersion: 1,
      eventType: 'case.finished',
      runId: run.runId,
      executionId: buildExecutionId(++run.caseSequence),
      dispatchMode: run.dispatchMode,
      platform: run.platform,
      caseId: item.id,
      title: caseTitle,
      fileName: item.fileName,
      device: {
        deviceId: device.selection.deviceId,
        name: device.selection.name,
        platform: device.selection.platform,
        simulator: device.status.simulator,
        resolution: device.status.width > 0 ? `${device.status.width}x${device.status.height}` : 'unknown',
      },
      status,
      startedAt: formatIsoWithOffset(new Date(startedMs)),
      finishedAt: formatIsoWithOffset(new Date(finishedMs)),
      durationMs: finishedMs - startedMs,
      initialPage: initialResult,
      error,
      steps,
      ...(resolvedMeta ? { meta: resolvedMeta } : {}),
    };

    device.status.completedCount += 1;
    if (status === 'passed') device.status.passedCount += 1;
    else device.status.failedCount += 1;

    this.dispatchFinishedRecord(run, report);
    return report;
  }

  private recordAbortedOrConnectFailedCase(run: InternalBatchRun, device: ActiveBatchDevice, item: BatchCaseItem, reason: string): void {
    const now = Date.now();
    const report: BatchCaseReport = {
      reportVersion: 1,
      eventType: 'case.finished',
      runId: run.runId,
      executionId: buildExecutionId(++run.caseSequence),
      dispatchMode: run.dispatchMode,
      platform: run.platform,
      caseId: item.id,
      title: item.script.name || item.fileName,
      fileName: item.fileName,
      device: {
        deviceId: device.selection.deviceId,
        name: device.selection.name,
        platform: device.selection.platform,
        resolution: 'unknown',
      },
      status: 'failed',
      startedAt: formatIsoWithOffset(new Date(now)),
      finishedAt: formatIsoWithOffset(new Date(now)),
      durationMs: 0,
      initialPage: {
        strategy: run.initialPage.strategy,
        status: 'skipped',
        durationMs: 0,
        message: reason,
      },
      error: reason,
      steps: item.script.steps.map((step, index) => ({
        index: index + 1,
        action: step.action,
        description: step.description,
        ...describeStepTarget(step),
        status: 'skipped',
        durationMs: 0,
        attempts: 0,
        retried: 0,
        waitedMs: 0,
        message: null,
      })),
      ...(resolveCaseMeta(run, item.script) ? { meta: resolveCaseMeta(run, item.script) } : {}),
    };
    device.status.completedCount += 1;
    device.status.failedCount += 1;
    this.dispatchFinishedRecord(run, report);
  }

  /**
   * 单条用例结束后：1) 立即记录并通知前端 2) 独立启动本地保存 3) 独立启动 API 推送；
   * 落盘与推送完全解耦且绝不阻塞同一设备的下一条用例继续执行。
   */
  private dispatchFinishedRecord(run: InternalBatchRun, report: BatchCaseReport): void {
    const record: BatchCaseExecutionRecord = {
      report,
      delivery: {
        saveStatus: 'pending',
        pushStatus: run.webhook.enabled ? 'pending' : 'skipped',
      },
    };
    run.records.push(record);
    this.emitCaseFinished(record);
    this.emitUpdate(run, true);

    const saveTask = this.persistCaseReport(run, record).finally(() => {
      run.pendingDeliveries.delete(saveTask);
      this.emitCaseFinished(record);
      this.emitUpdate(run, false);
    });
    run.pendingDeliveries.add(saveTask);

    if (run.webhook.enabled) {
      const pushTask = this.pushCaseReport(run, record).finally(() => {
        run.pendingDeliveries.delete(pushTask);
        this.emitCaseFinished(record);
        this.emitUpdate(run, false);
      });
      run.pendingDeliveries.add(pushTask);
    }
  }

  private async persistCaseReport(run: InternalBatchRun, record: BatchCaseExecutionRecord): Promise<void> {
    try {
      const seq = String(run.records.indexOf(record) + 1).padStart(3, '0');
      const fileName = `${seq}-${safeName(record.report.title || 'case')}-${safeName(record.report.device.deviceId)}.json`;
      const casePath = join(run.casesDir, fileName);
      await writeAtomicJson(casePath, record.report);
      record.delivery.saveStatus = 'success';
      record.delivery.savePath = casePath;
      record.delivery.saveError = undefined;
    } catch (cause) {
      record.delivery.saveStatus = 'failed';
      record.delivery.saveError = errorMessage(cause);
      logger.warn('batch', `保存单条报告失败：${record.report.title}`, cause);
    }
    // 汇总文件独立串行更新，即便某条单文件或接口失败也不丢汇总进度。
    await this.writeSummaryFile(run).catch((cause) => {
      logger.warn('batch', '增量更新 summary.json 失败', cause);
    });
  }

  private async pushCaseReport(run: InternalBatchRun, record: BatchCaseExecutionRecord): Promise<void> {
    if (!run.webhook.enabled || !run.webhook.url) {
      record.delivery.pushStatus = 'skipped';
      return;
    }
    const fetchFn = this.deps.fetchImpl ?? fetch;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    for (const h of run.webhook.headers) {
      if (h.key.trim()) headers[h.key.trim()] = h.value;
    }
    const maxAttempts = Math.max(1, run.webhook.retries + 1);
    record.delivery.pushStatus = 'running';
    record.delivery.pushError = undefined;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      record.delivery.pushAttempts = attempt;
      try {
        const response = await fetchFn(run.webhook.url, {
          method: run.webhook.method,
          headers,
          body: JSON.stringify(record.report),
          signal: AbortSignal.timeout(run.webhook.timeoutMs),
        });
        record.delivery.pushHttpStatus = response.status;
        if (response.ok) {
          record.delivery.pushStatus = 'success';
          record.delivery.pushedAt = formatIsoWithOffset(new Date());
          record.delivery.pushError = undefined;
          return;
        }
        const detail = await response.text().catch(() => '');
        record.delivery.pushError = `HTTP ${response.status}${detail ? ` · ${detail.slice(0, 120)}` : ''}`;
      } catch (cause) {
        record.delivery.pushError = errorMessage(cause);
      }
      if (attempt < maxAttempts) {
        const backoff = Math.min(4000, 1000 * Math.pow(2, attempt - 1));
        await delay(backoff);
      }
    }
    record.delivery.pushStatus = 'failed';
    logger.warn('batch', `推送报告失败：${record.report.title}`, {
      executionId: record.report.executionId,
      error: record.delivery.pushError,
    });
  }

  private writeSummaryFile(run: InternalBatchRun): Promise<void> {
    const task = run.summaryWriteChain.then(() => writeAtomicJson(run.summaryPath, this.buildSummary(run)));
    run.summaryWriteChain = task.catch(() => undefined);
    return task;
  }

  private buildSummary(run: InternalBatchRun): BatchSummaryReport {
    const passed = run.records.filter((r) => r.report.status === 'passed').length;
    const failed = run.records.filter((r) => r.report.status === 'failed').length;
    const completed = run.records.length;
    const endMs = run.finishedAt ?? Date.now();
    return {
      reportVersion: 1,
      runId: run.runId,
      mode: 'batch',
      dispatchMode: run.dispatchMode,
      platform: run.platform,
      startedAt: formatIsoWithOffset(new Date(run.startedAt)),
      finishedAt: run.finishedAt ? formatIsoWithOffset(new Date(run.finishedAt)) : null,
      durationMs: Math.max(0, endMs - run.startedAt),
      initialPage: {
        strategy: run.initialPage.strategy,
        packageName: run.initialPage.packageName || undefined,
        activity: run.initialPage.activity || undefined,
        bundleId: run.initialPage.bundleId || undefined,
        deepLinkUrl: run.initialPage.deepLinkUrl || undefined,
        clearData: run.initialPage.clearData || undefined,
      },
      summary: {
        totalTasks: run.totalTasks,
        completed,
        passed,
        failed,
        passRate: completed > 0 ? Number(((passed / completed) * 100).toFixed(2)) : 0,
      },
      cases: run.records.map((r) => r.report),
    };
  }

  private async resetInitialPage(
    run: InternalBatchRun,
    device: ActiveBatchDevice,
    script: ProjectScript,
    adapter: ReplayAdapter,
    previousFailed: boolean,
  ): Promise<BatchCaseReport['initialPage']> {
    const cfg = run.initialPage;
    const started = Date.now();
    const driver = device.driver;
    if (!driver) {
      return { strategy: cfg.strategy, status: 'failed', durationMs: 0, message: '设备驱动未就绪' };
    }

    const packageName = cfg.packageName?.trim() || script.capabilities.appPackage?.trim();
    // activity 不回退用例 YAML：录制时自动回填的多为 App 内部页面（未声明 exported，外部无法拉起，
    // 会报 Permission Denial: not exported）。留空应直接走系统主入口（activateApp），
    // 只有用户显式填写时才启动指定 Activity。
    const activity = cfg.activity?.trim() || undefined;
    const bundleId = cfg.bundleId?.trim() || script.capabilities.bundleId?.trim();
    const appId = run.platform === 'android' ? packageName : bundleId;
    const mustRestart = previousFailed && cfg.forceRestartOnPreviousFailure;

    try {
      if (cfg.strategy === 'none' && !mustRestart) {
        if (appId) await driver.activateApp(appId);
        if (cfg.waitMs > 0) await delay(cfg.waitMs, run.abortController.signal);
        return {
          strategy: cfg.strategy,
          status: appId ? 'passed' : 'skipped',
          durationMs: Date.now() - started,
          message: null,
        };
      }

      if (cfg.strategy === 'restart_app' || mustRestart) {
        if (!appId) throw new Error('未配置目标应用标识（appPackage 或 bundleId），无法重启应用到初始页');
        await this.restartApp(device, driver, run.platform, appId, activity, Boolean(cfg.clearData));
      }

      if (cfg.strategy === 'deep_link') {
        const url = cfg.deepLinkUrl?.trim();
        if (!url) throw new Error('未配置 DeepLink 地址');
        await driver.openDeepLink(url, appId).catch(async (cause) => {
          // iOS 模拟器可用 xcrun simctl openurl 兜底，真机保留原报错。
          if (run.platform === 'ios' && !this.deps.createDriver) {
            await execFileAsync('xcrun', ['simctl', 'openurl', device.selection.deviceId, url], { timeout: 10_000 });
            return;
          }
          throw cause;
        });
      }

      if (cfg.strategy === 'setup_script') {
        if (!cfg.setupScript) throw new Error('未配置前置 Setup 脚本');
        const setupReport = await runReplay(
          adapter,
          cfg.setupScript,
          () => undefined,
          0,
          { signal: run.abortController.signal },
        );
        if (setupReport.status === 'failed') {
          const failed = setupReport.results.find((item) => item.status === 'failed');
          throw new Error(failed ? `前置脚本第 ${failed.index + 1} 步失败：${failed.message ?? '未知错误'}` : '前置脚本执行失败');
        }
      }

      if (cfg.waitMs > 0) {
        await delay(cfg.waitMs, run.abortController.signal);
      }
      if (cfg.readyLocator) {
        await waitLocatorReady(adapter, cfg.readyLocator, cfg.readyTimeoutMs ?? 10_000, run.abortController.signal);
      }

      return {
        strategy: cfg.strategy,
        status: 'passed',
        durationMs: Date.now() - started,
        message: mustRestart && cfg.strategy !== 'restart_app' ? '上一条失败已强制重启复位' : null,
      };
    } catch (cause) {
      return {
        strategy: cfg.strategy,
        status: 'failed',
        durationMs: Date.now() - started,
        message: errorMessage(cause),
      };
    }
  }

  private async restartApp(
    device: ActiveBatchDevice,
    driver: BatchDeviceDriver,
    platform: Platform,
    appId: string,
    activity: string | undefined,
    clearData: boolean,
  ): Promise<void> {
    if (platform === 'android' && clearData && !this.deps.createDriver) {
      await this.adbExecFn()(device.selection.deviceId, ['shell', 'pm', 'clear', appId], 15_000);
    } else {
      await driver.terminateApp(appId);
      await delay(500);
    }
    if (platform === 'android' && activity) {
      await driver.startAndroidActivity(appId, activity).catch(async () => {
        if (!this.deps.createDriver) {
          const component = activity.includes('/')
            ? activity
            : `${appId}/${activity.startsWith('.') ? `${appId}${activity}` : activity.includes('.') ? activity : `.${activity}`}`;
          await this.adbExecFn()(device.selection.deviceId, ['shell', 'am', 'start', '-W', '-n', component], 15_000).catch(async (cause) => {
            // Activity 未导出（Permission Denial: not exported）等情况无法从外部直达，
            // 降级为启动 App 主入口，避免整个批次因初始页面配置失败。
            logger.warn('batch', '指定 Activity 启动失败（可能未导出），降级为启动应用主入口', {
              deviceId: device.selection.deviceId,
              appId,
              activity: component,
              reason: cause instanceof Error ? cause.message.split('\n')[0] : String(cause),
            });
            await driver.activateApp(appId);
          });
          return;
        }
        await driver.activateApp(appId);
      });
      return;
    }
    await driver.activateApp(appId);
  }

  private adapterFor(device: ActiveBatchDevice): ReplayAdapter {
    const driver = device.driver;
    if (!driver) throw new Error('设备尚未建立会话');
    const deviceId = device.selection.deviceId;
    if (device.selection.platform !== 'android' || this.deps.createDriver) {
      return driver.toReplayAdapter();
    }
    const adbExecFn = this.adbExecFn();
    const resolveDisplay = async () => this.deps.video.getAndroidDisplayId(deviceId) ?? await detectAndroidDisplayId(deviceId).catch(() => 0);
    return driver.toReplayAdapter({
      androidDisplayId: resolveDisplay,
      androidRunInput: async (displayId, inputArgs) => {
        const primary = buildAdbInputArgs(deviceId, displayId, inputArgs);
        try {
          await execFileAsync(resolveAdbExecutable(), primary, { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
        } catch (error) {
          if (displayId <= 0) throw error;
          await execFileAsync(resolveAdbExecutable(), buildAdbInputArgs(deviceId, 0, inputArgs), { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 });
        }
      },
      androidCurrentApp: () => currentAndroidApp(adbExecFn, deviceId),
    });
  }

  private async teardownDevice(run: InternalBatchRun, device: ActiveBatchDevice): Promise<void> {
    if (device.selection.platform === 'android') {
      await this.deps.video.stopAndroid(device.selection.deviceId).catch(() => undefined);
    }
    if (device.driver) {
      await device.driver.closeSession().catch(() => undefined);
      device.driver = undefined;
    }
    if (device.selection.platform === 'android' && device.stayOnBackup && !this.deps.createDriver) {
      await this.adbExecFn()(device.selection.deviceId, ['shell', 'settings', 'put', 'global', 'stay_on_while_plugged_in', device.stayOnBackup], 5000).catch(() => undefined);
      device.stayOnBackup = undefined;
    }
    if (device.selection.platform === 'ios' && process.platform === 'win32' && !this.deps.createDriver) {
      await windowsWda.stop(device.selection.deviceId).catch(() => undefined);
    }
    void run;
  }

  private adbExecFn() {
    return this.deps.adbExec ?? defaultAdbExec;
  }

  private emitUpdate(run: InternalBatchRun, force: boolean): void {
    const now = Date.now();
    if (!force && now - run.lastEmitAt < 120) return;
    run.lastEmitAt = now;
    this.deps.emit?.('batch-update', this.progressStatus());
  }

  private emitCaseFinished(record: BatchCaseExecutionRecord): void {
    this.deps.emit?.('batch-case-finished', {
      report: record.report,
      delivery: { ...record.delivery },
    });
  }
}

async function waitLocatorReady(adapter: ReplayAdapter, locator: { strategy: any; value: string }, timeoutMs: number, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal.aborted) throw new Error('回放已中止');
    const ids = await adapter.findElements(locator).catch(() => [] as string[]);
    if (ids.length > 0) {
      const ready = await adapter.elementReady(ids[0]).catch(() => ({ displayed: false, enabled: false }));
      if (ready.displayed) return;
    }
    await delay(Math.min(300, Math.max(50, deadline - Date.now())), signal);
  }
  throw new Error(`初始页就绪控件等待超时（${timeoutMs}ms）：${locator.strategy}=${locator.value}`);
}

function resolveSwipePoints(step: Extract<Step, { action: 'swipe' }>, width: number, height: number): [number, number, number, number] {
  if (step.startRatio && step.endRatio) {
    return [
      Math.round(step.startRatio.xRatio * width),
      Math.round(step.startRatio.yRatio * height),
      Math.round(step.endRatio.xRatio * width),
      Math.round(step.endRatio.yRatio * height),
    ];
  }
  if (step.start && step.end) {
    return [step.start.x, step.start.y, step.end.x, step.end.y];
  }
  const defaults = {
    up: [width * 0.5, height * 0.78, width * 0.5, height * 0.25],
    down: [width * 0.5, height * 0.25, width * 0.5, height * 0.78],
    left: [width * 0.8, height * 0.5, width * 0.2, height * 0.5],
    right: [width * 0.2, height * 0.5, width * 0.8, height * 0.5],
  }[step.direction];
  return defaults.map(Math.round) as [number, number, number, number];
}

function resolveCaseMeta(run: InternalBatchRun, script: ProjectScript): Record<string, string> | undefined {
  const raw = run.webhook.extraMeta;
  if (!raw || Object.keys(raw).length === 0) return undefined;
  const appId = run.platform === 'android'
    ? (run.initialPage.packageName?.trim() || script.capabilities.appPackage?.trim() || '')
    : (run.initialPage.bundleId?.trim() || script.capabilities.bundleId?.trim() || '');
  const autoDefaults: Record<string, string> = {
    packageId: appId,
    platform: run.platform,
    batchId: run.runId,
    batchName: run.runId,
  };
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const trimmedKey = key.trim();
    if (!trimmedKey) continue;
    const trimmedVal = typeof value === 'string' ? value.trim() : '';
    resolved[trimmedKey] = trimmedVal || autoDefaults[trimmedKey] || '';
  }
  return Object.keys(resolved).length > 0 ? resolved : undefined;
}

function describeStepTarget(step: Step): { targetMode?: BatchStepReport['targetMode']; target?: string } {
  if (!('target' in step) || !step.target) {
    return { targetMode: step.action === 'swipe' || step.action === 'back' ? 'gesture' : undefined };
  }
  const t: Target = step.target;
  if (t.mode === 'coordinate' || !t.locator) {
    return {
      targetMode: 'coordinate',
      target: t.coordinate ? `ratio(${t.coordinate.xRatio.toFixed(4)}, ${t.coordinate.yRatio.toFixed(4)})` : t.label,
    };
  }
  return {
    targetMode: 'locator',
    target: `${t.locator.strategy}=${t.locator.value}`,
  };
}

function normalizeInitialPage(raw: BatchInitialPageConfig | undefined, platform: Platform): BatchInitialPageConfig {
  const strategy = raw?.strategy ?? 'restart_app';
  const waitMs = typeof raw?.waitMs === 'number' && Number.isFinite(raw.waitMs)
    ? Math.max(0, Math.min(60_000, Math.round(raw.waitMs)))
    : 1500;
  const readyTimeoutMs = typeof raw?.readyTimeoutMs === 'number' && Number.isFinite(raw.readyTimeoutMs)
    ? Math.max(500, Math.min(120_000, Math.round(raw.readyTimeoutMs)))
    : 10_000;
  let setupScript = raw?.setupScript;
  if (strategy === 'setup_script') {
    if (!setupScript) throw new Error('选择了前置 Setup 脚本策略，但尚未导入 Setup YAML');
    setupScript = validateScript(setupScript);
    if (setupScript.platform !== platform) {
      throw new Error(`Setup 脚本平台（${setupScript.platform}）与选定平台（${platform}）不一致`);
    }
  }
  if (strategy === 'deep_link' && !raw?.deepLinkUrl?.trim()) {
    throw new Error('选择了 DeepLink 直达策略，但尚未填写 DeepLink URL');
  }
  return {
    strategy,
    packageName: raw?.packageName?.trim() || undefined,
    activity: raw?.activity?.trim() || undefined,
    bundleId: raw?.bundleId?.trim() || undefined,
    deepLinkUrl: raw?.deepLinkUrl?.trim() || undefined,
    setupScript,
    setupScriptName: raw?.setupScriptName?.trim() || undefined,
    clearData: Boolean(raw?.clearData),
    waitMs,
    readyLocator: raw?.readyLocator?.value?.trim() ? raw.readyLocator : undefined,
    readyTimeoutMs,
    forceRestartOnPreviousFailure: raw?.forceRestartOnPreviousFailure !== false,
  };
}

function normalizeWebhook(raw: ReportWebhookConfig | undefined): ReportWebhookConfig {
  const enabled = Boolean(raw?.enabled);
  const url = String(raw?.url ?? '').trim();
  if (enabled) {
    if (!url) throw new Error('已开启报告 API 上报，但未填写接口 URL');
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new Error('报告上报接口 URL 格式不合法'); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error('报告上报接口只支持 http:// 或 https:// 协议');
    }
  }
  return {
    enabled,
    url,
    method: raw?.method === 'PUT' ? 'PUT' : 'POST',
    headers: Array.isArray(raw?.headers)
      ? raw.headers.filter((h) => h && typeof h.key === 'string').map((h) => ({ key: h.key.trim(), value: String(h.value ?? '') }))
      : [],
    extraMeta: raw?.extraMeta && typeof raw.extraMeta === 'object'
      ? Object.fromEntries(Object.entries(raw.extraMeta).filter(([k, v]) => k.trim() && typeof v === 'string'))
      : undefined,
    timeoutMs: typeof raw?.timeoutMs === 'number' && Number.isFinite(raw.timeoutMs)
      ? Math.max(1000, Math.min(120_000, Math.round(raw.timeoutMs)))
      : 10_000,
    retries: typeof raw?.retries === 'number' && Number.isFinite(raw.retries)
      ? Math.max(0, Math.min(5, Math.round(raw.retries)))
      : 2,
  };
}

async function defaultAdbExec(deviceId: string, args: string[], timeout = 15_000): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(resolveAdbExecutable(), ['-s', deviceId, ...args], { timeout, maxBuffer: 8 * 1024 * 1024 });
  return { stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
}

async function prepareAndroid(adbExec: (deviceId: string, args: string[], timeout?: number) => Promise<{ stdout: string; stderr: string }>, device: ActiveBatchDevice): Promise<void> {
  const deviceId = device.selection.deviceId;
  const state = await adbExec(deviceId, ['get-state'], 5000).then((r) => r.stdout.trim()).catch(() => '');
  if (state !== 'device') throw new Error('ADB 设备不在线');
  await adbExec(deviceId, ['shell', 'input', 'keyevent', '224'], 5000).catch(() => undefined);
  await adbExec(deviceId, ['shell', 'wm', 'dismiss-keyguard'], 5000).catch(() => undefined);
  try {
    const value = (await adbExec(deviceId, ['shell', 'settings', 'get', 'global', 'stay_on_while_plugged_in'], 5000)).stdout.trim();
    if (/^\d+$/.test(value)) device.stayOnBackup = value;
  } catch { /* 部分设备不允许读取。 */ }
  await adbExec(deviceId, ['shell', 'svc', 'power', 'stayon', 'true'], 5000).catch(() => undefined);
}

async function currentAndroidApp(adbExec: (deviceId: string, args: string[], timeout?: number) => Promise<{ stdout: string; stderr: string }>, deviceId: string): Promise<string | null> {
  try {
    const { stdout } = await adbExec(deviceId, ['shell', 'dumpsys', 'window'], 5000);
    const match = stdout.match(/mCurrentFocus=Window\{[^}]*?\s([A-Za-z0-9_.]+)\//)
      ?? stdout.match(/mFocusedApp=ActivityRecord\{[^}]*?\s([A-Za-z0-9_.]+)\//);
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

function adbScreenshot(deviceId: string, displayId = 0): Promise<string> {
  return new Promise((resolveFn, rejectFn) => {
    const args = ['-s', deviceId, 'exec-out', 'screencap', '-p'];
    if (displayId > 0) args.push('-d', String(displayId));
    execFile(resolveAdbExecutable(), args, { encoding: 'buffer', maxBuffer: 25 * 1024 * 1024, timeout: 8_000 }, (error, stdout) => {
      if (error) { rejectFn(error); return; }
      const buffer = Buffer.from(stdout);
      const isPng = buffer.byteLength > 128 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47;
      if (!isPng) { rejectFn(new Error(`adb screencap 未返回有效 PNG（displayId=${displayId}）`)); return; }
      resolveFn(buffer.toString('base64'));
    });
  });
}

async function allocateDevicePorts(platform: Platform, usedPorts: Set<number>, index: number): Promise<{ systemPort?: number; wdaLocalPort?: number; mjpegServerPort: number }> {
  if (platform === 'android') {
    const systemPort = await freePort(8200 + index * 10, usedPorts);
    const mjpegServerPort = await freePort(7810 + index * 10, usedPorts);
    return { systemPort, mjpegServerPort };
  }
  const wdaLocalPort = await freePort(18100 + index * 10, usedPorts);
  const mjpegServerPort = await freePort(19100 + index * 10, usedPorts);
  return { wdaLocalPort, mjpegServerPort };
}

async function freePort(preferred: number, used: Set<number>): Promise<number> {
  for (let port = preferred; port < preferred + 500; port++) {
    if (used.has(port)) continue;
    if (!(await portAvailable(port))) continue;
    used.add(port);
    return port;
  }
  throw new Error('没有可用的本机端口');
}

function portAvailable(port: number): Promise<boolean> {
  return new Promise((resolveFn) => {
    const server = createServer();
    server.once('error', () => resolveFn(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolveFn(true)));
  });
}

async function writeAtomicJson(targetPath: string, value: unknown): Promise<void> {
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  await rename(tempPath, targetPath);
}

function buildRunId(timestampMs: number): string {
  const d = new Date(timestampMs);
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
  const suffix = Math.random().toString(36).slice(2, 6);
  return `batch-${stamp}-${suffix}`;
}

function buildExecutionId(seq: number): string {
  return `exec-${String(seq).padStart(3, '0')}-${Math.random().toString(36).slice(2, 8)}`;
}

function formatIsoWithOffset(date: Date): string {
  const offsetMin = -date.getTimezoneOffset();
  const sign = offsetMin >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMin);
  const pad = (n: number, len = 2) => String(n).padStart(len, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

function safeName(value: string): string {
  const clean = value.replace(/[^A-Za-z0-9\u4e00-\u9fa5_.-]/g, '_').replace(/_+/g, '_').slice(0, 48);
  return clean || 'item';
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (!signal) return new Promise((resolveFn) => setTimeout(resolveFn, ms));
  if (signal.aborted) return Promise.reject(new Error('回放已中止'));
  return new Promise((resolveFn, rejectFn) => {
    const onAbort = () => {
      clearTimeout(timer);
      rejectFn(new Error('回放已中止'));
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolveFn();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
