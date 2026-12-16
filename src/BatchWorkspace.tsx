import { useEffect, useMemo, useRef, useState } from 'react';
import { createStreamClientId, startAndroidVideoStream, type VideoStreamStatus } from './android-video';
import {
  AlertTriangle,
  Camera,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  CircleStop,
  CloudUpload,
  Download,
  FileJson,
  FolderGit2,
  FolderOpen,
  Layers,
  Play,
  Plus,
  RefreshCw,
  Send,
  Settings2,
  Smartphone,
  Trash2,
  Video,
  VideoOff,
  XCircle,
} from 'lucide-react';
import { useI18n } from './i18n';
import { errorText } from './messages';
import {
  defaultBatchInitialPage,
  defaultReportWebhook,
  loadBatchConfig,
  saveBatchConfig,
  type StoredBatchConfig,
} from './batch-config';
import type {
  BatchCaseExecutionRecord,
  BatchCaseItem,
  BatchCaseReport,
  BatchDevicePhase,
  BatchDispatchMode,
  BatchInitialPageConfig,
  BatchStatus,
  DeliveryState,
  Device,
  InitialPageStrategy,
  LocatorStrategy,
  Platform,
  ProjectScript,
  ReportWebhookConfig,
  ScriptRepoFile,
  SystemInfo,
} from './types';

const uid = () => crypto.randomUUID();
const BATCH_STREAM_CLIENT_ID = createStreamClientId();
const fileNameCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function sortCasesByFileName(list: BatchCaseItem[]): BatchCaseItem[] {
  return [...list].sort((a, b) => {
    const diff = fileNameCollator.compare(a.fileName, b.fileName);
    return diff !== 0 ? diff : a.fileName.localeCompare(b.fileName, undefined, { numeric: true });
  });
}

const LOCATOR_STRATEGIES: LocatorStrategy[] = [
  'accessibility id',
  'id',
  '-android uiautomator',
  '-ios predicate string',
  '-ios class chain',
  'xpath',
];

