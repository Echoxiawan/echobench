import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { Device } from '../src/types.js';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);

export interface GoIosPathOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  appRoot?: string;
}

/**
 * 解析 go-ios 可执行文件。
 * 优先级：显式环境变量 -> 随应用内置的 resources/go-ios/ios.exe -> PATH 中的 ios。
 */
export function resolveGoIosExecutable(options: GoIosPathOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const executable = platform === 'win32' ? 'ios.exe' : 'ios';
  const candidates = [
    env.ECHOBENCH_GO_IOS_PATH?.trim(),
    env.GO_IOS_PATH?.trim(),
    env.ECHOBENCH_GO_IOS_DIR?.trim() ? join(env.ECHOBENCH_GO_IOS_DIR.trim(), executable) : undefined,
    join(options.appRoot?.trim() || env.ECHOBENCH_APP_ROOT?.trim() || process.cwd(), 'resources', 'go-ios', executable),
  ].filter((value): value is string => Boolean(value));

  return candidates.find((candidate) => existsSync(candidate)) ?? executable;
}

/** 查找 wintun.dll（iOS 17/18+ Windows 隧道依赖），优先使用与 ios.exe 同目录的内置版本。 */
export function resolveWintunDll(goIosExecutable: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const candidates = [
    goIosExecutable !== 'ios.exe' && goIosExecutable !== 'ios' ? join(dirname(goIosExecutable), 'wintun.dll') : undefined,
    env.SystemRoot ? join(env.SystemRoot, 'System32', 'wintun.dll') : 'C:\\Windows\\System32\\wintun.dll',
  ].filter((value): value is string => Boolean(value));
  return candidates.find((candidate) => existsSync(candidate)) ?? null;
}

export interface WindowsItunesStatus {
  installed: boolean;
  running: boolean;
  status: 'ok' | 'warn';
  detail: string;
  fix?: string;
}

/** 解析 `sc query "Apple Mobile Device Service"` 的服务状态。 */
export function parseWindowsServiceState(stdout: string): 'running' | 'stopped' | 'missing' {
  const text = stdout || '';
  if (/STATE\s*:\s*4\s+RUNNING/i.test(text) || /:\s*4\s+RUNNING/i.test(text)) return 'running';
  if (/STATE\s*:\s*\d+/i.test(text) || /TYPE\s*:\s*\d+/i.test(text)) return 'stopped';
  return 'missing';
}

/** 检测 Windows 是否已安装并运行 iTunes / Apple 设备驱动服务（Apple Mobile Device Service）。 */
export async function detectWindowsItunes(deps: {
  exec?: (file: string, args: string[], timeout: number) => Promise<{ stdout: string; stderr: string }>;
  pathExists?: (filePath: string) => boolean;
  env?: NodeJS.ProcessEnv;
} = {}): Promise<WindowsItunesStatus> {
  const exec = deps.exec ?? defaultExec;
  const pathExists = deps.pathExists ?? existsSync;
  const env = deps.env ?? process.env;

  let serviceState: 'running' | 'stopped' | 'missing' = 'missing';
  try {
    const res = await exec('sc', ['query', 'Apple Mobile Device Service'], 4_000);
    serviceState = parseWindowsServiceState(`${res.stdout}\n${res.stderr}`);
  } catch {
    serviceState = 'missing';
  }

  if (serviceState === 'running') {
    return {
      installed: true,
      running: true,
      status: 'ok',
      detail: 'Apple Mobile Device Service 正在运行（支持连接 iOS 真机）',
    };
  }

  const programFiles = env.ProgramFiles || 'C:\\Program Files';
  const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const knownPaths = [
    join(programFiles, 'Common Files', 'Apple', 'Mobile Device Support', 'AppleMobileDeviceService.exe'),
    join(programFilesX86, 'Common Files', 'Apple', 'Mobile Device Support', 'AppleMobileDeviceService.exe'),
    join(programFiles, 'iTunes', 'iTunes.exe'),
    join(programFilesX86, 'iTunes', 'iTunes.exe'),
  ];
  const hasBinary = knownPaths.some((p) => pathExists(p));

  if (serviceState === 'stopped' || hasBinary) {
    return {
      installed: true,
      running: false,
      status: 'warn',
      detail: '已检测到 iTunes / Apple 驱动，但 Apple Mobile Device Service 未运行',
      fix: '请打开 Windows「服务」启动 Apple Mobile Device Service，或打开一次 iTunes / Apple 设备应用后重插 iPhone',
    };
  }

  return {
    installed: false,
    running: false,
    status: 'warn',
    detail: '未检测到 iTunes / Apple 设备驱动（仅连接 iOS 真机时需要，不影响 Android）',
    fix: '在 Microsoft Store 安装「Apple 设备」或安装官方 iTunes，安装后重启 EchoBench',
  };
}

