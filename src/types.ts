export type Platform = 'android' | 'ios';

export interface AppInfo { version: string; releaseUrl: string; desktop: boolean }

export interface Device { id: string; name: string; platform: Platform; status: string; simulator?: boolean }
export interface Point { x: number; y: number }
export interface RatioPoint { xRatio: number; yRatio: number }
export type TargetMode = 'locator' | 'coordinate';
export type LocatorStrategy = 'accessibility id' | 'id' | '-ios predicate string' | '-ios class chain' | '-android uiautomator' | 'xpath';
export interface Locator { strategy: LocatorStrategy; value: string }
export interface LocatorCandidate {
  locator: Locator;
  matches: number;
  unique: boolean;
  score: number;
  role: 'recommended' | 'alternative' | 'brittle';
  note?: string;
  source: 'attribute' | 'semantic' | 'resource-id' | 'xpath';
  verified?: boolean;
}
export interface Target {
  mode?: TargetMode;
  locator?: Locator;
  label?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  coordinate?: RatioPoint;
  candidates?: LocatorCandidate[];
  verifiedAt?: number;
  warning?: string;
}
export type WaitCondition = 'exists' | 'visible' | 'hidden' | 'enabled' | 'disabled' | 'checked' | 'unchecked' | 'empty' | 'text' | 'stable';
export type TextMatch = 'equals' | 'contains' | 'regex';
export interface StepPolicy {
  timeout?: number;
  settleTimeout?: number;
  retries?: number;
  retryDelay?: number;
  pollInterval?: number;
  settle?: boolean;
  verify?: boolean;
  coordinateFallback?: boolean;
  locatorFallback?: boolean;
}
interface StepBase { id: string; description: string; note?: string; policy?: StepPolicy; /** 执行此步骤前的固定等待（毫秒），0/缺省表示不等待，最高 10000。 */ delayBefore?: number }
export type Step =
  | (StepBase & { action: 'tap'; target: Target })
  | (StepBase & { action: 'doubleTap'; target: Target })
  | (StepBase & { action: 'longPress'; target: Target; duration: number })
  | (StepBase & { action: 'pinch'; direction: 'in' | 'out'; scale: number; duration: number; target?: Target })
  | (StepBase & { action: 'input'; target: Target; value: string; clearFirst: boolean; secret?: boolean })
  | (StepBase & { action: 'swipe'; direction: 'up' | 'down' | 'left' | 'right'; duration: number; start?: Point; end?: Point; startRatio?: RatioPoint; endRatio?: RatioPoint; target?: Target })
  | (StepBase & { action: 'back' })
  | (StepBase & { action: 'wait'; target?: Target; condition?: WaitCondition; expect?: string; match?: TextMatch; timeout: number });