function downloadJson(data: unknown, filename: string): void {
  const blob = new Blob([`${JSON.stringify(data, null, 2)}\n`], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

function formatDuration(ms?: number): string {
  if (!ms || ms < 0) return '0ms';
  if (ms < 1000) return `${ms}ms`;
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const min = Math.floor(seconds / 60);
  const sec = Math.round(seconds % 60);
  return `${min}m ${sec}s`;
}

const phaseText: Record<BatchDevicePhase, string> = {
  idle: '等待中',
  connecting: '连接设备中',
  resetting: '复位初始页',
  running: '回放中',
  completed: '已完成',
  failed: '异常',
  stopped: '已停止',
};

const deliveryText: Record<DeliveryState, string> = {
  pending: '待处理',
  running: '进行中',
  success: '成功',
  failed: '失败',
  skipped: '跳过',
};

export function BatchWorkspace({
  initialDevices = [],
  initialSystem = null,
  onClose,
  onSessionReleased,
}: {
  initialDevices?: Device[];
  initialSystem?: SystemInfo | null;
  onClose: () => void;
  onSessionReleased: () => void;
}) {
  const { locale, t } = useI18n();
  const initialStored = useMemo(() => loadBatchConfig(), []);
  const [platform, setPlatform] = useState<Platform>(initialStored.platform);
  const [dispatchMode, setDispatchMode] = useState<BatchDispatchMode>(initialStored.dispatchMode);
  const [liveStream, setLiveStream] = useState<boolean>(initialStored.liveStream);
  const [reportDir, setReportDir] = useState<string>(initialStored.reportDir);
  const [initialPage, setInitialPage] = useState<BatchInitialPageConfig>({
    ...defaultBatchInitialPage,
    ...initialStored.initialPage,
  });
  const [webhook, setWebhook] = useState<ReportWebhookConfig>({
    ...defaultReportWebhook,
    ...initialStored.webhook,
  });
  const [metaEntries, setMetaEntries] = useState<Array<{ key: string; value: string }>>(() => initialStored.metaEntries);

  const [system, setSystem] = useState<SystemInfo | null>(initialSystem);
  const [devices, setDevices] = useState<Device[]>(initialDevices);
  const [selectedDeviceIds, setSelectedDeviceIds] = useState<string[]>(initialStored.selectedDeviceIds);
  const [cases, setCases] = useState<BatchCaseItem[]>([]);
  const [status, setStatus] = useState<BatchStatus | null>(null);
  const [shots, setShots] = useState<Record<string, string>>({});
  const [expandedExecId, setExpandedExecId] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const [discovering, setDiscovering] = useState(false);
  const [repoPickerOpen, setRepoPickerOpen] = useState(false);
  const [repoFiles, setRepoFiles] = useState<ScriptRepoFile[]>([]);
  const [repoSelected, setRepoSelected] = useState<string[]>([]);
  const [repoLoading, setRepoLoading] = useState(false);
  const [testingWebhook, setTestingWebhook] = useState(false);
  const [webhookNotice, setWebhookNotice] = useState('');
  const [webhookError, setWebhookError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const iosSupported = !system || system.capabilities.ios;
  const active = Boolean(status?.active);

  // 上方切换目标平台时，自动联动更新 meta 中未自定义改写的 platform 字段（如 '' / 'android' / 'ios'）。
  useEffect(() => {
    setMetaEntries((old) => {
      let changed = false;
      const next = old.map((item) => {
        if (item.key.trim() !== 'platform') return item;
        const val = item.value.trim().toLowerCase();
        if (val === '' || val === 'android' || val === 'ios') {
          if (item.value !== platform) {
            changed = true;
            return { ...item, value: platform };
          }
        }
        return item;
      });
      return changed ? next : old;
    });
  }, [platform]);

  // 自动保存批量回放配置（不含 YAML 用例队列），下次打开自动填充。
  useEffect(() => {
    const extraMeta = Object.fromEntries(
      metaEntries.filter((item) => item.key.trim()).map((item) => [item.key.trim(), item.value]),
    );
    const stored: StoredBatchConfig = {
      version: 2,
      platform,
      dispatchMode,
      liveStream,
      reportDir,
      selectedDeviceIds,
      initialPage,
      webhook: {
        ...webhook,
        extraMeta,
      },
      metaEntries,
    };
    saveBatchConfig(stored);
  }, [platform, dispatchMode, liveStream, reportDir, selectedDeviceIds, initialPage, webhook, metaEntries]);

  useEffect(() => {
    let cancelled = false;
    void window.studio.system().then((info) => {
      if (!cancelled) setSystem(info);
    }).catch(() => undefined);
    void window.studio.batchStatus().then((currentStatus) => {
      if (cancelled) return;
      setStatus(currentStatus);
      if (currentStatus.active && currentStatus.platform) {
        setPlatform(currentStatus.platform);
      }
    }).catch((cause) => {
      if (!cancelled) setError(errorText(locale, cause));
    });
    void window.studio.listDevices().then((foundDevices) => {
      if (!cancelled) setDevices(foundDevices);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [locale]);

  useEffect(() => window.studio.onDevices((found) => setDevices(found)), []);
  useEffect(() => window.studio.onBatchUpdate((next) => {
    setStatus((old) => old ? { ...old, ...next } : { ...next, records: [] });
  }), []);
  useEffect(() => window.studio.onBatchCaseFinished((record) => {
    setStatus((old) => {
      if (!old) return old;
      const idx = old.records.findIndex((item) => item.report.executionId === record.report.executionId);
      const records = idx >= 0
        ? old.records.map((item, i) => (i === idx ? record : item))
        : [...old.records, record];
      return { ...old, records };
    });
  }), []);

  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const onEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !active && !busy) closeRef.current();
    };
    window.addEventListener('keydown', onEscape);
    return () => window.removeEventListener('keydown', onEscape);
  }, [active, busy]);

  const platformDevices = useMemo(
    () => devices.filter((device) => device.platform === platform),
    [devices, platform],
  );
  const onlinePlatformDevices = useMemo(
    () => platformDevices.filter((device) => device.status === 'device'),
    [platformDevices],
  );
  const selectedDevices = useMemo(
    () => onlinePlatformDevices.filter((device) => selectedDeviceIds.includes(device.id)),
    [onlinePlatformDevices, selectedDeviceIds],
  );
  const enabledCases = useMemo(() => cases.filter((item) => item.enabled), [cases]);
  const mismatchedCases = useMemo(
    () => enabledCases.filter((item) => item.script.platform !== platform),
    [enabledCases, platform],
  );
  const estimatedTasks = dispatchMode === 'matrix'
    ? enabledCases.length * selectedDevices.length
    : enabledCases.length;

  const failedPushCount = useMemo(
    () => (status?.records ?? []).filter((item) => item.delivery.pushStatus === 'failed').length,
    [status],
  );

  const discoverDevices = async () => {
    setDiscovering(true);
    try {
      setDevices(await window.studio.listDevices());
      setError('');
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setDiscovering(false);
    }
  };

  const importYamlCases = async () => {
    setError('');
    try {
      const loaded = await window.studio.openYamlBatch();
      if (loaded.length === 0) return;
      const added: BatchCaseItem[] = loaded.map((item) => ({
        id: uid(),
        fileName: item.fileName,
        enabled: true,
        script: item.script,
      }));
      setCases((old) => sortCasesByFileName([...old, ...added]));
      setNotice(t('已导入 {count} 份 YAML 用例', { count: added.length }));
    } catch (cause) {
      setError(errorText(locale, cause));
    }
  };

  const openRepoPicker = async () => {
    setError('');
    setRepoPickerOpen(true);
    setRepoLoading(true);
    try {
      const tree = await window.studio.repoTree();
      const matched = tree.files.filter((file) => file.platform === platform && !file.parseError);
      setRepoFiles(matched);
      setRepoSelected(matched.map((file) => file.relativePath));
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setRepoLoading(false);
    }
  };

  const confirmRepoImport = async () => {
    if (repoSelected.length === 0) return;
    setError('');
    setRepoLoading(true);
    try {
      const loaded: BatchCaseItem[] = [];
      for (const relPath of repoSelected) {
        const res = await window.studio.repoReadFile(relPath);
        loaded.push({
          id: uid(),
          fileName: relPath,
          enabled: true,
          script: res.script,
        });
      }
      setCases((old) => sortCasesByFileName([...old, ...loaded]));
      setRepoPickerOpen(false);
      setNotice(t('已从脚本库导入 {count} 份 YAML 用例', { count: loaded.length }));
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setRepoLoading(false);
    }
  };

  const importSetupYaml = async () => {
    setError('');
    try {
      const loaded = await window.studio.openYamlBatch();
      if (loaded.length === 0) return;
      const first = loaded[0];
      if (first.script.platform !== platform) {
        setError(t('前置脚本平台与当前目标平台不一致'));
        return;
      }
      setInitialPage((old) => ({
        ...old,
        setupScript: first.script,
        setupScriptName: first.fileName,
      }));
      setNotice(t('已加载前置初始页脚本：{name}', { name: first.fileName }));
    } catch (cause) {
      setError(errorText(locale, cause));
    }
  };

  const toggleDeviceSelection = (deviceId: string) => {
    setSelectedDeviceIds((old) => (
      old.includes(deviceId) ? old.filter((id) => id !== deviceId) : [...old, deviceId]
    ));
  };

  const selectAllOnlineDevices = () => {
    setSelectedDeviceIds(onlinePlatformDevices.map((d) => d.id));
  };

  const startBatch = async () => {
    setError('');
    setNotice('');
    if (selectedDevices.length === 0) {
      setError(t('请至少选择一台目标平台的在线设备'));
      return;
    }
    if (enabledCases.length === 0) {
      setError(t('请至少导入并启用 1 份 YAML 用例'));
      return;
    }
    if (mismatchedCases.length > 0) {
      setError(t('存在 {count} 份用例平台与目标平台不一致，请取消勾选或移除', { count: mismatchedCases.length }));
      return;
    }
    const extraMeta = Object.fromEntries(
      metaEntries.filter((item) => item.key.trim()).map((item) => [item.key.trim(), item.value]),
    );
    setBusy(t('正在启动批量回放…'));
    try {
      onSessionReleased();
      const next = await window.studio.batchStart({
        platform,
        dispatchMode,
        devices: selectedDevices.map((d) => ({ deviceId: d.id, name: d.name, platform: d.platform })),
        cases: enabledCases,
        liveStream,
        reportDir: reportDir.trim() || undefined,
        initialPage,
        webhook: { ...webhook, extraMeta },
      });
      setStatus(next);
      setShots({});
      setNotice(t('批量回放已启动，单条完成后将自动保存并上报'));
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setBusy('');
    }
  };

  const stopBatch = async () => {
    setBusy(t('正在停止批量回放…'));
    try {
      const next = await window.studio.batchStop();
      setStatus(next);
      setNotice(t('已请求停止批量回放，正在收口并释放设备会话'));
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setBusy('');
    }
  };

  const captureDeviceShot = async (deviceId: string) => {
    try {
      const shot = await window.studio.batchScreenshot(deviceId);
      setShots((old) => ({ ...old, [deviceId]: shot }));
    } catch (cause) {
      setError(errorText(locale, cause));
    }
  };

  const toggleDeviceLive = async (deviceId: string, nextLive: boolean) => {
    try {
      const next = await window.studio.batchSetLive(deviceId, nextLive);
      setStatus(next);
    } catch (cause) {
      setError(errorText(locale, cause));
    }
  };

  const retryPush = async (executionId?: string) => {
    setBusy(t('正在重试上报…'));
    try {
      const next = await window.studio.batchRetryPush(executionId);
      setStatus(next);
      setNotice(t('上报重试已完成'));
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setBusy('');
    }
  };

  const testWebhookConnection = async () => {
    setTestingWebhook(true);
    setWebhookNotice('');
    setWebhookError('');
    try {
      const extraMeta = Object.fromEntries(
        metaEntries.filter((item) => item.key.trim()).map((item) => [item.key.trim(), item.value]),
      );
      const result = await window.studio.batchTestWebhook({ ...webhook, extraMeta, enabled: true });
      if (result.ok) {
        setWebhookNotice(t('接口连通正常 · {message} · {latency} ms', { message: result.message, latency: result.latencyMs }));
      } else {
        setWebhookError(t('接口连通失败：{message}', { message: result.message }));
      }
    } catch (cause) {
      setWebhookError(errorText(locale, cause));
    } finally {
      setTestingWebhook(false);
    }
  };

  const exportSummaryJson = async () => {
    try {
      const summary = await window.studio.batchSummaryReport();
      if (!summary) {
        setError(t('当前没有可导出的汇总报告'));
        return;
      }
      downloadJson(summary, `${summary.runId}-summary.json`);
      setNotice(t('汇总 JSON 报告已导出'));
    } catch (cause) {
      setError(errorText(locale, cause));
    }
  };

  const openReportFolder = async () => {
    try {
      const res = await window.studio.batchOpenReportDir(reportDir.trim() || status?.reportDir);
      setNotice(t('已打开报告目录：{path}', { path: res.path }));
    } catch (cause) {
      setError(errorText(locale, cause));
    }
  };

  const pickReportFolder = async () => {
    setError('');
    try {
      const res = await window.studio.batchPickReportDir(reportDir.trim() || status?.reportDir);
      if (!res.cancelled && res.path) {
        setReportDir(res.path);
        setNotice(t('报告保存目录已更新：{path}', { path: res.path }));
      }
    } catch (cause) {
      setError(errorText(locale, cause));
    }
  };

  const progressPct = status && status.totalTasks > 0
    ? Math.min(100, Math.round((status.completedTasks / status.totalTasks) * 100))
    : 0;

  return (
    <div className="multi-overlay batch-overlay">
      <div className="multi-shell batch-shell">
        <header className="multi-header">
          <div className="multi-title">
            <Layers />
            <div>
              <b>{t('批量回放')}</b>
              <span>
                {active
                  ? t('正在执行 · {done} / {total}（通过 {passed} · 失败 {failed}）', {
                    done: status?.completedTasks ?? 0,
                    total: status?.totalTasks ?? 0,
                    passed: status?.passedTasks ?? 0,
                    failed: status?.failedTasks ?? 0,
                  })
                  : t('批量 YAML 多设备并行回放 · 单设备严格串行 · 单条即保存并上报')}
              </span>
            </div>
          </div>
          <div className="multi-header-actions">
            {!active ? (
              <button
                className="primary"
                onClick={() => void startBatch()}
                disabled={Boolean(busy) || selectedDevices.length === 0 || enabledCases.length === 0 || mismatchedCases.length > 0}
              >
                <Play />{t('开始批量回放')}
              </button>
            ) : (
              <button className="danger" onClick={() => void stopBatch()} disabled={Boolean(busy) || status?.stopping}>
                <CircleStop />{status?.stopping ? t('正在停止…') : t('停止批次')}
              </button>
            )}
            <button onClick={() => void exportSummaryJson()} disabled={!status?.runId}>
              <FileJson />{t('导出汇总 JSON')}
            </button>
            <button onClick={() => void openReportFolder()}>
              <FolderOpen />{t('打开报告目录')}
            </button>
            {failedPushCount > 0 && (
              <button onClick={() => void retryPush()} disabled={Boolean(busy)}>
                <CloudUpload />{t('重试失败上报 ({count})', { count: failedPushCount })}
              </button>
            )}
            <button onClick={onClose} disabled={Boolean(busy)}>
              <XCircle />{t('关闭')}
            </button>
          </div>
        </header>

        {busy && <div className="multi-busy"><RefreshCw className="spin" />{busy}</div>}
        {error && <div className="multi-error"><AlertTriangle /><span>{error}</span><button onClick={() => setError('')}>{t('关闭')}</button></div>}
        {notice && <div className="multi-notice"><CheckCircle2 /><span>{notice}</span></div>}

        <div className="batch-body">
          <aside className="batch-config-pane">
            {/* 1. 平台、分发策略与省资源开关 */}
            <section className="batch-card">
              <div className="batch-card-head">
                <b>{t('执行平台与调度策略')}</b>
                <span className="batch-badge">{t('预计 {count} 条任务', { count: estimatedTasks })}</span>
              </div>
              <div className="batch-row-split">
                <div className="batch-field">
                  <label>{t('目标平台')}</label>
                  <div className="platform-switch">
                    <button
                      type="button"
                      disabled={active}
                      className={platform === 'android' ? 'active' : ''}
                      onClick={() => { setPlatform('android'); setSelectedDeviceIds([]); }}
                    >ANDROID</button>
                    <button
                      type="button"
                      disabled={active || !iosSupported}
                      className={platform === 'ios' ? 'active' : ''}
                      onClick={() => { setPlatform('ios'); setSelectedDeviceIds([]); }}
                    >iOS</button>
                  </div>
                </div>
                <div className="batch-field">
                  <label>{t('分发策略')}</label>
                  <div className="platform-switch">
                    <button
                      type="button"
                      disabled={active}
                      className={dispatchMode === 'matrix' ? 'active' : ''}
                      title={t('每台设备都执行全部启用用例，多设备同时并发')}
                      onClick={() => setDispatchMode('matrix')}
                    >{t('多机同测')}</button>
                    <button
                      type="button"
                      disabled={active}
                      className={dispatchMode === 'shard' ? 'active' : ''}
                      title={t('用例池分摊给多台空闲设备并行执行，缩短回归耗时')}
                      onClick={() => setDispatchMode('shard')}
                    >{t('分片均衡')}</button>
                  </div>
                </div>
              </div>
              <label className="switch batch-switch" title={t('关闭后批量回放期间不拉取实时视频流，显著降低 CPU 与内存占用')}>
                <input
                  type="checkbox"
                  checked={!liveStream}
                  disabled={active}
                  onChange={(event) => setLiveStream(!event.target.checked)}
                />
                {t('回放时不实时播放设备画面（省资源，推荐）')}
              </label>
              <p className="batch-hint">
                {dispatchMode === 'matrix'
                  ? t('同一份用例会在所有已选设备上同时回放；同一设备同一时刻严格只执行 1 条用例。')
                  : t('用例按队列分配给空闲设备；同一设备同一时刻严格只执行 1 条用例。')}
              </p>
            </section>

            {/* 2. YAML 用例列表 */}
            <section className="batch-card">
              <div className="batch-card-head">
                <b>{t('YAML 用例队列 ({enabled}/{total})', { enabled: enabledCases.length, total: cases.length })}</b>
                <div className="batch-card-actions">
                  <button type="button" onClick={() => void importYamlCases()} disabled={active}>
                    <Plus />{t('导入 YAML')}
                  </button>
                  <button type="button" onClick={() => void openRepoPicker()} disabled={active}>
                    <FolderGit2 />{t('从脚本库导入')}
                  </button>
                  <button type="button" onClick={() => setCases([])} disabled={active || cases.length === 0}>
                    <Trash2 />{t('清空')}
                  </button>
                </div>
              </div>
              {repoPickerOpen && (
                <div className="batch-repo-picker">
                  <div className="batch-repo-picker-head">
                    <b>{t('选择脚本库中的 {platform} 用例', { platform: platform === 'ios' ? 'iOS' : 'Android' })}</b>
                    <div className="batch-card-actions">
                      <button type="button" onClick={() => setRepoSelected(repoFiles.map((f) => f.relativePath))} disabled={repoLoading || repoFiles.length === 0}>{t('全选')}</button>
                      <button type="button" onClick={() => setRepoSelected([])} disabled={repoLoading || repoSelected.length === 0}>{t('取消全选')}</button>
                      <button type="button" onClick={() => setRepoPickerOpen(false)} disabled={repoLoading}>{t('关闭')}</button>
                    </div>
                  </div>
                  <div className="batch-repo-picker-list">
                    {repoLoading ? (
                      <div className="batch-empty">{t('正在读取脚本库…')}</div>
                    ) : repoFiles.length === 0 ? (
                      <div className="batch-empty">{t('脚本库中暂无当前平台的 YAML 用例，请先在顶栏「脚本库」中配置并同步仓库')}</div>
                    ) : repoFiles.map((file) => {
                      const checked = repoSelected.includes(file.relativePath);
                      return (
                        <label key={file.relativePath} className={`batch-repo-picker-item ${checked ? 'selected' : ''}`}>
                          <input
                            type="checkbox"
                            checked={checked}
                            onChange={() => setRepoSelected((old) => checked ? old.filter((p) => p !== file.relativePath) : [...old, file.relativePath])}
                          />
                          <span>
                            <b>{file.relativePath}</b>
                            <small>{file.name} · {t('{count} 步', { count: file.stepCount })}</small>
                          </span>
                        </label>
                      );
                    })}
                  </div>
                  <div className="batch-repo-picker-foot">
                    <button type="button" className="primary" onClick={() => void confirmRepoImport()} disabled={repoLoading || repoSelected.length === 0}>
                      <Plus />{t('导入所选 ({count})', { count: repoSelected.length })}
                    </button>
                  </div>
                </div>
              )}
              <div className="batch-case-list">
                {cases.length === 0 ? (
                  <div className="batch-empty">{t('尚未导入 YAML 用例，点击「导入 YAML」可一次多选多个文件')}</div>
                ) : cases.map((item, index) => {
                  const mismatch = item.script.platform !== platform;
                  return (
                    <div key={item.id} className={`batch-case-item ${mismatch ? 'mismatch' : ''}`}>
                      <input
                        type="checkbox"
                        checked={item.enabled}
                        disabled={active}
                        onChange={(event) => setCases((old) => old.map((c) => (c.id === item.id ? { ...c, enabled: event.target.checked } : c)))}
                      />
                      <span className="batch-case-seq">{String(index + 1).padStart(2, '0')}</span>
                      <div className="batch-case-meta">
                        <b>{item.fileName}</b>
                        <small>{item.script.name} · {item.script.platform.toUpperCase()} · {t('{count} 步', { count: item.script.steps.length })}</small>
                        {mismatch && <em className="batch-mismatch-tag">{t('平台不匹配')}</em>}
                      </div>
                      <div className="batch-case-ops">
                        <button type="button" className="danger" disabled={active} onClick={() => setCases((old) => old.filter((c) => c.id !== item.id))} title={t('移除')}><Trash2 />{t('移除')}</button>
                      </div>
                    </div>
                  );
                })}
              </div>
              <p className="batch-hint">{t('同一设备上严格按文件名自然顺序从小到大执行（如 1、2…9、10、11 或 a、b、c）。')}</p>
            </section>

            {/* 3. 设备选择 */}
            <section className="batch-card">
              <div className="batch-card-head">
                <b>{t('执行设备 ({selected}/{total})', { selected: selectedDevices.length, total: onlinePlatformDevices.length })}</b>
                <div className="batch-card-actions">
                  <button type="button" onClick={selectAllOnlineDevices} disabled={active || onlinePlatformDevices.length === 0}>{t('全选在线')}</button>
                  <button type="button" onClick={() => setSelectedDeviceIds([])} disabled={active || selectedDeviceIds.length === 0}>{t('清空')}</button>
                  <button type="button" onClick={() => void discoverDevices()} disabled={discovering}>
                    <RefreshCw className={discovering ? 'spin' : ''} />{t('刷新设备')}
                  </button>
                </div>
              </div>
              <div className="batch-device-selector">
                {platformDevices.length === 0 ? (
                  <div className="batch-empty">{t('当前平台未发现设备，请连接手机或启动模拟器后刷新')}</div>
                ) : platformDevices.map((device) => {
                  const online = device.status === 'device';
                  const checked = selectedDeviceIds.includes(device.id);
                  return (
                    <label key={device.id} className={`batch-device-opt ${checked ? 'selected' : ''} ${online ? '' : 'disabled'}`}>
                      <input
                        type="checkbox"
                        checked={checked}
                        disabled={active || !online}
                        onChange={() => toggleDeviceSelection(device.id)}
                      />
                      <Smartphone />
                      <span className="batch-device-info">
                        <b>{device.name}</b>
                        <small>{device.id}</small>
                      </span>
                      <em className={online ? 'online' : 'offline'}>{online ? t('在线') : device.simulator ? t('未启动') : device.status}</em>
                    </label>
                  );
                })}
              </div>
            </section>

            {/* 4. 统一初始页面口径设置 */}
            <details className="batch-card batch-details" open>
              <summary>
                <ChevronRight className="chevron" />
                <Settings2 />
                <b>{t('统一初始页面设置（每条用例前自动执行）')}</b>
              </summary>
              <div className="batch-details-body">
                <label>
                  {t('初始页复位方式')}
                  <select
                    value={initialPage.strategy}
                    disabled={active}
                    onChange={(event) => setInitialPage((old) => ({ ...old, strategy: event.target.value as InitialPageStrategy }))}
                  >
                    <option value="restart_app">{t('重启目标应用到首页（推荐默认）')}</option>
                    <option value="deep_link">{t('DeepLink / URL Scheme 直达初始页')}</option>
                    <option value="setup_script">{t('执行统一前置脚本（Setup YAML）')}</option>
                    <option value="none">{t('仅拉起应用前台（不重置页面）')}</option>
                  </select>
                </label>

                {platform === 'android' ? (
                  <div className="batch-row-split">
                    <label>
                      APP PACKAGE
                      <input
                        value={initialPage.packageName ?? ''}
                        disabled={active}
                        placeholder={t('留空则读取用例 YAML 配置')}
                        onChange={(event) => setInitialPage((old) => ({ ...old, packageName: event.target.value }))}
                      />
                    </label>
                    <label>
                      APP ACTIVITY
                      <input
                        value={initialPage.activity ?? ''}
                        disabled={active}
                        placeholder={t('留空自动启动主入口')}
                        onChange={(event) => setInitialPage((old) => ({ ...old, activity: event.target.value }))}
                      />
                    </label>
                  </div>
                ) : (
                  <label>
                    BUNDLE ID
                    <input
                      value={initialPage.bundleId ?? ''}
                      disabled={active}
                      placeholder={t('留空则读取用例 YAML 配置')}
                      onChange={(event) => setInitialPage((old) => ({ ...old, bundleId: event.target.value }))}
                    />
                  </label>
                )}

                {initialPage.strategy === 'deep_link' && (
                  <label>
                    {t('DeepLink 地址')}
                    <input
                      value={initialPage.deepLinkUrl ?? ''}
                      disabled={active}
                      placeholder="myapp://home"
                      onChange={(event) => setInitialPage((old) => ({ ...old, deepLinkUrl: event.target.value }))}
                    />
                  </label>
                )}

                {initialPage.strategy === 'setup_script' && (
                  <div className="batch-setup-row">
                    <span>{initialPage.setupScript ? t('已加载：{name}', { name: initialPage.setupScriptName || initialPage.setupScript.name }) : t('未加载前置 YAML')}</span>
                    <button type="button" disabled={active} onClick={() => void importSetupYaml()}>
                      <FolderOpen />{t('选择前置 YAML')}
                    </button>
                  </div>
                )}

                {platform === 'android' && initialPage.strategy === 'restart_app' && (
                  <label className="switch batch-switch">
                    <input
                      type="checkbox"
                      checked={Boolean(initialPage.clearData)}
                      disabled={active}
                      onChange={(event) => setInitialPage((old) => ({ ...old, clearData: event.target.checked }))}
                    />
                    {t('重启前清除应用数据（pm clear，仅 Android）')}
                  </label>
                )}

                <div className="batch-row-split">
                  <label>
                    {t('复位后等待（毫秒）')}
                    <input
                      type="number"
                      min={0}
                      max={60000}
                      step={500}
                      disabled={active}
                      value={initialPage.waitMs}
                      onChange={(event) => setInitialPage((old) => ({ ...old, waitMs: Number(event.target.value) || 0 }))}
                    />
                  </label>
                  <label>
                    {t('首页就绪锚点（可选策略）')}
                    <select
                      value={initialPage.readyLocator?.strategy ?? ''}
                      disabled={active}
                      onChange={(event) => {
                        const strategy = event.target.value as LocatorStrategy | '';
                        setInitialPage((old) => ({
                          ...old,
                          readyLocator: strategy ? { strategy, value: old.readyLocator?.value ?? '' } : undefined,
                        }));
                      }}
                    >
                      <option value="">{t('不校验锚点控件')}</option>
                      {LOCATOR_STRATEGIES.map((s) => <option key={s} value={s}>{s}</option>)}
                    </select>
                  </label>
                </div>

                {initialPage.readyLocator && (
                  <label>
                    {t('首页就绪锚点定位值')}
                    <input
                      value={initialPage.readyLocator.value}
                      disabled={active}
                      placeholder={t('例如首页底部 Tab 或标题控件定位值')}
                      onChange={(event) => setInitialPage((old) => ({
                        ...old,
                        readyLocator: old.readyLocator ? { ...old.readyLocator, value: event.target.value } : undefined,
                      }))}
                    />
                  </label>
                )}

                <label className="switch batch-switch">
                  <input
                    type="checkbox"
                    checked={initialPage.forceRestartOnPreviousFailure}
                    disabled={active}
                    onChange={(event) => setInitialPage((old) => ({ ...old, forceRestartOnPreviousFailure: event.target.checked }))}
                  />
                  {t('上一条用例失败时强制重启应用兜底')}
                </label>
              </div>
            </details>

            {/* 5. 报告落盘与第三方接口上报配置 */}
            <details className="batch-card batch-details" open>
              <summary>
                <ChevronRight className="chevron" />
                <CloudUpload />
                <b>{t('报告保存目录与第三方 API 上报')}</b>
              </summary>
              <div className="batch-details-body">
                <label>
                  {t('本地报告根目录（支持自定义路径，留空使用默认目录）')}
                  <div className="batch-dir-row">
                    <input
                      value={reportDir}
                      disabled={active}
                      placeholder={status?.reportDir || 'reports'}
                      onChange={(event) => setReportDir(event.target.value)}
                    />
                    <button type="button" disabled={active} onClick={() => void pickReportFolder()}>
                      <FolderOpen />{t('选择目录')}
                    </button>
                    {reportDir.trim() && (
                      <button type="button" disabled={active} onClick={() => setReportDir('')}>
                        {t('恢复默认')}
                      </button>
                    )}
                  </div>
                </label>
                <label className="switch batch-switch">
                  <input
                    type="checkbox"
                    checked={webhook.enabled}
                    disabled={active}
                    onChange={(event) => setWebhook((old) => ({ ...old, enabled: event.target.checked }))}
                  />
                  {t('开启单条完成自动推送到第三方 API（与本地保存互不干扰）')}
                </label>

                {webhook.enabled && (
                  <>
                    <div className="batch-row-split">
                      <label>
                        {t('请求方法')}
                        <select
                          value={webhook.method}
                          disabled={active}
                          onChange={(event) => setWebhook((old) => ({ ...old, method: event.target.value === 'PUT' ? 'PUT' : 'POST' }))}
                        >
                          <option value="POST">POST</option>
                          <option value="PUT">PUT</option>
                        </select>
                      </label>
                      <label>
                        {t('重试次数')}
                        <input
                          type="number"
                          min={0}
                          max={5}
                          disabled={active}
                          value={webhook.retries}
                          onChange={(event) => setWebhook((old) => ({ ...old, retries: Math.max(0, Math.min(5, Number(event.target.value) || 0)) }))}
                        />
                      </label>
                    </div>
                    <label>
                      {t('上报接口 URL')}
                      <input
                        value={webhook.url}
                        disabled={active}
                        placeholder="https://qa-platform.example.com/api/echobench/report"
                        onChange={(event) => setWebhook((old) => ({ ...old, url: event.target.value }))}
                      />
                    </label>
                    <label>
                      {t('请求超时（毫秒）')}
                      <input
                        type="number"
                        min={1000}
                        max={120000}
                        step={1000}
                        disabled={active}
                        value={webhook.timeoutMs}
                        onChange={(event) => setWebhook((old) => ({ ...old, timeoutMs: Number(event.target.value) || 10000 }))}
                      />
                    </label>

                    <div className="batch-kv-block">
                      <div className="batch-kv-head">
                        <span>{t('自定义请求头（Headers）')}</span>
                        <button
                          type="button"
                          disabled={active}
                          onClick={() => setWebhook((old) => ({ ...old, headers: [...old.headers, { key: '', value: '' }] }))}
                        ><Plus />{t('添加请求头')}</button>
                      </div>
                      {webhook.headers.map((header, idx) => (
                        <div key={idx} className="batch-kv-row">
                          <input
                            placeholder="Authorization"
                            disabled={active}
                            value={header.key}
                            onChange={(e) => setWebhook((old) => ({ ...old, headers: old.headers.map((h, i) => (i === idx ? { ...h, key: e.target.value } : h)) }))}
                          />
                          <input
                            placeholder="Bearer xxx"
                            disabled={active}
                            value={header.value}
                            onChange={(e) => setWebhook((old) => ({ ...old, headers: old.headers.map((h, i) => (i === idx ? { ...h, value: e.target.value } : h)) }))}
                          />
                          <button
                            type="button"
                            className="danger"
                            disabled={active}
                            onClick={() => setWebhook((old) => ({ ...old, headers: old.headers.filter((_, i) => i !== idx) }))}
                          ><Trash2 />{t('删除')}</button>
                        </div>
                      ))}
                    </div>

                    <div className="batch-kv-block">
                      <div className="batch-kv-head">
                        <span>{t('附加业务字段（meta，留空将自动填充对应运行时值，可自由删减）')}</span>
                        <button
                          type="button"
                          disabled={active}
                          onClick={() => setMetaEntries((old) => [...old, { key: '', value: '' }])}
                        ><Plus />{t('添加字段')}</button>
                      </div>
                      {metaEntries.map((entry, idx) => (
                        <div key={idx} className="batch-kv-row">
                          <input
                            placeholder="packageId / platform / batchId / batchName"
                            disabled={active}
                            value={entry.key}
                            onChange={(e) => setMetaEntries((old) => old.map((m, i) => (i === idx ? { ...m, key: e.target.value } : m)))}
                          />
                          <input
                            placeholder={
                              entry.key === 'packageId' ? t('留空自动填应用包 ID')
                                : entry.key === 'platform' ? t('留空自动填平台类型')
                                  : entry.key === 'batchId' ? t('留空自动填批次 ID')
                                    : entry.key === 'batchName' ? t('例如：每日回归批次')
                                      : t('字段值')
                            }
                            disabled={active}
                            value={entry.value}
                            onChange={(e) => setMetaEntries((old) => old.map((m, i) => (i === idx ? { ...m, value: e.target.value } : m)))}
                          />
                          <button
                            type="button"
                            className="danger"
                            disabled={active}
                            onClick={() => setMetaEntries((old) => old.filter((_, i) => i !== idx))}
                          ><Trash2 />{t('删除')}</button>
                        </div>
                      ))}
                    </div>

                    <div className="batch-webhook-test">
                      <button type="button" onClick={() => void testWebhookConnection()} disabled={testingWebhook || !webhook.url.trim()}>
                        <Send />{testingWebhook ? t('测试中…') : t('测试接口连接')}
                      </button>
                      {webhookNotice && <span className="batch-ok-text">{webhookNotice}</span>}
                      {webhookError && <span className="batch-err-text">{webhookError}</span>}
                    </div>
                  </>
                )}
              </div>
            </details>
          </aside>

          {/* 右侧执行看板 */}
          <section className="batch-board-pane">
            {/* 批次总进度 */}
            <div className="batch-summary-bar">
              <div className="batch-summary-stats">
                <div><span>{t('总任务')}</span><b>{status?.totalTasks ?? 0}</b></div>
                <div><span>{t('已完成')}</span><b>{status?.completedTasks ?? 0}</b></div>
                <div className="ok"><span>{t('通过')}</span><b>{status?.passedTasks ?? 0}</b></div>
                <div className="fail"><span>{t('失败')}</span><b>{status?.failedTasks ?? 0}</b></div>
                <div><span>{t('进度')}</span><b>{progressPct}%</b></div>
              </div>
              <div className="batch-progress-track">
                <i style={{ width: `${progressPct}%` }} />
              </div>
              {status?.summaryPath && (
                <div className="batch-summary-path">
                  <span>{t('汇总报告路径')}：</span>
                  <code>{status.summaryPath}</code>
                </div>
              )}
            </div>

            {/* 设备并行看板 */}
            <div className="batch-section-title">
              <b>{t('设备执行状态（每设备严格单用例串行）')}</b>
            </div>
            <div className="batch-device-grid">
              {(status?.devices.length ?? 0) === 0 ? (
                <div className="batch-empty-board">{t('在左侧选择平台、导入 YAML 用例并勾选在线设备，点击「开始批量回放」')}</div>
              ) : status!.devices.map((device) => (
                <div key={device.deviceId} className={`batch-device-card phase-${device.phase}`}>
                  <div className="batch-device-card-head">
                    <div>
                      <b>{device.name}</b>
                      <small>{device.deviceId}{device.width > 0 ? ` · ${device.width}×${device.height}` : ''}</small>
                    </div>
                    <span className={`batch-phase-pill ${device.phase}`}>{t(phaseText[device.phase])}</span>
                  </div>
                  <div className="batch-device-card-body">
                    <div className="batch-device-current">
                      <span>{device.currentCaseTitle ? t('当前用例：{title}', { title: device.currentCaseTitle }) : t('当前无运行中用例')}</span>
                      {device.currentStepDescription && (
                        <small>
                          {device.currentStepIndex ?? 0}/{device.currentStepTotal ?? 0} · {device.currentStepDescription}
                        </small>
                      )}
                    </div>
                    {device.error && <p className="batch-device-err">{device.error}</p>}
                    <div className="batch-device-counts">
                      <span>{t('完成 {done}{total}', { done: device.completedCount, total: device.totalAssigned ? ` / ${device.totalAssigned}` : '' })}</span>
                      <span className="ok">{t('通过 {count}', { count: device.passedCount })}</span>
                      <span className="fail">{t('失败 {count}', { count: device.failedCount })}</span>
                    </div>
                    {active && device.live && device.phase !== 'idle' && device.phase !== 'connecting' && device.phase !== 'failed' ? (
                      <BatchDeviceLiveView deviceId={device.deviceId} platform={device.platform} name={device.name} />
                    ) : shots[device.deviceId] ? (
                      <div className="batch-shot-preview">
                        <img src={`data:image/png;base64,${shots[device.deviceId]}`} alt={device.name} />
                      </div>
                    ) : null}
                  </div>
                  <div className="batch-device-card-actions">
                    <button type="button" onClick={() => void captureDeviceShot(device.deviceId)} disabled={!active}>
                      <Camera />{t('抓拍一帧')}
                    </button>
                    <button type="button" onClick={() => void toggleDeviceLive(device.deviceId, !device.live)} disabled={!active}>
                      {device.live ? <VideoOff /> : <Video />}
                      {device.live ? t('关闭实时流') : t('开启实时流')}
                    </button>
                  </div>
                </div>
              ))}
            </div>

            {/* 流式单条结果列表 */}
            <div className="batch-section-title">
              <b>{t('单条执行报告（执行结束 1 条即刻保存并上报）')}</b>
            </div>
            <div className="batch-records-list">
              {(status?.records.length ?? 0) === 0 ? (
                <div className="batch-empty-board">{t('用例执行完成后，单条结果、本地保存状态与接口上报状态将实时出现在这里')}</div>
              ) : [...status!.records].reverse().map((record) => {
                const { report, delivery } = record;
                const expanded = expandedExecId === report.executionId;
                return (
                  <BatchRecordRow
                    key={report.executionId}
                    record={record}
                    expanded={expanded}
                    busy={Boolean(busy)}
                    onToggle={() => setExpandedExecId(expanded ? null : report.executionId)}
                    onRetryPush={() => void retryPush(report.executionId)}
                    onDownload={() => downloadJson(report, `${report.executionId}-${report.title}.json`)}
                  />
                );
              })}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}

function BatchDeviceLiveView({ deviceId, platform, name }: { deviceId: string; platform: Platform; name: string }) {
  const { t } = useI18n();
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [streamStatus, setStreamStatus] = useState<VideoStreamStatus>('loading');
  const [fallbackShot, setFallbackShot] = useState<string | null>(null);
  const [fallbackMode, setFallbackMode] = useState(false);
  const src = `/api/batch/video?deviceId=${encodeURIComponent(deviceId)}`;
  // 仅在切换设备或平台时刷新防缓存时间戳，避免进度状态推送重渲染时反复重建 MJPEG 连接。
  const streamNonce = useMemo(() => Date.now(), [deviceId, platform]);

  useEffect(() => {
    if (platform !== 'android') {
      setStreamStatus('loading');
      setFallbackMode(false);
      return;
    }
    let disposed = false;
    setStreamStatus('loading');
    setFallbackMode(false);
    const handle = startAndroidVideoStream({
      src,
      nonce: streamNonce,
      clientId: `${BATCH_STREAM_CLIENT_ID}-${deviceId}`,
      onFrame: (frame) => {
        if (disposed) { frame.close(); return; }
        const canvas = canvasRef.current;
        if (canvas) {
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth;
            canvas.height = frame.displayHeight;
          }
          const ctx = canvas.getContext('2d');
          if (ctx) ctx.drawImage(frame as unknown as CanvasImageSource, 0, 0, canvas.width, canvas.height);
        }
        frame.close();
        setStreamStatus('playing');
      },
      onStatus: (next) => { if (!disposed) setStreamStatus(next); },
      onError: () => undefined,
      onFallbackNeeded: () => { if (!disposed) setFallbackMode(true); },
    });
    return () => {
      disposed = true;
      handle.dispose();
    };
  }, [deviceId, platform, src, streamNonce]);

  useEffect(() => {
    if (!fallbackMode || platform !== 'android') return;
    let cancelled = false;
    const tick = async () => {
      try {
        const shot = await window.studio.batchScreenshot(deviceId);
        if (!cancelled) {
          setFallbackShot(shot);
          setStreamStatus('playing');
        }
      } catch { /* 截图兜底失败等待下次轮询。 */ }
    };
    void tick();
    const timer = window.setInterval(() => void tick(), 1200);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [fallbackMode, platform, deviceId]);

  if (platform === 'ios') {
    return (
      <div className="batch-live-preview">
        <img
          src={`${src}&v=${streamNonce}`}
          alt={name}
          draggable={false}
          onLoad={() => setStreamStatus('playing')}
          onError={() => setStreamStatus('failed')}
        />
        {streamStatus !== 'playing' && (
          <span className="batch-live-badge">{streamStatus === 'failed' ? t('实时流连接失败') : t('正在连接实时流…')}</span>
        )}
      </div>
    );
  }

  return (
    <div className="batch-live-preview">
      {fallbackMode && fallbackShot ? (
        <img src={`data:image/png;base64,${fallbackShot}`} alt={name} draggable={false} />
      ) : (
        <canvas ref={canvasRef} />
      )}
      {streamStatus !== 'playing' && (
        <span className="batch-live-badge">{streamStatus === 'failed' ? t('实时流连接失败') : t('正在连接实时流…')}</span>
      )}
    </div>
  );
}

function BatchRecordRow({
  record,
  expanded,
  busy,
  onToggle,
  onRetryPush,
  onDownload,
}: {
  record: BatchCaseExecutionRecord;
  expanded: boolean;
  busy: boolean;
  onToggle: () => void;
  onRetryPush: () => void;
  onDownload: () => void;
}) {
  const { t } = useI18n();
  const { report, delivery } = record;
  return (
    <div className={`batch-record ${report.status}`}>
      <div className="batch-record-main">
        <button type="button" className="batch-record-toggle" onClick={onToggle}>
          {expanded ? <ChevronDown /> : <ChevronRight />}
          <span className={`batch-status-dot ${report.status}`} />
          <div className="batch-record-title">
            <b>{report.title}</b>
            <small>{report.device.name} ({report.device.deviceId}) · {formatDuration(report.durationMs)}</small>
          </div>
        </button>
        <div className="batch-record-badges">
          <span className={`batch-pill ${report.status}`}>{report.status === 'passed' ? t('通过') : t('失败')}</span>
          <span className={`batch-pill delivery-${delivery.saveStatus}`} title={delivery.savePath || delivery.saveError}>
            {t('保存：{state}', { state: t(deliveryText[delivery.saveStatus]) })}
          </span>
          <span className={`batch-pill delivery-${delivery.pushStatus}`} title={delivery.pushError || delivery.pushedAt}>
            {t('上报：{state}', { state: t(deliveryText[delivery.pushStatus]) })}
          </span>
          {delivery.pushStatus === 'failed' && (
            <button type="button" disabled={busy} onClick={onRetryPush}>
              <RefreshCw />{t('重试上报')}
            </button>
          )}
          <button type="button" onClick={onDownload}>
            <Download />{t('下载 JSON')}
          </button>
        </div>
      </div>
      {report.error && <div className="batch-record-error">{report.error}</div>}
      {expanded && <BatchRecordSteps report={report} deliveryPath={delivery.savePath} pushError={delivery.pushError} />}
    </div>
  );
}

function BatchRecordSteps({
  report,
  deliveryPath,
  pushError,
}: {
  report: BatchCaseReport;
  deliveryPath?: string;
  pushError?: string;
}) {
  const { t } = useI18n();
  return (
    <div className="batch-record-detail">
      <div className="batch-record-meta">
        <span>{t('初始页复位')}：{report.initialPage.strategy} · {report.initialPage.status} ({formatDuration(report.initialPage.durationMs)}){report.initialPage.message ? ` · ${report.initialPage.message}` : ''}</span>
        {deliveryPath && <span>{t('落盘文件')}：<code>{deliveryPath}</code></span>}
        {pushError && <span className="batch-err-text">{t('上报错误')}：{pushError}</span>}
      </div>
      <div className="batch-steps-table">
        {report.steps.map((step) => (
          <div key={step.index} className={`batch-step-row ${step.status}`}>
            <span className="idx">#{step.index}</span>
            <span className="desc">{step.description}</span>
            <span className="target">{step.target || step.action}</span>
            <span className="dur">{formatDuration(step.durationMs)}</span>
            <span className={`st ${step.status}`}>{step.status}</span>
            {step.message && <span className="msg">{step.message}</span>}
          </div>
        ))}
      </div>
    </div>
  );
}
