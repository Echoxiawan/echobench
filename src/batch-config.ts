import type {
  BatchDispatchMode,
  BatchInitialPageConfig,
  Platform,
  ReportWebhookConfig,
} from './types';

const BATCH_CONFIG_KEY = 'echobench:batch-config:v2';
const LEGACY_BATCH_CONFIG_KEY = 'echobench:batch-config:v1';

export interface BatchMetaEntry {
  key: string;
  value: string;
}

export interface StoredBatchConfig {
  version: 2;
  platform: Platform;
  dispatchMode: BatchDispatchMode;
  liveStream: boolean;
  reportDir: string;
  selectedDeviceIds: string[];
  initialPage: BatchInitialPageConfig;
  webhook: ReportWebhookConfig;
  metaEntries: BatchMetaEntry[];
}

export const defaultBatchInitialPage: BatchInitialPageConfig = {
  strategy: 'restart_app',
  packageName: '',
  activity: '',
  bundleId: '',
  deepLinkUrl: '',
  setupScriptName: '',
  clearData: false,
  waitMs: 1500,
  readyTimeoutMs: 10_000,
  forceRestartOnPreviousFailure: true,
};

export const defaultWebhookMetaEntries: BatchMetaEntry[] = [
  { key: 'packageId', value: '' },
  { key: 'platform', value: 'android' },
  { key: 'batchId', value: '' },
  { key: 'batchName', value: '' },
];

export const defaultReportWebhook: ReportWebhookConfig = {
  enabled: false,
  url: '',
  method: 'POST',
  headers: [],
  extraMeta: {},
  timeoutMs: 10_000,
  retries: 2,
};

export const defaultStoredBatchConfig: StoredBatchConfig = {
  version: 2,
  platform: 'android',
  dispatchMode: 'matrix',
  liveStream: false,
  reportDir: '',
  selectedDeviceIds: [],
  initialPage: { ...defaultBatchInitialPage },
  webhook: { ...defaultReportWebhook },
  metaEntries: defaultWebhookMetaEntries.map((item) => ({ ...item })),
};

export function loadBatchConfig(): StoredBatchConfig {
  try {
    if (typeof window === 'undefined') return cloneDefault();
    const raw = window.localStorage.getItem(BATCH_CONFIG_KEY) ?? window.localStorage.getItem(LEGACY_BATCH_CONFIG_KEY);
    if (!raw) return cloneDefault();
    const parsed = JSON.parse(raw) as Partial<StoredBatchConfig> & { version?: number };
    if (!parsed || (parsed.version !== 2 && parsed.version !== 1)) return cloneDefault();

    const metaEntries = Array.isArray(parsed.metaEntries)
      ? parsed.metaEntries
        .filter((item): item is BatchMetaEntry => Boolean(item && typeof item.key === 'string'))
        .map((item) => ({ key: item.key, value: String(item.value ?? '') }))
      : parsed.webhook?.extraMeta && Object.keys(parsed.webhook.extraMeta).length > 0
        ? Object.entries(parsed.webhook.extraMeta).map(([key, value]) => ({ key, value: String(value ?? '') }))
        : defaultWebhookMetaEntries.map((item) => ({ ...item }));

    return {
      version: 2,
      platform: parsed.platform === 'ios' ? 'ios' : 'android',
      dispatchMode: parsed.dispatchMode === 'shard' ? 'shard' : 'matrix',
      liveStream: Boolean(parsed.liveStream),
      reportDir: typeof parsed.reportDir === 'string' ? parsed.reportDir : '',
      selectedDeviceIds: Array.isArray(parsed.selectedDeviceIds)
        ? parsed.selectedDeviceIds.filter((id): id is string => typeof id === 'string')
        : [],
      initialPage: {
        ...defaultBatchInitialPage,
        ...(parsed.initialPage ?? {}),
      },
      webhook: {
        ...defaultReportWebhook,
        ...(parsed.webhook ?? {}),
        headers: Array.isArray(parsed.webhook?.headers) ? parsed.webhook.headers : [],
        extraMeta: parsed.webhook?.extraMeta && typeof parsed.webhook.extraMeta === 'object' ? parsed.webhook.extraMeta : {},
      },
      metaEntries,
    };
  } catch {
    return cloneDefault();
  }
}

export function saveBatchConfig(config: StoredBatchConfig): void {
  try {
    if (typeof window === 'undefined') return;
    try {
      window.localStorage.setItem(BATCH_CONFIG_KEY, JSON.stringify(config));
    } catch {
      window.localStorage.setItem(BATCH_CONFIG_KEY, JSON.stringify({
        ...config,
        initialPage: { ...config.initialPage, setupScript: undefined },
      }));
    }
    window.localStorage.removeItem(LEGACY_BATCH_CONFIG_KEY);
  } catch { /* 忽略本地存储不可用异常。 */ }
}

function cloneDefault(): StoredBatchConfig {
  return {
    ...defaultStoredBatchConfig,
    selectedDeviceIds: [],
    initialPage: { ...defaultBatchInitialPage },
    webhook: { ...defaultReportWebhook, headers: [], extraMeta: {} },
    metaEntries: defaultWebhookMetaEntries.map((item) => ({ ...item })),
  };
}