export interface SessionConfig {
  platform: Platform;
  deviceId: string;
  platformVersion?: string;
  app?: string;
  packageName?: string;
  activity?: string;
  bundleId?: string;
  xcodeOrgId?: string;
  xcodeSigningId?: string;
  wdaBundleId?: string;
  allowProvisioning?: boolean;
  usePreinstalledWDA?: boolean;
  /** 预装 WDA 拉起超时（毫秒）；不传时 Appium 侧默认 120000。预装路径应传更小的值以便失效时快速回退。 */
  wdaLaunchTimeout?: number;
  multiDevice?: boolean;
  skipSourceCache?: boolean;
  systemPort?: number;
  mjpegServerPort?: number;
  wdaLocalPort?: number;
  derivedDataPath?: string;
  /** Windows 平台通过 go-ios 转发的本地 WDA 地址（如 http://127.0.0.1:8100），设置后直连 WDA。 */
  wdaDirectUrl?: string;
}
export interface SessionState { sessionId: string; width: number; height: number; platform: Platform; attached?: boolean; video?: 'android' | 'ios' | 'none'; foregroundApp?: string; foregroundActivity?: string }
export interface Snapshot { screenshot: string; source: string; width: number; height: number }
export interface RecordedTap { target: Target; x: number; y: number }
export interface AttachSessionRequest { appiumUrl: string; sessionId: string; platform: Platform; deviceId?: string; mjpegPort?: number }
export interface ElementNode {
  id: string;
  parentId: string;
  path: number[];
  depth: number;
  type: string;
  name: string;
  label: string;
  text: string;
  value: string;
  resourceId: string;
  bounds?: { x: number; y: number; width: number; height: number };
  attributes: Record<string, string>;
  children: number;
}
export interface ElementTreeResponse { platform: Platform; width: number; height: number; nodes: ElementNode[]; truncated: boolean }
export interface ProjectScript { version: 1; name: string; platform: Platform; capabilities: Record<string, string>; replay?: Partial<ReplaySettings>; steps: Step[] }
export interface ReplaySettings { timeout: number; settleTimeout: number; retries: number; retryDelay: number; pollInterval: number; settle: boolean; stopOnFailure: boolean; coordinateFallback: boolean; requireApp: boolean; locatorFallback: boolean }
export const defaultReplaySettings: ReplaySettings = { timeout: 10000, settleTimeout: 3000, retries: 2, retryDelay: 500, pollInterval: 300, settle: true, stopOnFailure: true, coordinateFallback: false, requireApp: true, locatorFallback: true };
export type ReplayStatus = 'running' | 'passed' | 'failed' | 'skipped';
export type ReplayPhase = 'waiting' | 'retrying' | 'acting' | 'verifying';
export interface ReplayActivity { index: number; phase: ReplayPhase; message: string; attempt: number; attempts: number; elapsed: number }
export type KeyName = 'backspace' | 'enter' | 'tab' | 'escape' | 'delete' | 'left' | 'up' | 'right' | 'down';
export interface TypingSnapshot { target?: Target; value?: string; placeholder?: string; password?: boolean }
export interface ReplayStepResult { index: number; action: Step['action']; description: string; status: ReplayStatus; duration?: number; message?: string; attempts?: number; retried?: number; waited?: number }
export interface ReplayProgress { index: number; total: number; startIndex?: number; action: Step['action']; description: string; status: 'running' | 'passed' | 'failed'; duration?: number; message?: string; attempts?: number; retried?: number; waited?: number }
export interface ReplayReport { status: 'passed' | 'failed'; startedAt: number; finishedAt: number; duration: number; startIndex?: number; results: ReplayStepResult[] }

export type DoctorStatus = 'ok' | 'warn' | 'fail';
export type PackageManager = 'brew' | 'winget' | 'apt' | 'dnf' | 'pacman' | 'none';
export interface SystemInfo {
  platform: string;
  osName: string;
  capabilities: { android: boolean; ios: boolean };
  packageManager: PackageManager;
}
export interface DoctorCheck {
  id: string;
  name: string;
  status: DoctorStatus;
  detail: string;
  fix?: string;
  required?: boolean;
  installable?: boolean;
}
export interface DoctorReport { generatedAt: number; system: SystemInfo; checks: DoctorCheck[] }
export interface InstallResult {
  ok: boolean;
  id: string;
  output: string;
  manual?: string;
  needsRestart?: boolean;
  doctor?: DoctorReport;
}
export type MultiDeviceState = 'connecting' | 'ready' | 'offline' | 'error';
export interface MultiDeviceSelection { deviceId: string; name: string; platform: Platform }
export interface MultiDeviceStatus {
  deviceId: string;
  name: string;
  platform: Platform;
  state: MultiDeviceState;
  online: boolean;
  width: number;
  height: number;
  foregroundApp?: string;
  sync: boolean;
  live: boolean;
  lastSeen: number;
  error?: string;
  lastAction?: { action: string; ok: boolean; duration: number; message?: string; at: number };
}
export interface MultiSessionStatus { active: boolean; startedAt?: number; devices: MultiDeviceStatus[]; mixedPlatform: boolean }
export interface MultiActionResult { deviceId: string; ok: boolean; duration: number; message?: string }
export type MultiAction =
  | { action: 'tap'; xRatio: number; yRatio: number }
  | { action: 'swipe'; startXRatio: number; startYRatio: number; endXRatio: number; endYRatio: number; duration: number }
  | { action: 'back' }
  | { action: 'text'; text: string }
  | { action: 'key'; key: KeyName };
