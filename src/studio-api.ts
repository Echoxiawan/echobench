import type {
  AiConfig,
  AiExportResult,
  AiTestResult,
  AppInfo,
  AttachSessionRequest,
  BatchCaseExecutionRecord,
  BatchProgressUpdate,
  BatchStartRequest,
  BatchStatus,
  BatchSummaryReport,
  Device,
  DoctorReport,
  ElementTreeResponse,
  InstallResult,
  LogReport,
  MultiAction,
  MultiActionResult,
  MultiDeviceSelection,
  MultiDeviceStatus,
  MultiSessionStatus,
  ProjectScript,
  ReportWebhookConfig,
  SessionConfig,
  StudioApi,
  SystemInfo,
  Target,
  WebhookTestResult,
} from './types';

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
  if (!response.ok) {
    const value = await response.json().catch(() => ({ error: `HTTP ${response.status}` })) as { error?: string };
    throw new Error(value.error ?? `请求失败：HTTP ${response.status}`);
  }
  const type = response.headers.get('content-type') ?? '';
  return (type.includes('json') ? await response.json() : await response.text()) as T;
}

function post<T>(path: string, value: unknown = {}): Promise<T> { return request<T>(path, { method: 'POST', body: JSON.stringify(value) }); }
function download(content: string, filename: string, type: string): string {
  const url = URL.createObjectURL(new Blob([content], { type }));
  const anchor = document.createElement('a');
  anchor.href = url; anchor.download = filename; anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
  return filename;
}
function selectYaml(): Promise<string | null> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file'; input.accept = '.yaml,.yml,application/yaml,text/yaml';
    input.onchange = async () => resolve(input.files?.[0] ? await input.files[0].text() : null);
    input.click();
  });
}
function selectYamlFiles(): Promise<Array<{ fileName: string; content: string }>> {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.multiple = true;
    input.accept = '.yaml,.yml,application/yaml,text/yaml';
    input.onchange = async () => {
      const files = Array.from(input.files ?? []);
      const loaded = await Promise.all(files.map(async (file) => ({ fileName: file.name, content: await file.text() })));
      resolve(loaded);
    };
    input.click();
  });
}
// 所有 SSE 监听共享同一条 EventSource 连接，避免占用过多 HTTP/1.1 并发连接导致业务 API 排队卡死。
let sharedEventSource: EventSource | null = null;
let sharedEventRefCount = 0;

function acquireEventSource(): EventSource {
  if (!sharedEventSource || sharedEventSource.readyState === EventSource.CLOSED) {
    sharedEventSource = new EventSource('/api/events');
  }
  sharedEventRefCount += 1;
  return sharedEventSource;
}

function releaseEventSource(): void {
  sharedEventRefCount = Math.max(0, sharedEventRefCount - 1);
  if (sharedEventRefCount === 0 && sharedEventSource) {
    sharedEventSource.close();
    sharedEventSource = null;
  }
}

function subscribe<T>(eventName: string, callback: (value: T) => void): () => void {
  const source = acquireEventSource();
  const listener = (event: Event) => {
    try {
      callback(JSON.parse((event as MessageEvent<string>).data));
    } catch { /* 忽略非 JSON 事件载荷。 */ }
  };
  source.addEventListener(eventName, listener);
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    source.removeEventListener(eventName, listener);
    releaseEventSource();
  };
}

