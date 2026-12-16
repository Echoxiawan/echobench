import { app, BrowserWindow, dialog, Menu, nativeImage, net, shell, type MenuItemConstructorOptions, type MessageBoxOptions, type NativeImage } from 'electron';
import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync, type WriteStream } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, delimiter } from 'node:path';
import { finished } from 'node:stream/promises';
import { promisify } from 'node:util';
import { digestMatches, downloadAsset, fetchLatestGitHubRelease, fetchLatestReleaseAssets, isNewerVersion, isPrerelease, pickDownloadAsset, pickDownloadUrl, type DownloadOutcome, type FetchLike, type ReleaseAsset } from '../electron/update.js';
import { normalizeLocale, translate, type Locale } from '../src/messages.js';
import { isInternalAppUrl } from '../electron/navigation.js';

const runProcess = promisify(execFile);
const APP_PORT = 4710;
const APP_URL = `http://127.0.0.1:${APP_PORT}`;
const HEALTH_URL = `${APP_URL}/api/health`;
const REPO_URL = 'https://github.com/Echoxiawan/echobench';
const RELEASE_URL = `${REPO_URL}/releases/latest`;
app.setName('EchoBench');
process.title = 'EchoBench';
let locale: Locale = normalizeLocale(app.getLocale()) ?? 'zh-CN';
const tr = (source: string, params?: Record<string, string | number>) => translate(locale, source, params);

let mainWindow: BrowserWindow | null = null;
let serverProcess: ChildProcess | null = null;
let serverLog: WriteStream | null = null;
let serverFailure = '';
let serverExited = false;
let shuttingDown = false;
let serverReady = false;

function resourcePath(...parts: string[]): string {
  const root = app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources');
  return join(root, ...parts);
}

function findAppIconPath(): string | null {
  const candidates = app.isPackaged
    ? [join(process.resourcesPath, 'icon.png'), join(app.getAppPath(), 'build', 'icon.png')]
    : [join(app.getAppPath(), 'build', 'icon.png'), resourcePath('icon.png')];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function loadAppIcon(): NativeImage | undefined {
  const iconPath = findAppIconPath();
  if (!iconPath) return undefined;
  const image = nativeImage.createFromPath(iconPath);
  return image.isEmpty() ? undefined : image;
}

function findBundledJavaHome(): string | null {
  const candidates = [resourcePath('jre'), join(resourcePath('jre'), 'Contents', 'Home')];
  const executable = process.platform === 'win32' ? 'java.exe' : 'java';
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'bin', executable))) return candidate;
  }
  return null;
}

function findSystemJavaHome(): string | null {
  const executable = process.platform === 'win32' ? 'java.exe' : 'java';
  const candidates = [
    process.env.JAVA_HOME,
    join(homedir(), '.sdkman', 'candidates', 'java', 'current'),
    '/opt/homebrew/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
    '/opt/homebrew/opt/openjdk/libexec/openjdk.jdk/Contents/Home',
    '/usr/local/opt/openjdk@17/libexec/openjdk.jdk/Contents/Home',
    '/usr/local/opt/openjdk/libexec/openjdk.jdk/Contents/Home',
    '/usr/lib/jvm/default-java',
    process.env.ProgramFiles ? join(process.env.ProgramFiles, 'Android', 'Android Studio', 'jbr') : undefined,
    process.env.ProgramFiles ? join(process.env.ProgramFiles, 'Android', 'Android Studio', 'jre') : undefined,
  ].filter((value): value is string => Boolean(value));
  const roots = [
    join(homedir(), 'Library', 'Java', 'JavaVirtualMachines'),
    '/usr/lib/jvm',
  ];
  for (const root of roots) {
    try {
      for (const entry of readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        candidates.push(join(root, entry.name, 'Contents', 'Home'));
        candidates.push(join(root, entry.name));
      }
    } catch { /* 没有该 JDK 目录时忽略。 */ }
  }
  for (const candidate of candidates) {
    if (existsSync(join(candidate, 'bin', executable))) return candidate;
  }
  return null;
}