export interface LogReport { path: string; lines: string[]; size?: number; maxBytes?: number; maxBackups?: number; maxLineLength?: number }
export interface AiConfig { baseUrl: string; model: string; apiKey: string }
export interface AiExportResult { filename: string; csv: string }
export interface AiTestResult { ok: boolean; message: string; model: string; latency: number }

export type BatchDispatchMode = 'matrix' | 'shard';
export type InitialPageStrategy = 'restart_app' | 'deep_link' | 'setup_script' | 'none';
export interface BatchInitialPageConfig {
  strategy: InitialPageStrategy;
  packageName?: string;
  activity?: string;
  bundleId?: string;
  deepLinkUrl?: string;
  setupScript?: ProjectScript;
  setupScriptName?: string;
  clearData?: boolean;
  waitMs: number;
  readyLocator?: Locator;
  readyTimeoutMs?: number;
  forceRestartOnPreviousFailure: boolean;
}
export interface ReportWebhookHeader { key: string; value: string }
export interface ReportWebhookConfig {
  enabled: boolean;
  url: string;
  method: 'POST' | 'PUT';
  headers: ReportWebhookHeader[];
  extraMeta?: Record<string, string>;
  timeoutMs: number;
  retries: number;
}
export interface BatchCaseItem {
  id: string;
  fileName: string;
  enabled: boolean;
  script: ProjectScript;
}
export interface BatchStartRequest {
  platform: Platform;
  dispatchMode: BatchDispatchMode;
  devices: MultiDeviceSelection[];
  cases: BatchCaseItem[];
  liveStream: boolean;
  reportDir?: string;
  initialPage: BatchInitialPageConfig;
  webhook: ReportWebhookConfig;
}
export interface BatchStepReport {
  index: number;
  action: Step['action'];
  description: string;
  targetMode?: 'locator' | 'coordinate' | 'gesture';
  target?: string;
  status: ReplayStatus;
  durationMs: number;
  attempts: number;
  retried: number;
  waitedMs: number;
  message: string | null;
}
export interface BatchCaseReport {
  reportVersion: 1;
  eventType: 'case.finished';
  runId: string;
  executionId: string;
  dispatchMode: BatchDispatchMode;
  platform: Platform;
  caseId: string;
  title: string;
  fileName: string;
  device: {
    deviceId: string;
    name: string;
    platform: Platform;
    simulator?: boolean;
    resolution: string;
  };
  status: 'passed' | 'failed';
  startedAt: string;
  finishedAt: string;
  durationMs: number;
  initialPage: {
    strategy: InitialPageStrategy;
    status: 'passed' | 'failed' | 'skipped';
    durationMs: number;
    message: string | null;
  };
  error: string | null;
  steps: BatchStepReport[];
  meta?: Record<string, string>;
}
export type DeliveryState = 'pending' | 'running' | 'success' | 'failed' | 'skipped';
export interface BatchDeliveryStatus {
  saveStatus: DeliveryState;
  savePath?: string;
  saveError?: string;
  pushStatus: DeliveryState;
  pushAttempts?: number;
  pushHttpStatus?: number;
  pushError?: string;
  pushedAt?: string;
}
export interface BatchCaseExecutionRecord {
  report: BatchCaseReport;
  delivery: BatchDeliveryStatus;
}
export type BatchDevicePhase = 'idle' | 'connecting' | 'resetting' | 'running' | 'completed' | 'failed' | 'stopped';
export interface BatchDeviceStatus {
  deviceId: string;
  name: string;
  platform: Platform;
  simulator?: boolean;
  phase: BatchDevicePhase;
  width: number;
  height: number;
  live: boolean;
  currentCaseTitle?: string;
  currentFileName?: string;
  currentStepIndex?: number;
  currentStepTotal?: number;
  currentStepDescription?: string;
  completedCount: number;
  totalAssigned?: number;
  passedCount: number;
  failedCount: number;
  error?: string;
}
export interface BatchStatus {
  active: boolean;
  stopping: boolean;
  runId?: string;
  platform?: Platform;
  dispatchMode?: BatchDispatchMode;
  liveStream: boolean;
  startedAt?: number;
  finishedAt?: number;
  reportDir: string;
  summaryPath?: string;
  totalTasks: number;
  completedTasks: number;
  passedTasks: number;
  failedTasks: number;
  devices: BatchDeviceStatus[];
  records: BatchCaseExecutionRecord[];
}
export type BatchProgressUpdate = Omit<BatchStatus, 'records'>;
export interface BatchSummaryReport {
  reportVersion: 1;
  runId: string;
  mode: 'batch';
  dispatchMode: BatchDispatchMode;
  platform: Platform;
  startedAt: string;
  finishedAt: string | null;
  durationMs: number;
  initialPage: {
    strategy: InitialPageStrategy;
    packageName?: string;
    activity?: string;
    bundleId?: string;
    deepLinkUrl?: string;
    clearData?: boolean;
  };
  summary: {
    totalTasks: number;
    completed: number;
    passed: number;
    failed: number;
    passRate: number;
  };
  cases: BatchCaseReport[];
}
export interface WebhookTestResult {
  ok: boolean;
  status?: number;
  latencyMs: number;
  message: string;
}