export const studioApi: StudioApi = {
  listDevices: () => request('/api/devices'),
  appInfo: () => request<AppInfo>('/api/app-info'),
  attachSession: (input: AttachSessionRequest) => post('/api/session/attach', input),
  elements: () => request<ElementTreeResponse>('/api/session/elements'),
  analyzeElement: (path) => post<Target>('/api/session/elements/analyze', { path }),
  startServer: () => post('/api/server/start'),
  createSession: (config: SessionConfig) => post('/api/session', config),
  closeSession: () => request('/api/session', { method: 'DELETE' }),
  releaseSession: () => post('/api/session/release'),
  releaseSessionBeacon: () => navigator.sendBeacon('/api/session/release'),
  stopVideo: () => post('/api/session/video/stop'),
  screenshot: async () => (await request<{ screenshot: string }>('/api/session/screenshot')).screenshot,
  snapshot: () => request('/api/session/snapshot'),
  currentApp: (deviceId?: string) => request<{ appId: string | null; activity?: string | null }>(
    deviceId ? `/api/session/current-app?deviceId=${encodeURIComponent(deviceId)}` : '/api/session/current-app',
  ),
  refreshSource: () => post('/api/session/source/refresh'),
  tap: (x, y, record = false, recordMode) => post('/api/session/tap', { x, y, record, recordMode }),
  setRecording: (recording) => post('/api/record/state', { recording }),
  inspect: (x, y) => post('/api/session/inspect', { x, y }),
  inspectCached: (x, y) => post('/api/session/inspect-cached', { x, y }),
  input: (target: Target, value, clearFirst) => post('/api/session/input', { target, value, clearFirst }),
  swipe: (direction, duration, start, end) => post('/api/session/swipe', { direction, duration, start, end }),
  back: () => post('/api/session/back'),
  doubleTap: (target) => post('/api/session/double-tap', { target }),
  longPress: (target, duration) => post('/api/session/long-press', { target, duration }),
  pinch: (input) => post('/api/session/pinch', input),
  verifyTarget: (target) => post('/api/locator/verify', { target }),
  keys: (input) => post('/api/session/keys', input),
  typingSnapshot: () => request('/api/session/focus'),
  saveYaml: async (script: ProjectScript) => download(await post('/api/script/yaml', script), 'app-steps.yaml', 'application/yaml'),
  openYaml: async () => { const content = await selectYaml(); return content ? post('/api/script/parse', { content }) : null; },
  openYamlBatch: async () => {
    const files = await selectYamlFiles();
    const parsed: Array<{ fileName: string; script: ProjectScript }> = [];
    for (const file of files) {
      const script = await post<ProjectScript>('/api/script/parse', { content: file.content });
      parsed.push({ fileName: file.fileName, script });
    }
    return parsed;
  },
  exportJavaScript: async (script: ProjectScript) => download(await post('/api/script/javascript', script), 'app-steps.js', 'text/javascript'),
  exportPython: async (script: ProjectScript) => download(await post('/api/script/python', script), 'app-steps.py', 'text/x-python'),
  exportJava: async (script: ProjectScript) => download(await post('/api/script/java', script), 'AppSteps.java', 'text/x-java'),
  exportAiCase: async (script: ProjectScript, config: AiConfig, title: string) => {
    const result = await post<AiExportResult>('/api/ai/export', { script, config, title });
    return download(`\uFEFF${result.csv}`, result.filename, 'text/csv;charset=utf-8');
  },
  testAiConnection: (config: AiConfig) => post<AiTestResult>('/api/ai/test', { config }),
  system: () => request<SystemInfo>('/api/system'),
  installDependency: (id: string) => post<InstallResult>('/api/setup/install', { id }),
  doctor: () => request<DoctorReport>('/api/doctor'),
  multiStart: (devices: MultiDeviceSelection[], bundleId?: string) => post<MultiSessionStatus>('/api/multi/start', { devices, bundleId }),
  multiStatus: () => request<MultiSessionStatus>('/api/multi/status'),
  multiStop: () => post('/api/multi/stop'),
  multiSetDevice: (deviceId, patch) => post<MultiDeviceStatus[]>('/api/multi/device', { deviceId, ...patch }),
  multiAction: (action: MultiAction) => post<MultiActionResult[]>('/api/multi/action', action),
  multiScreenshot: async (deviceId) => (await request<{ screenshot: string }>(`/api/multi/screenshot?deviceId=${encodeURIComponent(deviceId)}`)).screenshot,
  batchStart: (input: BatchStartRequest) => post<BatchStatus>('/api/batch/start', input),
  batchStatus: () => request<BatchStatus>('/api/batch/status'),
  batchStop: () => post<BatchStatus>('/api/batch/stop'),
  batchScreenshot: async (deviceId) => (await request<{ screenshot: string }>(`/api/batch/screenshot?deviceId=${encodeURIComponent(deviceId)}`)).screenshot,
  batchSetLive: (deviceId, live) => post<BatchStatus>('/api/batch/live', { deviceId, live }),
  batchRetryPush: (executionId) => post<BatchStatus>('/api/batch/retry-push', { executionId }),
  batchTestWebhook: (webhook: ReportWebhookConfig) => post<WebhookTestResult>('/api/batch/test-webhook', { webhook }),
  batchSummaryReport: () => request<BatchSummaryReport | null>('/api/batch/summary'),
  batchOpenReportDir: (dir) => post<{ ok: boolean; path: string }>('/api/batch/open-report-dir', { dir }),
  batchPickReportDir: (defaultDir) => post<{ cancelled: boolean; path?: string }>('/api/batch/pick-report-dir', { defaultDir }),
  repoConfig: () => request('/api/repo/config'),
  repoSaveConfig: (config) => post('/api/repo/config', config),
  repoStatus: () => request('/api/repo/status'),
  repoInit: (config) => post('/api/repo/init', config ?? {}),
  repoPull: () => post('/api/repo/pull', {}),
  repoPush: (message) => post('/api/repo/push', { message }),
  repoTree: () => request('/api/repo/tree'),
  repoReadFile: (relativePath) => request(`/api/repo/file?path=${encodeURIComponent(relativePath)}`),
  repoSaveFile: (input) => post('/api/repo/file', input),
  repoDeleteFile: async (relativePath) => {
    const response = await fetch(`/api/repo/file?path=${encodeURIComponent(relativePath)}`, { method: 'DELETE' });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error((data as { error?: string }).error ?? `请求失败：${response.status}`);
    return data as { ok: boolean };
  },
  repoPickDir: (defaultDir) => post<{ cancelled: boolean; path?: string }>('/api/repo/pick-dir', { defaultDir }),
  logs: (limit = 500) => request<LogReport>(`/api/logs?limit=${limit}`),
  replay: (script: ProjectScript, startIndex = 0) => post('/api/script/replay', { script, startIndex }),
  onReplayProgress: (callback) => subscribe('replay-progress', callback),
  onReplayActivity: (callback) => subscribe('replay-activity', callback),
  onBatchUpdate: (callback) => subscribe<BatchProgressUpdate>('batch-update', callback),
  onBatchCaseFinished: (callback) => subscribe<BatchCaseExecutionRecord>('batch-case-finished', callback),
  onServerLog: (callback) => subscribe<{ line: string }>('server-log', (value) => callback(value.line)),
  onDevices: (callback) => subscribe<{ devices: Device[] }>('devices', (value) => callback(value.devices)),
};