function findJavaHome(): string | null {
  return findBundledJavaHome() ?? findSystemJavaHome();
}

function addCommonToolPaths(env: NodeJS.ProcessEnv): void {
  const extra = process.platform === 'darwin'
    ? ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin']
    : process.platform === 'linux'
      ? ['/usr/local/bin', '/usr/bin', '/bin', '/usr/lib/jvm/default-java/bin']
      : [];
  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA;
    const programFiles = env.ProgramFiles;
    if (localAppData) extra.push(join(localAppData, 'Android', 'Sdk', 'platform-tools'));
    if (programFiles) {
      extra.push(join(programFiles, 'Android', 'Android Studio', 'jbr', 'bin'));
      extra.push(join(programFiles, 'Android', 'Android Studio', 'jre', 'bin'));
    }
  }
  const current = (env.PATH ?? '').split(delimiter).filter(Boolean);
  env.PATH = [...new Set([...extra.filter((value) => existsSync(value)), ...current])].join(delimiter);
}

function isRunningFromDmg(): boolean {
  return app.isPackaged && app.getAppPath().startsWith('/Volumes/');
}

function serverEnvironment(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PORT: String(APP_PORT),
    ECHOBENCH_DATA_DIR: app.getPath('userData'),
    ECHOBENCH_APP_ROOT: app.getAppPath(),
    ECHOBENCH_DESKTOP: '1',
    ELECTRON_RUN_AS_NODE: '1',
  };
  const scrcpyServer = resourcePath('scrcpy-server');
  if (existsSync(scrcpyServer)) env.SCRCPY_SERVER_PATH = scrcpyServer;
  const adbExecutable = process.platform === 'win32' ? 'adb.exe' : 'adb';
  const adbPath = resourcePath('platform-tools', adbExecutable);
  if (existsSync(adbPath)) env.ECHOBENCH_ADB_PATH = adbPath;
  const goIosExecutable = process.platform === 'win32' ? 'ios.exe' : 'ios';
  const goIosPath = resourcePath('go-ios', goIosExecutable);
  if (existsSync(goIosPath)) env.ECHOBENCH_GO_IOS_PATH = goIosPath;
  addCommonToolPaths(env);
  const javaHome = findJavaHome();
  if (javaHome) {
    env.JAVA_HOME = javaHome;
    env.PATH = `${join(javaHome, 'bin')}${delimiter}${env.PATH ?? ''}`;
  }
  return env;
}