export interface ScriptRepoConfig {
  remoteUrl: string;
  branch: string;
  localDir: string;
  authorName?: string;
  authorEmail?: string;
}
export interface ScriptRepoStatus {
  gitAvailable: boolean;
  gitVersion?: string;
  configured: boolean;
  initialized: boolean;
  isGitRepo: boolean;
  localDir: string;
  remoteUrl: string;
  branch: string;
  changedFiles: string[];
  hasChanges: boolean;
  lastCommit?: string;
  error?: string;
}
export interface ScriptRepoFile {
  relativePath: string;
  directory: string;
  fileName: string;
  name: string;
  platform: Platform | 'unknown';
  stepCount: number;
  appId?: string;
  updatedAt: string;
  gitStatus?: 'modified' | 'added' | 'untracked' | 'clean';
  parseError?: string;
}
export interface ScriptRepoTree {
  status: ScriptRepoStatus;
  files: ScriptRepoFile[];
  directories: string[];
}
export interface ScriptRepoSyncResult {
  ok: boolean;
  message: string;
  commitHash?: string;
  pushed?: boolean;
  status: ScriptRepoStatus;
}

export interface StudioApi {
  listDevices(): Promise<Device[]>;
  appInfo(): Promise<AppInfo>;
  attachSession(input: AttachSessionRequest): Promise<SessionState>;
  elements(): Promise<ElementTreeResponse>;
  analyzeElement(path: number[]): Promise<Target>;
  startServer(): Promise<void>;
  createSession(config: SessionConfig): Promise<SessionState>;
  closeSession(): Promise<void>;
  releaseSession(): Promise<void>;
  releaseSessionBeacon(): boolean;
  stopVideo(): Promise<void>;
  screenshot(): Promise<string>;
  snapshot(): Promise<Snapshot>;
  currentApp(deviceId?: string): Promise<{ appId: string | null; activity?: string | null }>;
  refreshSource(): Promise<void>;
  tap(x: number, y: number, record?: boolean, recordMode?: TargetMode): Promise<RecordedTap>;
  setRecording(recording: boolean): Promise<void>;
  inspect(x: number, y: number): Promise<RecordedTap>;
  inspectCached(x: number, y: number): Promise<RecordedTap>;
  input(target: Target, value: string, clearFirst: boolean): Promise<void>;
  swipe(direction: 'up' | 'down' | 'left' | 'right', duration: number, start?: Point, end?: Point): Promise<void>;
  back(): Promise<void>;
  doubleTap(target: Target): Promise<void>;
  longPress(target: Target, duration: number): Promise<void>;
  pinch(input: { target?: Target; direction: 'in' | 'out'; scale: number; duration: number }): Promise<void>;
  verifyTarget(target: Target): Promise<Target>;
  keys(input: { text?: string; key?: KeyName }): Promise<{ typed: boolean }>;
  typingSnapshot(): Promise<TypingSnapshot>;
  saveYaml(script: ProjectScript): Promise<string | null>;
  openYaml(): Promise<ProjectScript | null>;
  openYamlBatch(): Promise<Array<{ fileName: string; script: ProjectScript }>>;
  exportJavaScript(script: ProjectScript): Promise<string | null>;
  exportPython(script: ProjectScript): Promise<string | null>;
  exportJava(script: ProjectScript): Promise<string | null>;
  exportAiCase(script: ProjectScript, config: AiConfig, title: string): Promise<string | null>;
  testAiConnection(config: AiConfig): Promise<AiTestResult>;
  system(): Promise<SystemInfo>;
  installDependency(id: string): Promise<InstallResult>;
  doctor(): Promise<DoctorReport>;
  multiStart(devices: MultiDeviceSelection[], bundleId?: string): Promise<MultiSessionStatus>;
  multiStatus(): Promise<MultiSessionStatus>;
  multiStop(): Promise<void>;
  multiSetDevice(deviceId: string, patch: { live?: boolean; sync?: boolean }): Promise<MultiDeviceStatus[]>;
  multiAction(action: MultiAction): Promise<MultiActionResult[]>;
  multiScreenshot(deviceId: string): Promise<string>;
  batchStart(input: BatchStartRequest): Promise<BatchStatus>;
  batchStatus(): Promise<BatchStatus>;
  batchStop(): Promise<BatchStatus>;
  batchScreenshot(deviceId: string): Promise<string>;
  batchSetLive(deviceId: string, live: boolean): Promise<BatchStatus>;
  batchRetryPush(executionId?: string): Promise<BatchStatus>;
  batchTestWebhook(webhook: ReportWebhookConfig): Promise<WebhookTestResult>;
  batchSummaryReport(): Promise<BatchSummaryReport | null>;
  batchOpenReportDir(dir?: string): Promise<{ ok: boolean; path: string }>;
  batchPickReportDir(defaultDir?: string): Promise<{ cancelled: boolean; path?: string }>;
  repoConfig(): Promise<ScriptRepoConfig>;
  repoSaveConfig(config: Partial<ScriptRepoConfig>): Promise<ScriptRepoConfig>;
  repoStatus(): Promise<ScriptRepoStatus>;
  repoInit(config?: Partial<ScriptRepoConfig>): Promise<ScriptRepoSyncResult>;
  repoPull(): Promise<ScriptRepoSyncResult>;
  repoPush(message: string): Promise<ScriptRepoSyncResult>;
  repoTree(): Promise<ScriptRepoTree>;
  repoReadFile(relativePath: string): Promise<{ relativePath: string; script: ProjectScript; rawYaml: string }>;
  repoSaveFile(input: { relativePath: string; script: ProjectScript; stripPrivateDevice?: boolean }): Promise<{ relativePath: string; absolutePath: string }>;
  repoDeleteFile(relativePath: string): Promise<{ ok: boolean }>;
  repoPickDir(defaultDir?: string): Promise<{ cancelled: boolean; path?: string }>;
  logs(limit?: number): Promise<LogReport>;
  replay(script: ProjectScript, startIndex?: number): Promise<ReplayReport>;
  onReplayProgress(callback: (data: ReplayProgress) => void): () => void;
  onReplayActivity(callback: (data: ReplayActivity) => void): () => void;
  onBatchUpdate(callback: (data: BatchProgressUpdate) => void): () => void;
  onBatchCaseFinished(callback: (data: BatchCaseExecutionRecord) => void): () => void;
  onServerLog(callback: (line: string) => void): () => void;
  onDevices(callback: (devices: Device[]) => void): () => void;
}

declare global { interface Window { studio: StudioApi } }
