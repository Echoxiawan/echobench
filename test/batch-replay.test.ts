import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { BatchReplayManager, compareCaseFileName, resolveReportDir, type BatchDeviceDriver } from '../server/batch-replay.js';
import type { ReplayAdapter } from '../electron/replay.js';
import type { BatchCaseItem, BatchStartRequest, MultiDeviceSelection, ProjectScript, SessionConfig, SessionState } from '../src/types.js';
import { defaultReplaySettings } from '../src/types.js';

function makeCase(id: string, title: string, platform: 'android' | 'ios' = 'android', fail = false): BatchCaseItem {
  const script: ProjectScript = {
    version: 1,
    name: title,
    platform,
    capabilities: platform === 'android' ? { appPackage: 'com.demo.app' } : { bundleId: 'com.demo.app' },
    replay: { ...defaultReplaySettings, timeout: 300, retries: 0, pollInterval: 50, settle: false, requireApp: false },
    steps: [
      {
        id: `${id}-s1`,
        action: 'tap',
        description: `点击 ${title}`,
        target: fail
          ? { locator: { strategy: 'id', value: 'missing-id' } }
          : { mode: 'coordinate', label: '按钮', coordinate: { xRatio: 0.5, yRatio: 0.5 } },
      },
    ],
  };
  return { id, fileName: `${id}.yaml`, enabled: true, script };
}

class FakeDriver implements BatchDeviceDriver {
  private currentSession: SessionState | null = null;
  readonly actions: string[] = [];
  private activeExecutions = 0;
  maxConcurrentExecutions = 0;

  constructor(
    readonly deviceId: string,
    private readonly stepDelayMs = 25,
    private readonly onStartTap?: (deviceId: string) => void,
    private readonly onEndTap?: (deviceId: string) => void,
  ) {}

  async createSession(config: SessionConfig): Promise<SessionState> {
    this.currentSession = { sessionId: `sess-${this.deviceId}`, width: 1080, height: 2400, platform: config.platform };
    this.actions.push(`create:${config.systemPort ?? config.wdaLocalPort ?? 0}`);
    return this.currentSession;
  }

  async closeSession(): Promise<void> {
    this.currentSession = null;
    this.actions.push('close');
  }

  getSession(): SessionState | null {
    return this.currentSession;
  }

  async screenshot(): Promise<string> {
    return 'ZmFrZQ==';
  }

  async terminateApp(appId: string): Promise<boolean> {
    this.actions.push(`terminate:${appId}`);
    return true;
  }

  async activateApp(appId: string): Promise<void> {
    this.actions.push(`activate:${appId}`);
  }

  async startAndroidActivity(appPackage: string, appActivity: string): Promise<void> {
    this.actions.push(`startActivity:${appPackage}/${appActivity}`);
  }

  async openDeepLink(url: string): Promise<void> {
    this.actions.push(`deepLink:${url}`);
  }

  toReplayAdapter(): ReplayAdapter {
    return {
      session: () => this.currentSession!,
      findElement: async () => null,
      findElements: async () => [],
      elementReady: async () => ({ displayed: true, enabled: true }),
      elementValue: async () => ({ text: '', password: false }),
      elementAttribute: async () => '',
      click: async () => undefined,
      tapAt: async (x, y) => {
        this.activeExecutions += 1;
        this.maxConcurrentExecutions = Math.max(this.maxConcurrentExecutions, this.activeExecutions);
        this.onStartTap?.(this.deviceId);
        this.actions.push(`tap:${x},${y}`);
        await new Promise((resolve) => setTimeout(resolve, this.stepDelayMs));
        this.onEndTap?.(this.deviceId);
        this.activeExecutions -= 1;
      },
      inputAt: async (x, y, text) => {
        this.actions.push(`inputAt:${x},${y}:${text}`);
      },
      setValue: async () => undefined,
      doubleTap: async () => undefined,
      longPress: async () => undefined,
      pinch: async () => undefined,
      swipe: async () => undefined,
      back: async () => undefined,
      pageSource: async () => '<hierarchy/>',
      currentApp: async () => 'com.demo.app',
    };
  }
}