async function isHealthy(): Promise<boolean> {
  try {
    const response = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(1000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitForHealth(timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isHealthy()) return;
    if (serverExited) {
      throw new Error(`本地服务已退出${serverFailure ? `：${serverFailure}` : ''}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  throw new Error(`等待本地服务超时${serverFailure ? `：${serverFailure}` : ''}`);
}

async function startServer(): Promise<void> {
  if (await isHealthy()) return;
  const appRoot = app.getAppPath();
  const serverEntry = join(appRoot, 'dist-server', 'server', 'index.js');
  if (!existsSync(serverEntry)) {
    throw new Error('未找到 dist-server/server/index.js，请先执行 npm run build');
  }
  const logPath = join(app.getPath('userData'), 'logs', 'desktop.log');
  mkdirSync(dirname(logPath), { recursive: true });
  serverLog = createWriteStream(logPath, { flags: 'a' });
  serverProcess = spawn(process.execPath, [serverEntry], {
    cwd: appRoot,
    env: serverEnvironment(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const relay = (chunk: Buffer) => {
    serverLog?.write(chunk);
    const text = chunk.toString('utf8').trim();
    if (text) {
      serverFailure = text.slice(-2000);
      console.log(`[server] ${text}`);
    }
  };
  serverProcess.stdout?.on('data', relay);
  serverProcess.stderr?.on('data', relay);
  serverProcess.once('exit', (code, signal) => {
    serverExited = true;
    serverProcess = null;
    if (!shuttingDown) console.error(`[server] exited code=${code ?? 'null'} signal=${signal ?? 'null'}`);
  });
  await waitForHealth();
}

function openExternalUrl(rawUrl: string): void {
  try {
    const url = new URL(rawUrl);
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') {
      void shell.openExternal(rawUrl).catch(() => undefined);
    }
  } catch {
    // 无效 URL 不交给系统外部处理器。
  }
}
function createWindow(): void {
  const icon = loadAppIcon();
  mainWindow = new BrowserWindow({
    width: 1440,
    height: 960,
    minWidth: 1024,
    minHeight: 700,
    backgroundColor: '#0b0e0a',
    title: 'EchoBench',
    ...(icon ? { icon } : {}),
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.loadURL(APP_URL);
  mainWindow.on('closed', () => { mainWindow = null; });
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url);
    return { action: 'deny' };
  });
  const restrictNavigation = (event: { preventDefault(): void }, url: string) => {
    if (isInternalAppUrl(url, APP_URL)) return;
    event.preventDefault();
    openExternalUrl(url);
  };
  mainWindow.webContents.on('will-navigate', restrictNavigation);
  mainWindow.webContents.on('will-redirect', restrictNavigation);
  mainWindow.webContents.on('did-fail-load', (_event, code, description) => {
    void dialog.showMessageBox({
      type: 'error',
      title: 'EchoBench',
      message: '工作台加载失败',
      detail: `${description} (${code})\n\n请确认本地服务日志：${join(app.getPath('userData'), 'logs')}`,
    });
  });
}

function logMain(message: string): void {
  const line = `[desktop] ${new Date().toISOString()} ${message}`;
  console.log(line);
  if (serverLog && !serverLog.destroyed) {
    serverLog.write(`${line}\n`);
  }
}

/**
 * 优先走 Electron net.fetch（Chromium 网络栈），自动继承 Windows / macOS 系统代理、PAC 与系统证书；
 * 仅在 Chromium 网络栈报错时回退到 Node 全局 fetch，避免代理环境下无法访问 GitHub。
 */
const desktopFetch: FetchLike = async (input, init) => {
  try {
    return await net.fetch(String(input), init);
  } catch (netError) {
    logMain(`系统网络栈请求失败，回退直连：${String(input)}（${netError instanceof Error ? netError.message : String(netError)}）`);
    return fetch(input, init);
  }
};

function showDialog(options: MessageBoxOptions) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    return dialog.showMessageBox(mainWindow, options);
  }
  return dialog.showMessageBox(options);
}

async function checkGitHubRelease(): Promise<void> {
  const currentVersion = app.getVersion();
  try {
    const release = await fetchLatestGitHubRelease(desktopFetch, {
      includePrerelease: isPrerelease(currentVersion),
    });
    const latest = release.tagName?.replace(/^v/i, '') ?? '';
    logMain(`更新检查完成：当前 ${currentVersion}，远端最新 ${latest || '未知'}`);
    if (latest && isNewerVersion(latest, currentVersion)) {
      // 同版本安装包已就绪：直接提示安装，不重复下载（网络差的场景尤为重要）。
      const downloaded = loadDownloadedUpdate();
      if (process.platform === 'darwin' && downloaded && downloaded.version === latest) {
        await promptInstallDownloaded(downloaded);
        return;
      }
      const notes = (release.body ?? '').trim().slice(0, 4000);
      // macOS 未签名包支持应用内自更新：替换 app 并移除隔离属性，规避 Gatekeeper 重复拦截。
      let asset: ReleaseAsset | undefined;
      if (process.platform === 'darwin') {
        asset = pickMacDmgAsset(release.assets ?? []);
        if (!asset) {
          // Atom/兜底路径没有 assets，请求 API 补齐（含 sha256 digest 用于完整性校验）。
          asset = await fetchLatestReleaseAssets(desktopFetch, release.tagName)
            .then((assets) => pickMacDmgAsset(assets))
            .catch(() => undefined);
        }
      }
      const downloadUrl = asset?.browser_download_url ?? pickDownloadUrl(release.assets ?? []) ?? release.htmlUrl ?? RELEASE_URL;
      const buttons = asset
        ? [tr('下载更新'), tr('打开下载页'), tr('稍后')]
        : [tr('打开下载页'), tr('稍后')];
      const result = await showDialog({
        type: 'info',
        title: tr('发现新版本'),
        message: tr('EchoBench {version} 可用（当前 {current}）', { version: latest, current: currentVersion }),
        detail: `${asset ? tr('可在应用内直接下载更新，也可以从 GitHub Releases 手动下载。') : tr('请从 GitHub Releases 下载安装。')}\n\n${notes || tr('查看发布页了解更新内容。')}\n\n${tr('下载地址：')}${downloadUrl}`,
        buttons,
        defaultId: 0,
        cancelId: buttons.length - 1,
      });
      if (asset?.browser_download_url && result.response === 0) {
        void startUpdateDownload({
          version: latest,
          notes,
          htmlUrl: release.htmlUrl || RELEASE_URL,
          downloadUrl: asset.browser_download_url,
          digest: asset.digest,
        });
      } else if ((asset && result.response === 1) || (!asset && result.response === 0)) {
        openExternalUrl(downloadUrl);
      }
    } else {
      await showDialog({
        type: 'info',
        title: tr('检查更新'),
        message: tr('当前已经是最新版本。'),
        detail: `${tr('发布页：')}${RELEASE_URL}`,
      });
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logMain(`更新检查失败：${detail}`);
    await showDialog({
      type: 'error',
      title: tr('检查更新失败'),
      message: tr('暂时无法检查更新。'),
      detail: `${detail}\n\n${tr('发布页：')}${RELEASE_URL}`,
    });
  }
}

function pickMacDmgAsset(assets: ReleaseAsset[]): ReleaseAsset | undefined {
  // 应用内自更新只处理 DMG（挂载后拷贝 .app）；其他格式回退到浏览器手动下载。
  return pickDownloadAsset(assets.filter((asset) => asset.name && /\.dmg$/i.test(asset.name)), 'darwin');
}

// ===== 应用内自更新（macOS 未签名场景：替换 app 并移除隔离属性，规避 Gatekeeper 每次拦截）=====
// 流程完全由用户驱动：菜单手动检查 → 发现新版后手动点「下载更新」→ 下载完成 → 手动点「安装并重启」。
interface PendingUpdateInfo {
  version: string;
  notes: string;
  htmlUrl: string;
  downloadUrl: string;
  digest?: string;
}
interface DownloadedUpdate extends PendingUpdateInfo {
  archivePath: string;
  stagedApp: string;
  sha256: string;
}
interface UpdateDownloadState {
  controller: AbortController;
  version: string;
}
interface UpdateProgressEvent {
  phase: 'downloading' | 'verifying' | 'ready' | 'error';
  version: string;
  received?: number;
  total?: number | null;
  message?: string;
}
let updateDownload: UpdateDownloadState | null = null;

const updateDirectoryPath = (): string => join(app.getPath('temp'), 'echobench-update');
const pendingUpdatePath = (): string => join(app.getPath('userData'), 'pending-update.json');

function loadDownloadedUpdate(): DownloadedUpdate | null {
  try {
    const parsed = JSON.parse(readFileSync(pendingUpdatePath(), 'utf8')) as Partial<DownloadedUpdate>;
    if (!parsed.version || !parsed.stagedApp || !parsed.archivePath || !parsed.downloadUrl) return null;
    if (!existsSync(parsed.stagedApp)) return null;
    return parsed as DownloadedUpdate;
  } catch { return null; }
}
function saveDownloadedUpdate(update: DownloadedUpdate): void {
  try { writeFileSync(pendingUpdatePath(), JSON.stringify(update, null, 2)); } catch { /* 状态写失败不影响本次安装，只是重启后需重新下载。 */ }
}
function clearDownloadedUpdate(): void {
  try { rmSync(pendingUpdatePath(), { force: true }); } catch { /* 忽略。 */ }
}

/** 启动时清理上次残留：保留已 staging 的待安装 app，其余临时文件全部移除。 */
function cleanupUpdateDirectory(): void {
  const updateDir = updateDirectoryPath();
  const pending = loadDownloadedUpdate();
  if (!pending) {
    rmSync(updateDir, { recursive: true, force: true });
    return;
  }
  try {
    const keepStagingDir = dirname(pending.stagedApp);
    for (const entry of readdirSync(updateDir)) {
      const fullPath = join(updateDir, entry);
      if (fullPath === keepStagingDir) continue;
      rmSync(fullPath, { recursive: true, force: true });
    }
  } catch { /* 临时目录清理失败不影响启动。 */ }
}

/** 向渲染层派发更新进度事件（下载卡片展示；ready/error 由主进程对话框接管，渲染层收起卡片）。 */
function emitUpdateProgress(detail: UpdateProgressEvent): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const payload = JSON.stringify(detail).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  void mainWindow.webContents
    .executeJavaScript(`window.dispatchEvent(new CustomEvent('echobench:update-progress', { detail: ${payload} }))`)
    .catch(() => undefined);
}

async function detachVolume(mountPoint: string): Promise<boolean> {
  try {
    await runProcess('/usr/bin/hdiutil', ['detach', mountPoint]);
    return true;
  } catch {
    try {
      await runProcess('/usr/bin/hdiutil', ['detach', '-force', mountPoint]);
      return true;
    } catch {
      return false;
    }
  }
}

async function startUpdateDownload(info: PendingUpdateInfo): Promise<void> {
  if (updateDownload) {
    await showDialog({ type: 'info', title: tr('下载更新'), message: tr('正在下载 {version}，请等待完成。', { version: updateDownload.version }) });
    return;
  }
  const controller = new AbortController();
  updateDownload = { controller, version: info.version };
  const updateDir = updateDirectoryPath();
  const safeVersion = info.version.replace(/[^0-9A-Za-z._-]/g, '_') || 'latest';
  const archivePath = join(updateDir, `EchoBench-${safeVersion}.dmg`);
  const mountPoint = join(updateDir, `mnt-${Date.now()}`);
  const stagedApp = join(updateDir, 'staging', 'EchoBench.app');
  let downloaded: DownloadedUpdate | null = null;
  let total: number | null = null;
  let lastProgressAt = 0;
  const reportProgress = (received: number, force = false) => {
    const now = Date.now();
    if (!force && now - lastProgressAt < 150) return;
    lastProgressAt = now;
    emitUpdateProgress({ phase: 'downloading', received, total, version: info.version });
  };
  reportProgress(0, true);
  try {
    mkdirSync(updateDir, { recursive: true });
    rmSync(archivePath, { force: true });
    rmSync(stagedApp, { recursive: true, force: true });
    let outcome: DownloadOutcome;
    const stream = createWriteStream(archivePath);
    let streamError: Error | null = null;
    stream.on('error', (cause) => { streamError = cause; });
    try {
      outcome = await downloadAsset(info.downloadUrl, {
        fetchImpl: desktopFetch,
        signal: controller.signal,
        onProgress: (progress) => {
          total = progress.total;
          reportProgress(progress.received);
        },
        writeChunk: (chunk) => new Promise<void>((resolve, reject) => {
          stream.write(chunk, (error) => (error ? reject(error) : resolve()));
        }),
      });
      stream.end();
      await finished(stream);
      if (streamError) throw streamError;
    } catch (error) {
      stream.destroy();
      throw error;
    }
    reportProgress(outcome.size, true);
    if (controller.signal.aborted) throw new Error('aborted');
    // 完整性校验：GitHub API 提供 sha256 digest 时强校验；缺失（Atom/兜底路径）放行并记录。
    const verdict = digestMatches(info.digest, outcome.sha256);
    if (verdict === false) throw new Error(tr('安装包校验失败：下载内容 sha256 与 GitHub 摘要不一致'));
    if (verdict === null) logMain(`版本 ${info.version} 无 digest，跳过完整性校验`);
    emitUpdateProgress({ phase: 'verifying', version: info.version });
    // 挂载 dmg 并拷贝 app 到 staging，之后即可随时安装。
    mkdirSync(mountPoint, { recursive: true });
    await runProcess('/usr/bin/hdiutil', ['attach', '-nobrowse', '-readonly', '-mountpoint', mountPoint, archivePath]);
    let detached = false;
    try {
      const sourceApp = join(mountPoint, 'EchoBench.app');
      if (!existsSync(sourceApp)) throw new Error(tr('安装包中未找到 EchoBench.app'));
      await runProcess('/usr/bin/ditto', [sourceApp, stagedApp]);
    } finally {
      detached = await detachVolume(mountPoint);
      if (detached) rmSync(mountPoint, { recursive: true, force: true });
    }
    if (controller.signal.aborted) throw new Error('aborted');
    downloaded = { ...info, archivePath, stagedApp, sha256: outcome.sha256 };
    saveDownloadedUpdate(downloaded);
  } catch (error) {
    updateDownload = null;
    const aborted = controller.signal.aborted;
    rmSync(archivePath, { force: true });
    rmSync(stagedApp, { recursive: true, force: true });
    if (aborted) {
      logMain(`更新下载已取消：${info.version}`);
      return;
    }
    const detailText = error instanceof Error ? error.message : String(error);
    logMain(`下载更新失败：${detailText}`);
    emitUpdateProgress({ phase: 'error', version: info.version, message: detailText });
    const result = await showDialog({
      type: 'error',
      title: tr('下载更新失败'),
      message: tr('无法下载新版本安装包。'),
      detail: `${detailText}\n\n${tr('也可以直接从发布页下载：')}${info.htmlUrl || RELEASE_URL}`,
      buttons: [tr('重试下载'), tr('去下载页'), tr('取消')],
      defaultId: 0,
      cancelId: 2,
    });
    if (result.response === 0) void startUpdateDownload(info);
    else if (result.response === 1) openExternalUrl(info.htmlUrl || RELEASE_URL);
    return;
  } finally {
    if (updateDownload?.controller === controller) updateDownload = null;
  }
  if (!downloaded) return;
  logMain(`更新 ${info.version} 已下载并准备完成：${downloaded.stagedApp}`);
  await promptInstallDownloaded(downloaded);
}

async function promptInstallDownloaded(update: DownloadedUpdate): Promise<void> {
  emitUpdateProgress({ phase: 'ready', version: update.version });
  const result = await showDialog({
    type: 'info',
    title: tr('更新已就绪'),
    message: tr('EchoBench {version} 已下载完成', { version: update.version }),
    detail: tr('安装会替换当前应用并自动重启，正在运行的录制、多端同步或批量回放任务将被中断。请确认任务已结束后，再手动触发安装。'),
    buttons: [tr('安装并重启'), tr('稍后')],
    defaultId: 0,
    cancelId: 1,
  });
  if (result.response !== 0) return;
  try {
    installStagedUpdate(update);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logMain(`启动更新安装失败：${detail}`);
    const choice = await showDialog({
      type: 'error',
      title: tr('安装更新失败'),
      message: tr('无法启动更新安装。'),
      detail: `${detail}\n\n${tr('可以从发布页手动下载安装：')}${update.htmlUrl || RELEASE_URL}`,
      buttons: [tr('打开下载页'), tr('取消')],
      defaultId: 0,
      cancelId: 1,
    });
    if (choice.response === 0) openExternalUrl(update.htmlUrl || RELEASE_URL);
  }
}

/** 生成替换脚本并退出：脚本等旧进程（含 server 子进程）退出后替换 app、移除隔离属性并重新打开。 */
function installStagedUpdate(update: DownloadedUpdate): void {
  if (process.platform !== 'darwin') return;
  // /Applications/EchoBench.app/Contents/MacOS/EchoBench → /Applications/EchoBench.app
  const appBundlePath = dirname(dirname(dirname(app.getPath('exe'))));
  const updateDir = dirname(dirname(update.stagedApp));
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  const scriptPath = join(updateDir, 'install.sh');
  const script = `#!/bin/bash
set -u
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH"
APP_PATH=${quote(appBundlePath)}
STAGED=${quote(update.stagedApp)}
ARCHIVE=${quote(update.archivePath)}
UPDATE_DIR=${quote(updateDir)}

fail() {
  /usr/bin/osascript -e "display dialog \"$1\" buttons {\"确定\"} default button 1 with icon stop" >/dev/null 2>&1 || true
  exit 1
}

# 等待旧应用及其 server 子进程完全退出，避免替换正在运行的可执行文件。
for _ in $(/usr/bin/seq 1 240); do
  /usr/bin/pgrep -f "$APP_PATH/Contents/MacOS/" >/dev/null 2>&1 || break
  /bin/sleep 0.5
done
if /usr/bin/pgrep -f "$APP_PATH/Contents/MacOS/" >/dev/null 2>&1; then
  fail "EchoBench 仍在运行，请手动退出应用后重试安装。"
fi

NEW_PATH="$APP_PATH.new.$$"
OLD_PATH="$APP_PATH.old.$$"
/bin/rm -rf "$NEW_PATH"
if ! /usr/bin/ditto "$STAGED" "$NEW_PATH"; then
  /bin/rm -rf "$NEW_PATH"
  fail "更新安装失败：无法写入应用目录。请从发布页手动下载安装。"
fi
if [ -e "$APP_PATH" ]; then
  if ! /bin/mv "$APP_PATH" "$OLD_PATH"; then
    /bin/rm -rf "$NEW_PATH"
    fail "更新安装失败：没有权限替换当前应用。请从发布页手动下载安装。"
  fi
fi
if ! /bin/mv "$NEW_PATH" "$APP_PATH"; then
  if [ -e "$OLD_PATH" ]; then /bin/mv "$OLD_PATH" "$APP_PATH"; fi
  /bin/rm -rf "$NEW_PATH"
  fail "更新安装失败，已恢复旧版本。请从发布页手动下载安装。"
fi
/bin/rm -rf "$OLD_PATH"
/usr/bin/xattr -dr com.apple.quarantine "$APP_PATH" >/dev/null 2>&1 || true
/usr/bin/open "$APP_PATH"
/bin/rm -rf "$(/usr/bin/dirname "$STAGED")" "$ARCHIVE"
/bin/rm -f "$0"
/bin/rmdir "$UPDATE_DIR" >/dev/null 2>&1 || true
`;
  writeFileSync(scriptPath, script, { mode: 0o755 });
  clearDownloadedUpdate();
  logMain(`开始安装更新 ${update.version} → ${appBundlePath}`);
  const child = spawn('/bin/bash', [scriptPath], { detached: true, stdio: 'ignore' });
  child.unref();
  app.quit();
}

function showAbout(): void {
  const icon = loadAppIcon();
  void showDialog({
    type: 'info',
    title: tr('关于 EchoBench'),
    message: `EchoBench ${app.getVersion()}`,
    detail: `${tr('本地优先的 Android / iOS 移动测试工作台')}\n\n${tr('发布页：')}${RELEASE_URL}`,
    buttons: [tr('确定')],
    ...(icon ? { icon } : {}),
  });
}

function buildMenu(): void {
  const openSettings = () => {
    if (!mainWindow) return;
    void mainWindow.webContents.executeJavaScript("window.dispatchEvent(new CustomEvent('echobench:open-settings'))");
  };
  const updateItem = (): MenuItemConstructorOptions => ({
    label: tr('检查更新…'),
    click: () => void checkGitHubRelease(),
  });
  const aboutItem = (): MenuItemConstructorOptions => ({
    label: tr('关于 EchoBench'),
    click: showAbout,
  });
  const openLogs: MenuItemConstructorOptions = {
    label: tr('打开日志目录'),
    click: () => void shell.openPath(join(app.getPath('userData'), 'logs')),
  };
  const openReleases: MenuItemConstructorOptions = {
    label: tr('打开发布页'),
    click: () => void shell.openExternal(RELEASE_URL),
  };
  const template: MenuItemConstructorOptions[] = [];
  if (process.platform === 'darwin') {
    template.push({
      label: 'EchoBench',
      submenu: [
        { role: 'about', label: tr('关于 EchoBench') },
        { type: 'separator' },
        { label: tr('设置…'), accelerator: 'CmdOrCtrl+,', click: openSettings },
        updateItem(),
        openReleases,
        { type: 'separator' },
        { role: 'hide', label: tr('隐藏 EchoBench') },
        { role: 'hideOthers', label: tr('隐藏其他') },
        { role: 'unhide', label: tr('全部显示') },
        { type: 'separator' },
        { role: 'quit', label: tr('退出 EchoBench') },
      ],
    });
  }
  template.push(
    { role: 'editMenu' },
    { role: 'viewMenu' },
    { role: 'windowMenu' },
    { role: 'help', submenu: [updateItem(), openReleases, aboutItem(), openLogs] },
  );
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function stopServer(): void {
  if (!serverProcess) return;
  const child = serverProcess;
  child.kill('SIGTERM');
  setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }, 5000).unref();
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on('before-quit', (event) => {
    if (updateDownload) {
      updateDownload.controller.abort();
      updateDownload = null;
    }
    if (shuttingDown || !serverProcess) return;
    event.preventDefault();
    shuttingDown = true;
    const child = serverProcess;
    const finish = () => { serverProcess = null; app.quit(); };
    child.once('exit', finish);
    child.kill('SIGTERM');
    setTimeout(finish, 5000).unref();
  });

  app.on('window-all-closed', () => app.quit());

  app.whenReady().then(async () => {
    app.setAppUserModelId('com.echobench.app');
    if (isRunningFromDmg()) {
      await dialog.showMessageBox({
        type: 'warning',
        title: '请先安装 EchoBench',
        message: '不要直接从 DMG 运行',
        detail: 'DMG 是只读卷，直接运行会导致依赖安装、Appium 缓存和更新异常。请将 EchoBench.app 拖到“应用程序”文件夹，再从那里打开。',
        buttons: ['知道了'],
      });
      app.quit();
      return;
    }
    const iconPath = findAppIconPath();
    const appIcon = loadAppIcon();
    if (process.platform === 'darwin' && appIcon) {
      app.dock?.setIcon(appIcon);
    }
    app.setAboutPanelOptions({
      applicationName: 'EchoBench',
      applicationVersion: app.getVersion(),
      version: app.getVersion(),
      copyright: 'Copyright © 2026 EchoBench contributors',
      credits: RELEASE_URL,
      ...(iconPath ? { iconPath } : {}),
    });
    buildMenu();
    try {
      cleanupUpdateDirectory();
      await startServer();
      serverReady = true;
      createWindow();
    } catch (error) {
      dialog.showErrorBox('EchoBench 启动失败', error instanceof Error ? error.message : String(error));
      app.quit();
    }
  }).catch((error) => {
    dialog.showErrorBox('EchoBench 启动失败', error instanceof Error ? error.message : String(error));
    app.quit();
  });

  app.on('activate', () => {
    if (!mainWindow && serverReady) createWindow();
  });
}