export interface WindowsIosDeviceInfo {
  udid: string;
  name: string;
  productVersion?: string;
}

/** 解析 `go-ios list --details` 输出（兼容数组、对象与多行 JSON）。 */
export function parseGoIosDeviceList(stdout: string): WindowsIosDeviceInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];

  const extractEntries = (parsed: unknown): WindowsIosDeviceInfo[] => {
    const list: unknown[] = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { deviceList?: unknown[] }).deviceList))
        ? (parsed as { deviceList: unknown[] }).deviceList
        : [];
    const results: WindowsIosDeviceInfo[] = [];
    for (const item of list) {
      if (typeof item === 'string' && item.trim()) {
        results.push({ udid: item.trim(), name: `iOS ${item.trim().slice(0, 8)}` });
        continue;
      }
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const udid = String(obj.Udid ?? obj.udid ?? obj.SerialNumber ?? '').trim();
      if (!udid) continue;
      const name = String(obj.DeviceName ?? obj.deviceName ?? obj.ProductType ?? `iOS ${udid.slice(0, 8)}`).trim();
      const productVersion = typeof obj.ProductVersion === 'string'
        ? obj.ProductVersion.trim()
        : typeof obj.productVersion === 'string'
          ? obj.productVersion.trim()
          : undefined;
      results.push({ udid, name, ...(productVersion ? { productVersion } : {}) });
    }
    return results;
  };

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const items = extractEntries(parsed);
    if (items.length > 0) return items;
  } catch {
    // 兼容部分版本按行输出 JSON 对象或纯 UDID 文本
  }

  const results: WindowsIosDeviceInfo[] = [];
  for (const line of trimmed.split(/\r?\n/)) {
    const clean = line.trim();
    if (!clean) continue;
    try {
      const obj = JSON.parse(clean) as unknown;
      results.push(...extractEntries(Array.isArray(obj) ? obj : [obj]));
    } catch {
      if (/^[0-9A-Fa-f-]{20,50}$/.test(clean)) {
        results.push({ udid: clean, name: `iOS ${clean.slice(0, 8)}` });
      }
    }
  }
  return results;
}

/** 列出当前连接到 Windows 的 iOS 真机列表。 */
export async function listWindowsIosDevices(options: GoIosPathOptions = {}): Promise<Device[]> {
  const infos = await listWindowsIosDeviceInfos(options);
  return infos.map((info) => ({
    id: info.udid,
    name: info.productVersion ? `${info.name} (iOS ${info.productVersion})` : info.name,
    platform: 'ios',
    status: 'device',
  }));
}

export async function listWindowsIosDeviceInfos(options: GoIosPathOptions = {}): Promise<WindowsIosDeviceInfo[]> {
  const goIos = resolveGoIosExecutable(options);
  try {
    const { stdout } = await execFileAsync(goIos, ['list', '--details'], {
      timeout: 5_000,
      maxBuffer: 2 * 1024 * 1024,
      env: buildGoIosEnv(goIos, options.env),
    });
    return parseGoIosDeviceList(stdout);
  } catch {
    return [];
  }
}

export async function detectWindowsIosVersion(udid: string, options: GoIosPathOptions = {}): Promise<string | undefined> {
  const infos = await listWindowsIosDeviceInfos(options);
  return infos.find((item) => item.udid === udid)?.productVersion;
}

/** 从 `go-ios apps` 输出中优先匹配已安装的 WDA Bundle ID。 */
export function parseGoIosAppsForWda(stdout: string): string | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  const candidates: string[] = [];

  try {
    const parsed = JSON.parse(trimmed) as unknown;
    const list = Array.isArray(parsed) ? parsed : [];
    for (const item of list) {
      if (item && typeof item === 'object') {
        const id = String((item as Record<string, unknown>).CFBundleIdentifier ?? (item as Record<string, unknown>).bundleId ?? '').trim();
        if (id) candidates.push(id);
      }
    }
  } catch {
    for (const line of trimmed.split(/\r?\n/)) {
      const match = line.match(/\b([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+){2,})\b/);
      if (match) candidates.push(match[1]);
    }
  }

  return candidates.find((id) => /WebDriverAgentRunner/i.test(id))
    ?? candidates.find((id) => /\.xctrunner$/i.test(id))
    ?? null;
}

