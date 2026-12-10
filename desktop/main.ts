import { app, BrowserWindow, dialog, Menu, nativeImage, net, shell, type MenuItemConstructorOptions, type MessageBoxOptions, type NativeImage } from 'electron';
import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, existsSync, mkdirSync, readdirSync, type WriteStream } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, delimiter } from 'node:path';
import { fetchLatestGitHubRelease, isNewerVersion, isPrerelease, pickDownloadUrl, type FetchLike } from '../electron/update.js';
import { normalizeLocale, translate, type Locale } from '../src/messages.js';
import { isInternalAppUrl } from '../electron/navigation.js';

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
let updateTimer: NodeJS.Timeout | null = null;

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

async function checkForUpdates(manual = false): Promise<void> {
  // 开发模式不自动联网，但保留手动检查入口，便于验证 Releases 和弹窗流程。
  if (!app.isPackaged && !manual) return;
  await checkGitHubRelease(manual);
}

async function checkGitHubRelease(manual: boolean): Promise<void> {
  const currentVersion = app.getVersion();
  try {
    const release = await fetchLatestGitHubRelease(desktopFetch, {
      includePrerelease: isPrerelease(currentVersion),
    });
    const latest = release.tagName?.replace(/^v/i, '') ?? '';
    logMain(`更新检查完成：当前 ${currentVersion}，远端最新 ${latest || '未知'}（manual=${manual}）`);
    if (latest && isNewerVersion(latest, currentVersion)) {
      const notes = (release.body ?? '').trim().slice(0, 4000);
      const downloadUrl = pickDownloadUrl(release.assets ?? []) ?? release.htmlUrl ?? RELEASE_URL;
      const result = await showDialog({
        type: 'info',
        title: tr('发现新版本'),
        message: tr('EchoBench {version} 可用（当前 {current}）', { version: latest, current: currentVersion }),
        detail: `${tr('请从 GitHub Releases 下载安装。')}\n\n${notes || tr('查看发布页了解更新内容。')}\n\n${tr('下载地址：')}${downloadUrl}`,
        buttons: [tr('打开下载页'), tr('稍后')],
        defaultId: 0,
        cancelId: 1,
      });
      if (result.response === 0) void shell.openExternal(downloadUrl);
    } else if (manual) {
      await showDialog({
        type: 'info',
        title: tr('检查更新'),
        message: tr('当前已经是最新版本。'),
        detail: `${tr('发布页：')}${RELEASE_URL}`,
      });
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logMain(`更新检查失败（manual=${manual}）：${detail}`);
    if (manual) {
      await showDialog({
        type: 'error',
        title: tr('检查更新失败'),
        message: tr('暂时无法检查更新。'),
        detail: `${detail}\n\n${tr('发布页：')}${RELEASE_URL}`,
      });
    }
  }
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
    click: () => void checkForUpdates(true),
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
    if (updateTimer) {
      clearInterval(updateTimer);
      updateTimer = null;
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
      await startServer();
      serverReady = true;
      createWindow();
      setTimeout(() => void checkForUpdates(false), 8000);
      updateTimer = setInterval(() => void checkForUpdates(false), 24 * 60 * 60 * 1000);
      updateTimer.unref();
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