const dummyVideo = {
  streamAndroid: async () => undefined,
  stopAndroid: async () => undefined,
  streamIos: () => undefined,
  getAndroidDisplayId: () => 0,
};

function baseRequest(reportDir: string, overrides: Partial<BatchStartRequest> = {}): BatchStartRequest {
  const devices: MultiDeviceSelection[] = [
    { deviceId: 'dev-1', name: 'Pixel 1', platform: 'android' },
    { deviceId: 'dev-2', name: 'Pixel 2', platform: 'android' },
  ];
  return {
    platform: 'android',
    dispatchMode: 'matrix',
    devices,
    cases: [makeCase('c1', '登录流程'), makeCase('c2', '下单流程')],
    liveStream: false,
    reportDir,
    initialPage: {
      strategy: 'restart_app',
      packageName: 'com.demo.app',
      waitMs: 0,
      forceRestartOnPreviousFailure: true,
    },
    webhook: {
      enabled: false,
      url: '',
      method: 'POST',
      headers: [],
      timeoutMs: 3000,
      retries: 0,
    },
    ...overrides,
  };
}

test('批量进度事件只推送汇总，完整报告通过单条用例事件传输', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'echobench-batch-progress-'));
  try {
    const events: Array<{ name: string; data: unknown }> = [];
    const manager = new BatchReplayManager({
      ensureAppium: async () => undefined,
      detectSigning: async () => null,
      video: dummyVideo,
      defaultReportDir: dir,
      allocatePorts: async (_platform, _used, index) => ({ systemPort: 8200 + index, mjpegServerPort: 7810 + index }),
      createDriver: (device) => new FakeDriver(device.deviceId, 1),
      emit: (name, data) => events.push({ name, data }),
    });
    await manager.start(baseRequest(dir));
    await manager.waitForIdle();

    const updates = events.filter((event) => event.name === 'batch-update');
    const finished = events.filter((event) => event.name === 'batch-case-finished');
    assert.ok(updates.length > 0);
    assert.ok(updates.every((event) => !Object.hasOwn(event.data as object, 'records')));
    assert.equal(new Set(finished.map((event) => (event.data as { report: { executionId: string } }).report.executionId)).size, 4);
    const status = manager.status();
    assert.equal(status.records.length, 4);
    assert.equal(status.completedTasks, 4);
    assert.equal(status.passedTasks, 4);
    assert.equal(status.failedTasks, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('多机同测模式：多设备并行执行同一用例，但单设备严格同时只执行 1 条用例', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'echobench-batch-'));
  try {
    const drivers = new Map<string, FakeDriver>();
    let globalConcurrent = 0;
    let maxGlobalConcurrent = 0;

    const manager = new BatchReplayManager({
      ensureAppium: async () => undefined,
      detectSigning: async () => null,
      video: dummyVideo,
      defaultReportDir: dir,
      allocatePorts: async (_p, _u, i) => ({ systemPort: 8200 + i, mjpegServerPort: 7810 + i }),
      createDriver: (device) => {
        const d = new FakeDriver(
          device.deviceId,
          35,
          () => { globalConcurrent += 1; maxGlobalConcurrent = Math.max(maxGlobalConcurrent, globalConcurrent); },
          () => { globalConcurrent -= 1; },
        );
        drivers.set(device.deviceId, d);
        return d;
      },
    });

    await manager.start(baseRequest(dir));
    await manager.waitForIdle();
    const status = manager.status();

    assert.equal(status.active, false);
    assert.equal(status.totalTasks, 4);
    assert.equal(status.completedTasks, 4);
    assert.equal(status.passedTasks, 4);
    assert.equal(status.failedTasks, 0);
    // 两台设备确实并行跑了起来
    assert.equal(maxGlobalConcurrent, 2);
    // 但每台设备内部严格单并发
    for (const d of drivers.values()) {
      assert.equal(d.maxConcurrentExecutions, 1);
      // 每条用例前都自动执行了 terminate + activate 复位
      assert.equal(d.actions.filter((a) => a === 'terminate:com.demo.app').length, 2);
      assert.equal(d.actions.filter((a) => a === 'activate:com.demo.app').length, 2);
    }
    // 验证每条都独立落盘且 summary.json 完整有效
    for (const rec of status.records) {
      assert.equal(rec.delivery.saveStatus, 'success');
      assert.ok(rec.delivery.savePath);
      const saved = JSON.parse(readFileSync(rec.delivery.savePath!, 'utf8'));
      assert.equal(saved.executionId, rec.report.executionId);
      assert.equal(saved.status, 'passed');
      assert.equal(saved.steps.length, 1);
    }
    const summary = JSON.parse(readFileSync(status.summaryPath!, 'utf8'));
    assert.equal(summary.summary.totalTasks, 4);
    assert.equal(summary.summary.passed, 4);
    assert.equal(summary.cases.length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('分片均衡模式：4 条用例分摊到 2 台设备且无重复执行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'echobench-batch-shard-'));
  try {
    const drivers = new Map<string, FakeDriver>();
    const manager = new BatchReplayManager({
      ensureAppium: async () => undefined,
      detectSigning: async () => null,
      video: dummyVideo,
      defaultReportDir: dir,
      allocatePorts: async (_p, _u, i) => ({ systemPort: 8200 + i, mjpegServerPort: 7810 + i }),
      createDriver: (device) => {
        const d = new FakeDriver(device.deviceId, 20);
        drivers.set(device.deviceId, d);
        return d;
      },
    });

    await manager.start(baseRequest(dir, {
      dispatchMode: 'shard',
      cases: [makeCase('c1', '用例1'), makeCase('c2', '用例2'), makeCase('c3', '用例3'), makeCase('c4', '用例4')],
      initialPage: { strategy: 'deep_link', deepLinkUrl: 'myapp://home', waitMs: 0, forceRestartOnPreviousFailure: true },
    }));
    await manager.waitForIdle();
    const status = manager.status();

    assert.equal(status.totalTasks, 4);
    assert.equal(status.completedTasks, 4);
    assert.equal(status.passedTasks, 4);
    const caseIds = new Set(status.records.map((r) => r.report.caseId));
    assert.equal(caseIds.size, 4);
    for (const d of drivers.values()) {
      assert.equal(d.maxConcurrentExecutions, 1);
      assert.ok(d.actions.some((a) => a === 'deepLink:myapp://home'));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('初始页面 Activity 留空时走系统主入口，不回退用例 YAML 回填的内部页面', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'echobench-batch-launcher-'));
  try {
    const drivers = new Map<string, FakeDriver>();
    const manager = new BatchReplayManager({
      ensureAppium: async () => undefined,
      detectSigning: async () => null,
      video: dummyVideo,
      defaultReportDir: dir,
      allocatePorts: async (_p, _u, i) => ({ systemPort: 8200 + i, mjpegServerPort: 7810 + i }),
      createDriver: (device) => {
        const d = new FakeDriver(device.deviceId, 20);
        drivers.set(device.deviceId, d);
        return d;
      },
    });
    // 模拟录制时自动回填了内部 Activity（未导出，外部拉起会 Permission Denial）的用例
    const withInternalActivity = (id: string): BatchCaseItem => {
      const item = makeCase(id, '用例');
      item.script.capabilities.appActivity = 'com.demo.app/com.demo.app.home.InternalMainActivity';
      return item;
    };
    await manager.start(baseRequest(dir, {
      devices: [{ deviceId: 'dev-1', name: 'Pixel 1', platform: 'android' }],
      cases: [withInternalActivity('c1'), withInternalActivity('c2')],
      initialPage: { strategy: 'restart_app', packageName: 'com.demo.app', activity: '', waitMs: 0, forceRestartOnPreviousFailure: true },
    }));
    await manager.waitForIdle();
    const status = manager.status();
    assert.equal(status.failedTasks, 0);
    const d = drivers.get('dev-1')!;
    // 留空：只走 activate（系统主入口），绝不使用 YAML 里回填的内部 Activity
    assert.ok(d.actions.filter((a) => a === 'activate:com.demo.app').length >= 2);
    assert.equal(d.actions.some((a) => a.startsWith('startActivity:')), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('初始页面显式填写 Activity 时仍按指定页面启动', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'echobench-batch-activity-'));
  try {
    const drivers = new Map<string, FakeDriver>();
    const manager = new BatchReplayManager({
      ensureAppium: async () => undefined,
      detectSigning: async () => null,
      video: dummyVideo,
      defaultReportDir: dir,
      allocatePorts: async (_p, _u, i) => ({ systemPort: 8200 + i, mjpegServerPort: 7810 + i }),
      createDriver: (device) => {
        const d = new FakeDriver(device.deviceId, 20);
        drivers.set(device.deviceId, d);
        return d;
      },
    });
    await manager.start(baseRequest(dir, {
      devices: [{ deviceId: 'dev-1', name: 'Pixel 1', platform: 'android' }],
      cases: [makeCase('c1', '用例')],
      initialPage: { strategy: 'restart_app', packageName: 'com.demo.app', activity: '.SplashActivity', waitMs: 0, forceRestartOnPreviousFailure: true },
    }));
    await manager.waitForIdle();
    assert.equal(manager.status().failedTasks, 0);
    assert.ok(drivers.get('dev-1')!.actions.some((a) => a === 'startActivity:com.demo.app/.SplashActivity'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('单条保存与第三方 API 推送互不干扰：接口失败不阻塞落盘与后续用例，且支持重试上报', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'echobench-batch-webhook-'));
  try {
    let failPush = true;
    const pushedPayloads: Array<{ executionId: string; title: string }> = [];
    const fakeFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { executionId?: string; title?: string; eventType?: string };
      if (body.eventType === 'ping') {
        return new Response('ok', { status: 200 });
      }
      if (failPush) {
        return new Response('upstream error', { status: 500 });
      }
      pushedPayloads.push({ executionId: body.executionId ?? '', title: body.title ?? '' });
      return new Response('ok', { status: 200 });
    };

    const manager = new BatchReplayManager({
      ensureAppium: async () => undefined,
      detectSigning: async () => null,
      video: dummyVideo,
      defaultReportDir: dir,
      fetchImpl: fakeFetch,
      allocatePorts: async (_p, _u, i) => ({ systemPort: 8200 + i, mjpegServerPort: 7810 + i }),
      createDriver: (device) => new FakeDriver(device.deviceId, 10),
    });

    const ping = await manager.testWebhook({
      enabled: true,
      url: 'https://qa.example.com/report',
      method: 'POST',
      headers: [{ key: 'X-Token', value: 'secret' }],
      timeoutMs: 3000,
      retries: 0,
    });
    assert.equal(ping.ok, true);
    assert.equal(ping.status, 200);

    await manager.start(baseRequest(dir, {
      devices: [{ deviceId: 'dev-1', name: 'Pixel 1', platform: 'android' }],
      cases: [makeCase('c1', '用例A'), makeCase('c2', '用例B')],
      webhook: {
        enabled: true,
        url: 'https://qa.example.com/report',
        method: 'POST',
        headers: [{ key: 'X-Token', value: 'secret' }],
        extraMeta: { project: 'echobench' },
        timeoutMs: 3000,
        retries: 0,
      },
    }));
    await manager.waitForIdle();

    const firstStatus = manager.status();
    assert.equal(firstStatus.completedTasks, 2);
    assert.equal(firstStatus.passedTasks, 2);
    // 推送虽然 500 失败，但本地保存全部成功且未阻塞第 2 条执行
    assert.ok(firstStatus.records.every((r) => r.delivery.saveStatus === 'success'));
    assert.ok(firstStatus.records.every((r) => r.delivery.pushStatus === 'failed'));
    assert.ok(firstStatus.records.every((r) => r.report.meta?.project === 'echobench'));

    // 恢复接口后重试上报
    failPush = false;
    const retried = await manager.retryPush();
    assert.ok(retried.records.every((r) => r.delivery.pushStatus === 'success'));
    assert.equal(pushedPayloads.length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('平台不匹配时在启动前拦截报错', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'echobench-batch-err-'));
  try {
    const manager = new BatchReplayManager({
      ensureAppium: async () => undefined,
      detectSigning: async () => null,
      video: dummyVideo,
      defaultReportDir: dir,
      createDriver: (device) => new FakeDriver(device.deviceId),
    });
    await assert.rejects(
      () => manager.start(baseRequest(dir, { cases: [makeCase('ios-1', 'iOS 登录', 'ios')] })),
      /平台为 ios，与选定平台 android 不一致/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同一设备上严格按文件名自然顺序从小到大执行（9、10、11 与 a、b、c 顺序正确）', async () => {
  const sortedNames = ['10-支付.yaml', '2-首页.yaml', '11-退出.yaml', '9-设置.yaml', '1-登录.yaml', 'b-次要.yaml', 'a-前置.yaml']
    .sort(compareCaseFileName);
  assert.deepEqual(sortedNames, [
    '1-登录.yaml',
    '2-首页.yaml',
    '9-设置.yaml',
    '10-支付.yaml',
    '11-退出.yaml',
    'a-前置.yaml',
    'b-次要.yaml',
  ]);

  const dir = mkdtempSync(join(tmpdir(), 'echobench-batch-order-'));
  try {
    const manager = new BatchReplayManager({
      ensureAppium: async () => undefined,
      detectSigning: async () => null,
      video: dummyVideo,
      defaultReportDir: dir,
      allocatePorts: async (_p, _u, i) => ({ systemPort: 8200 + i, mjpegServerPort: 7810 + i }),
      createDriver: (device) => new FakeDriver(device.deviceId, 5),
    });

    const unordered = [
      { ...makeCase('c10', '支付'), fileName: '10-支付.yaml' },
      { ...makeCase('c2', '首页'), fileName: '2-首页.yaml' },
      { ...makeCase('c11', '退出'), fileName: '11-退出.yaml' },
      { ...makeCase('c9', '设置'), fileName: '9-设置.yaml' },
      { ...makeCase('c1', '登录'), fileName: '1-登录.yaml' },
    ];

    await manager.start(baseRequest(dir, {
      devices: [{ deviceId: 'dev-1', name: 'Pixel 1', platform: 'android' }],
      cases: unordered,
    }));
    await manager.waitForIdle();

    const executedOrder = manager.status().records.map((r) => r.report.fileName);
    assert.deepEqual(executedOrder, [
      '1-登录.yaml',
      '2-首页.yaml',
      '9-设置.yaml',
      '10-支付.yaml',
      '11-退出.yaml',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('自定义报告目录支持 ~ 展开与默认目录回退', () => {
  assert.equal(resolveReportDir('~/Desktop/my-reports', '/tmp/default'), join(homedir(), 'Desktop', 'my-reports'));
  assert.equal(resolveReportDir('  ', '/tmp/default'), '/tmp/default');
  assert.equal(resolveReportDir('/var/tmp/custom-reports', '/tmp/default'), '/var/tmp/custom-reports');
});

test('第三方 API 预置 meta 字段支持自动回填运行时值、手填覆盖与删减', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'echobench-batch-meta-'));
  try {
    const received: Array<Record<string, string> | undefined> = [];
    const manager = new BatchReplayManager({
      ensureAppium: async () => undefined,
      detectSigning: async () => null,
      video: dummyVideo,
      defaultReportDir: dir,
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { meta?: Record<string, string> };
        received.push(body.meta);
        return new Response('ok', { status: 200 });
      },
      allocatePorts: async (_p, _u, i) => ({ systemPort: 8200 + i, mjpegServerPort: 7810 + i }),
      createDriver: (device) => new FakeDriver(device.deviceId, 5),
    });

    await manager.start(baseRequest(dir, {
      devices: [{ deviceId: 'dev-1', name: 'Pixel 1', platform: 'android' }],
      cases: [makeCase('c1', '登录')],
      webhook: {
        enabled: true,
        url: 'https://qa.example.com/report',
        method: 'POST',
        headers: [],
        extraMeta: {
          packageId: '',
          platform: '',
          batchId: '',
          batchName: '每日回归批次',
        },
        timeoutMs: 3000,
        retries: 0,
      },
    }));
    await manager.waitForIdle();

    const runId = manager.status().runId!;
    assert.equal(received.length, 1);
    assert.deepEqual(received[0], {
      packageId: 'com.demo.app',
      platform: 'android',
      batchId: runId,
      batchName: '每日回归批次',
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