export function isIos17OrNewer(version?: string): boolean {
  if (!version) return false;
  const major = Number(version.split('.')[0]);
  return Number.isFinite(major) && major >= 17;
}

export interface WindowsWdaHandle {
  udid: string;
  bundleId: string;
  localWdaPort: number;
  localMjpegPort: number;
  wdaUrl: string;
}

interface ActiveWindowsWda {
  handle: WindowsWdaHandle;
  runwda: ChildProcess;
  forwardWda: ChildProcess;
  forwardMjpeg: ChildProcess;
}

/**
 * 管理 Windows 平台下通过 go-ios 启动的 iOS 真机 WDA 通道（runwda + 8100/9100 端口转发 + iOS 17+ tunnel）。
 * 支持单机录制回放、多端同步与批量回放多设备并发使用。
 */
export class WindowsWdaManager {
  private readonly sessions = new Map<string, ActiveWindowsWda>();
  private tunnelProcess: ChildProcess | null = null;

  async start(options: {
    udid: string;
    localWdaPort: number;
    localMjpegPort: number;
    wdaBundleId?: string;
    platformVersion?: string;
  }): Promise<WindowsWdaHandle> {
    const { udid, localWdaPort, localMjpegPort } = options;
    const goIos = resolveGoIosExecutable();
    const env = buildGoIosEnv(goIos);

    await this.stop(udid);

    const version = options.platformVersion || await detectWindowsIosVersion(udid);
    if (isIos17OrNewer(version)) {
      await this.ensureTunnel(goIos, env);
    } else {
      // iOS 12~16 不需要 RemoteXPC 隧道，但启动 WDA 前必须确保对应版本的 DeveloperDiskImage 已挂载。
      await this.ensureDeveloperImage(goIos, udid, version, env);
    }

    const detectedBundleId = options.wdaBundleId?.trim() || await this.detectInstalledWda(goIos, udid, env);
    const bundleId = detectedBundleId || 'com.facebook.WebDriverAgentRunner.xctrunner';

    logger.info('ios', 'Windows 通过 go-ios 启动真机 WDA', {
      udid,
      version: version ?? 'unknown',
      bundleId,
      localWdaPort,
      localMjpegPort,
    });

    const runwdaErrors: string[] = [];
    let runwdaExited: { code: number | null; signal: NodeJS.Signals | null } | null = null;
    const runwda = spawn(goIos, [
      'runwda',
      `--bundleid=${bundleId}`,
      `--testrunnerbundleid=${bundleId}`,
      '--xctestconfig=WebDriverAgentRunner.xctest',
      `--udid=${udid}`,
    ], { stdio: ['ignore', 'pipe', 'pipe'], env });

    const collectLog = (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (!text) return;
      for (const line of text.split(/\r?\n/).slice(0, 6)) {
        runwdaErrors.push(line);
        if (runwdaErrors.length > 20) runwdaErrors.shift();
      }
    };
    runwda.stdout?.on('data', collectLog);
    runwda.stderr?.on('data', collectLog);
    runwda.once('exit', (code, signal) => { runwdaExited = { code, signal }; });

    const forwardWda = spawn(goIos, ['forward', String(localWdaPort), '8100', `--udid=${udid}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    const forwardMjpeg = spawn(goIos, ['forward', String(localMjpegPort), '9100', `--udid=${udid}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });

    const handle: WindowsWdaHandle = {
      udid,
      bundleId,
      localWdaPort,
      localMjpegPort,
      wdaUrl: `http://127.0.0.1:${localWdaPort}`,
    };
    this.sessions.set(udid, { handle, runwda, forwardWda, forwardMjpeg });

    try {
      await waitForWdaReady(handle.wdaUrl, 45_000, () => runwdaExited);
      return handle;
    } catch (cause) {
      await this.stop(udid);
      const tail = runwdaErrors.slice(-4).join(' | ');
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `Windows 启动 iOS 真机 WDA 失败（${bundleId}）：${reason}${tail ? `；日志：${tail}` : ''}。`
        + '请确认：1) 手机已安装有效签名的 WebDriverAgentRunner 并已解锁信任此电脑；'
        + '2) 电脑已安装并运行 iTunes / Apple 设备驱动；'
        + '3) iOS 17+ 真机需以管理员身份运行 EchoBench 以建立隧道。',
      );
    }
  }

  async stop(udid: string): Promise<void> {
    const active = this.sessions.get(udid);
    if (!active) return;
    this.sessions.delete(udid);
    killChild(active.forwardWda);
    killChild(active.forwardMjpeg);
    killChild(active.runwda);
  }

  async stopAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.stop(id)));
    if (this.tunnelProcess) {
      killChild(this.tunnelProcess);
      this.tunnelProcess = null;
    }
  }

  private async detectInstalledWda(goIos: string, udid: string, env: NodeJS.ProcessEnv): Promise<string | null> {
    try {
      const { stdout } = await execFileAsync(goIos, ['apps', `--udid=${udid}`], {
        timeout: 8_000,
        maxBuffer: 2 * 1024 * 1024,
        env,
      });
      return parseGoIosAppsForWda(stdout);
    } catch {
      return null;
    }
  }

  private async ensureDeveloperImage(
    goIos: string,
    udid: string,
    version: string | undefined,
    env: NodeJS.ProcessEnv,
  ): Promise<void> {
    const baseDir = join(
      env.ECHOBENCH_DATA_DIR?.trim() || join(homedir(), '.echobench'),
      'devimages',
    );
    try { mkdirSync(baseDir, { recursive: true }); } catch { /* 忽略已存在目录。 */ }
    logger.info('ios', 'iOS 16 及以下版本：自动检查并挂载 DeveloperDiskImage', {
      udid,
      version: version ?? 'unknown',
      baseDir,
    });
    try {
      await execFileAsync(goIos, ['image', 'auto', `--basedir=${baseDir}`, `--udid=${udid}`], {
        timeout: 60_000,
        maxBuffer: 2 * 1024 * 1024,
        env,
      });
    } catch (cause) {
      // 已挂载或离线环境下载失败时不阻断后续尝试，把最终是否能拉起交由 runwda 判定。
      logger.warn('ios', '自动挂载 DeveloperDiskImage 未返回成功（若设备已挂载可忽略）', {
        udid,
        version: version ?? 'unknown',
        reason: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }

  private async ensureTunnel(goIos: string, env: NodeJS.ProcessEnv): Promise<void> {
    if (this.tunnelProcess && this.tunnelProcess.exitCode === null) return;
    logger.info('ios', '检测到 iOS 17+ 真机，通过 go-ios 启动 Windows RemoteXPC 隧道');
    const proc = spawn(goIos, ['tunnel', 'start'], { stdio: ['ignore', 'pipe', 'pipe'], env });
    proc.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString().trim();
      if (text) logger.info('ios', `[go-ios tunnel] ${text.slice(0, 240)}`);
    });
    proc.once('exit', () => {
      if (this.tunnelProcess === proc) this.tunnelProcess = null;
    });
    this.tunnelProcess = proc;
    // 给隧道进程留出初始化虚拟网卡与发现设备的时间。
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }
}

