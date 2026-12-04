import { useEffect, useMemo, useState } from 'react';
import {
  CloudDownload,
  CloudUpload,
  FolderGit2,
  FolderOpen,
  GitBranch,
  RefreshCw,
  Save,
  Search,
  Trash2,
} from 'lucide-react';
import { useI18n } from './i18n';
import { errorText } from './messages';
import type {
  Platform,
  ProjectScript,
  ScriptRepoConfig,
  ScriptRepoFile,
  ScriptRepoStatus,
} from './types';

export interface ScriptRepoModalProps {
  open: boolean;
  currentScript: ProjectScript | null;
  currentRepoPath: string | null;
  onClose: () => void;
  onLoadScript: (script: ProjectScript, relativePath: string) => void;
  onSavedToRepo: (relativePath: string) => void;
}

function suggestRelativePath(script: ProjectScript | null, currentRepoPath: string | null): string {
  if (currentRepoPath) return currentRepoPath;
  if (!script) return '';
  const safeName = (script.name || 'case')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '-')
    .replace(/\s+/g, '-') || 'case';
  return `${script.platform}/${safeName}.yaml`;
}

export function ScriptRepoModal({
  open,
  currentScript,
  currentRepoPath,
  onClose,
  onLoadScript,
  onSavedToRepo,
}: ScriptRepoModalProps) {
  const { locale, t } = useI18n();
  const [config, setConfig] = useState<ScriptRepoConfig>({
    remoteUrl: '',
    branch: '',
    localDir: '',
    authorName: '',
    authorEmail: '',
  });
  const [status, setStatus] = useState<ScriptRepoStatus | null>(null);
  const [files, setFiles] = useState<ScriptRepoFile[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const [platformFilter, setPlatformFilter] = useState<'all' | Platform>('all');
  const [query, setQuery] = useState('');
  const [savePath, setSavePath] = useState('');
  const [stripPrivateDevice, setStripPrivateDevice] = useState(false);
  const [commitMessage, setCommitMessage] = useState('');

  const refreshAll = async () => {
    setBusy(t('正在读取脚本库…'));
    setError(null);
    try {
      const [cfg, tree] = await Promise.all([
        window.studio.repoConfig(),
        window.studio.repoTree(),
      ]);
      setConfig(cfg);
      setStatus(tree.status);
      setFiles(tree.files);
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setBusy(null);
    }
  };

  useEffect(() => {
    if (!open) return;
    setNotice(null);
    setError(null);
    setSavePath(suggestRelativePath(currentScript, currentRepoPath));
    void refreshAll();
  }, [open, currentRepoPath]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, busy, onClose]);

  const filteredFiles = useMemo(() => {
    const q = query.trim().toLowerCase();
    return files.filter((item) => {
      if (platformFilter !== 'all' && item.platform !== platformFilter) return false;
      if (!q) return true;
      return item.relativePath.toLowerCase().includes(q)
        || item.name.toLowerCase().includes(q)
        || (item.appId?.toLowerCase().includes(q) ?? false);
    });
  }, [files, platformFilter, query]);

  if (!open) return null;

  const pickLocalDir = async () => {
    setError(null);
    try {
      const picked = await window.studio.repoPickDir(config.localDir || undefined);
      if (!picked.cancelled && picked.path) {
        setConfig((old) => ({ ...old, localDir: picked.path! }));
      }
    } catch (cause) {
      setError(errorText(locale, cause));
    }
  };

  const connectRepo = async () => {
    setBusy(t('正在连接/克隆 Git 仓库…'));
    setError(null);
    setNotice(null);
    try {
      const result = await window.studio.repoInit(config);
      setStatus(result.status);
      setNotice(result.message);
      const tree = await window.studio.repoTree();
      setStatus(tree.status);
      setFiles(tree.files);
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setBusy(null);
    }
  };

  const pullLatest = async () => {
    setBusy(t('正在拉取最新脚本…'));
    setError(null);
    setNotice(null);
    try {
      const result = await window.studio.repoPull();
      setNotice(result.message);
      const tree = await window.studio.repoTree();
      setStatus(tree.status);
      setFiles(tree.files);
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setBusy(null);
    }
  };

  const pushChanges = async () => {
    setBusy(t('正在提交并推送…'));
    setError(null);
    setNotice(null);
    try {
      const result = await window.studio.repoPush(commitMessage);
      setNotice(result.message);
      setCommitMessage('');
      const tree = await window.studio.repoTree();
      setStatus(tree.status);
      setFiles(tree.files);
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setBusy(null);
    }
  };

  const saveCurrentToRepo = async () => {
    if (!currentScript || currentScript.steps.length === 0) {
      setError(t('当前工作台没有可保存的步骤'));
      return;
    }
    if (!savePath.trim()) {
      setError(t('请填写仓库内的脚本保存路径'));
      return;
    }
    setBusy(t('正在保存到脚本库…'));
    setError(null);
    setNotice(null);
    try {
      const saved = await window.studio.repoSaveFile({
        relativePath: savePath.trim(),
        script: currentScript,
        stripPrivateDevice,
      });
      setSavePath(saved.relativePath);
      onSavedToRepo(saved.relativePath);
      setNotice(t('已保存到脚本库：{path}', { path: saved.relativePath }));
      const tree = await window.studio.repoTree();
      setStatus(tree.status);
      setFiles(tree.files);
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setBusy(null);
    }
  };

  const loadFromRepo = async (relativePath: string) => {
    setBusy(t('正在载入脚本…'));
    setError(null);
    try {
      const loaded = await window.studio.repoReadFile(relativePath);
      onLoadScript(loaded.script, loaded.relativePath);
      onClose();
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setBusy(null);
    }
  };

  const deleteFromRepo = async (relativePath: string) => {
    if (!window.confirm(t('确认从本地脚本库删除「{path}」吗？（提交推送后将同步到远端）', { path: relativePath }))) return;
    setBusy(t('正在删除脚本…'));
    setError(null);
    setNotice(null);
    try {
      await window.studio.repoDeleteFile(relativePath);
      setNotice(t('已删除脚本：{path}', { path: relativePath }));
      const tree = await window.studio.repoTree();
      setStatus(tree.status);
      setFiles(tree.files);
    } catch (cause) {
      setError(errorText(locale, cause));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="repo-backdrop" onMouseDown={() => !busy && onClose()}>
      <div className="repo-shell" onMouseDown={(e) => e.stopPropagation()}>
        <header className="repo-head">
          <div className="repo-head-title">
            <FolderGit2 />
            <div>
              <b>{t('统一脚本库（Git 仓库）')}</b>
              <small>
                {status?.isGitRepo
                  ? t('分支：{branch} · 共 {count} 份 YAML · 待提交 {changed} 项', {
                    branch: status.branch || 'main',
                    count: files.length,
                    changed: status.changedFiles.length,
                  })
                  : t('配置团队 Git 仓库地址，实现多人共享脚本、版本管理与批量回放一键导入')}
              </small>
            </div>
          </div>
          <div className="repo-head-actions">
            <button type="button" onClick={() => void refreshAll()} disabled={Boolean(busy)}>
              <RefreshCw className={busy ? 'spin' : ''} />{t('刷新')}
            </button>
            <button type="button" onClick={onClose} disabled={Boolean(busy)}>{t('关闭')}</button>
          </div>
        </header>

        {error && <div className="batch-banner error">{error}</div>}
        {notice && <div className="batch-banner info">{notice}</div>}

        <div className="repo-body">
          {/* 左侧：Git 仓库配置与同步 */}
          <aside className="repo-config-pane">
            <div className="batch-card">
              <div className="batch-card-head">
                <b>{t('1. Git 仓库配置')}</b>
                {status?.gitAvailable
                  ? <span className="repo-badge ok">{t('Git 已就绪')}</span>
                  : <span className="repo-badge fail">{t('未检测到 Git')}</span>}
              </div>

              <label className="batch-field">
                <span>{t('Git 仓库地址（支持任意 HTTPS / SSH 地址）')}</span>
                <input
                  value={config.remoteUrl}
                  onChange={(e) => setConfig((old) => ({ ...old, remoteUrl: e.target.value }))}
                  placeholder="https://git.company.com/qa/cases.git / git@..."
                  spellCheck={false}
                />
              </label>

              <label className="batch-field">
                <span>{t('目标分支（留空使用仓库默认分支）')}</span>
                <input
                  value={config.branch}
                  onChange={(e) => setConfig((old) => ({ ...old, branch: e.target.value }))}
                  placeholder="main"
                  spellCheck={false}
                />
              </label>

              <div className="batch-field">
                <span>{t('本地同步目录')}</span>
                <div className="batch-dir-row">
                  <input
                    value={config.localDir}
                    onChange={(e) => setConfig((old) => ({ ...old, localDir: e.target.value }))}
                    placeholder={t('默认保存在应用数据目录')}
                    spellCheck={false}
                  />
                  <button type="button" onClick={() => void pickLocalDir()} disabled={Boolean(busy)}>
                    <FolderOpen />{t('选择目录')}
                  </button>
                </div>
              </div>

              <div className="batch-grid-2">
                <label className="batch-field">
                  <span>{t('提交者姓名（可选）')}</span>
                  <input
                    value={config.authorName ?? ''}
                    onChange={(e) => setConfig((old) => ({ ...old, authorName: e.target.value }))}
                    placeholder="QA Name"
                  />
                </label>
                <label className="batch-field">
                  <span>{t('提交者邮箱（可选）')}</span>
                  <input
                    value={config.authorEmail ?? ''}
                    onChange={(e) => setConfig((old) => ({ ...old, authorEmail: e.target.value }))}
                    placeholder="qa@company.com"
                  />
                </label>
              </div>

              <div className="repo-sync-actions">
                <button type="button" className="primary" onClick={() => void connectRepo()} disabled={Boolean(busy)}>
                  <GitBranch />{status?.isGitRepo ? t('更新配置并同步') : t('连接 / 克隆仓库')}
                </button>
                <button type="button" onClick={() => void pullLatest()} disabled={Boolean(busy) || !status?.isGitRepo}>
                  <CloudDownload />{t('拉取最新')}
                </button>
              </div>
              {status?.lastCommit && <small className="repo-last-commit">{t('最近提交：{commit}', { commit: status.lastCommit })}</small>}
            </div>

            <div className="batch-card">
              <div className="batch-card-head">
                <b>{t('2. 保存当前工作台脚本到仓库')}</b>
                <small>{t('当前 {count} 步', { count: currentScript?.steps.length ?? 0 })}</small>
              </div>
              <label className="batch-field">
                <span>{t('仓库内相对路径（推荐：平台/模块/序号-用例名.yaml）')}</span>
                <input
                  value={savePath}
                  onChange={(e) => setSavePath(e.target.value)}
                  placeholder="android/01-auth/01-登录成功.yaml"
                  spellCheck={false}
                />
              </label>
              <label className="batch-check">
                <input
                  type="checkbox"
                  checked={stripPrivateDevice}
                  onChange={(e) => setStripPrivateDevice(e.target.checked)}
                />
                <span>{t('移除录制设备 UDID（默认保留以便溯源，回放始终以当前连接设备为准）')}</span>
              </label>
              <button
                type="button"
                className="primary"
                onClick={() => void saveCurrentToRepo()}
                disabled={Boolean(busy) || !status?.initialized || !currentScript || currentScript.steps.length === 0}
              >
                <Save />{t('保存到脚本库')}
              </button>
            </div>

            <div className="batch-card">
              <div className="batch-card-head">
                <b>{t('3. 提交并推送给团队')}</b>
                <span className={`repo-badge ${status?.hasChanges ? 'warn' : 'ok'}`}>
                  {status?.hasChanges ? t('待提交 {count} 项', { count: status.changedFiles.length }) : t('工作区干净')}
                </span>
              </div>
              <label className="batch-field">
                <span>{t('提交说明')}</span>
                <input
                  value={commitMessage}
                  onChange={(e) => setCommitMessage(e.target.value)}
                  placeholder={t('例如：新增登录与下单回归用例')}
                />
              </label>
              <button
                type="button"
                className="primary"
                onClick={() => void pushChanges()}
                disabled={Boolean(busy) || !status?.isGitRepo}
              >
                <CloudUpload />{t('提交并推送')}
              </button>
            </div>
          </aside>

          {/* 右侧：脚本目录列表 */}
          <section className="repo-list-pane">
            <div className="repo-filter-bar">
              <div className="repo-search-box">
                <Search />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={t('搜索脚本路径、用例名或包名…')}
                />
              </div>
              <div className="batch-segmented">
                <button type="button" className={platformFilter === 'all' ? 'active' : ''} onClick={() => setPlatformFilter('all')}>{t('全部')}</button>
                <button type="button" className={platformFilter === 'android' ? 'active' : ''} onClick={() => setPlatformFilter('android')}>Android</button>
                <button type="button" className={platformFilter === 'ios' ? 'active' : ''} onClick={() => setPlatformFilter('ios')}>iOS</button>
              </div>
            </div>

            <div className="repo-file-list">
              {!status?.initialized ? (
                <div className="batch-empty-board">{t('请在左侧填写团队 Git 仓库地址并点击「连接 / 克隆仓库」')}</div>
              ) : filteredFiles.length === 0 ? (
                <div className="batch-empty-board">{t('脚本库中暂无匹配的 YAML 文件，可点击左侧「保存到脚本库」写入第一份用例')}</div>
              ) : filteredFiles.map((file) => (
                <div key={file.relativePath} className={`repo-file-row ${file.relativePath === currentRepoPath ? 'active' : ''}`}>
                  <div className="repo-file-info">
                    <div className="repo-file-title">
                      <span className={`repo-plat ${file.platform}`}>{file.platform === 'unknown' ? 'YAML' : file.platform}</span>
                      <b>{file.name}</b>
                      {file.gitStatus && file.gitStatus !== 'clean' && (
                        <span className={`repo-git-tag ${file.gitStatus}`}>
                          {file.gitStatus === 'untracked' ? t('新增') : t('已修改')}
                        </span>
                      )}
                    </div>
                    <small>
                      {file.relativePath} · {t('{count} 步', { count: file.stepCount })}
                      {file.appId ? ` · ${file.appId}` : ''}
                    </small>
                    {file.parseError && <small className="batch-err-text">{file.parseError}</small>}
                  </div>
                  <div className="repo-file-actions">
                    <button
                      type="button"
                      onClick={() => void loadFromRepo(file.relativePath)}
                      disabled={Boolean(busy) || Boolean(file.parseError)}
                    >
                      <FolderOpen />{t('载入编辑')}
                    </button>
                    <button
                      type="button"
                      className="danger"
                      onClick={() => void deleteFromRepo(file.relativePath)}
                      disabled={Boolean(busy)}
                    >
                      <Trash2 />{t('删除')}
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