export const windowsWda = new WindowsWdaManager();

function buildGoIosEnv(goIosExecutable: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...baseEnv };
  if (goIosExecutable !== 'ios.exe' && goIosExecutable !== 'ios') {
    const dir = dirname(goIosExecutable);
    const entries = (env.PATH ?? '').split(delimiter).filter(Boolean);
    if (!entries.includes(dir)) env.PATH = [dir, ...entries].join(delimiter);
  }
  return env;
}

async function waitForWdaReady(
  wdaUrl: string,
  timeoutMs: number,
  getExit: () => { code: number | null; signal: NodeJS.Signals | null } | null,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const exited = getExit();
    if (exited) {
      throw new Error(`go-ios runwda 提前退出（code=${exited.code ?? 'null'}）`);
    }
    try {
      const response = await fetch(`${wdaUrl}/status`, { signal: AbortSignal.timeout(1500) });
      if (response.ok) return;
    } catch {
      // WDA 仍在启动中，继续轮询。
    }
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
  throw new Error(`等待 WDA 就绪超时（${Math.round(timeoutMs / 1000)}s）`);
}

function killChild(child: ChildProcess): void {
  if (child.exitCode !== null || child.killed) return;
  try { child.kill('SIGTERM'); } catch { /* 忽略已退出进程。 */ }
  setTimeout(() => {
    if (child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch { /* 忽略。 */ }
    }
  }, 1500).unref();
}

async function defaultExec(file: string, args: string[], timeout: number): Promise<{ stdout: string; stderr: string }> {
  const result = await execFileAsync(file, args, { timeout, maxBuffer: 2 * 1024 * 1024 });
  return { stdout: String(result.stdout ?? ''), stderr: String(result.stderr ?? '') };
}
