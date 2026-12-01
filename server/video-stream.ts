import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { access, realpath } from 'node:fs/promises';
import { request as httpRequest, type ServerResponse } from 'node:http';
import { createServer, type Server, type Socket } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import type { Readable } from 'node:stream';
import { promisify } from 'node:util';
import { resolveAdbExecutable } from './adb.js';
import { detectAndroidDisplayInfo, type DisplayFocusInfo } from './android-display.js';

const execute = promisify(execFile);
const SCRCPY_VERSION = '3.2';
const DEVICE_SERVER_PATH = '/data/local/tmp/app-step-scrcpy-server.jar';
const DEFAULT_BACKPRESSURE_TIMEOUT_MS = 10_000;
const DEFAULT_DISPLAY_WATCH_INTERVAL_MS = 2_500;
const ADB_PUSH_TIMEOUT_MS = 15_000;
const ADB_CONTROL_TIMEOUT_MS = 10_000;
const ADB_CLEANUP_TIMEOUT_MS = 5_000;

export interface AndroidStreamOptions {
  bitRate?: number;
  maxSize?: number;
  maxFps?: number;
  clientId?: string;
  displayId?: number;
  backpressureTimeoutMs?: number;
  displayWatchIntervalMs?: number;
}

export interface AndroidVideoSource {
  stream: Readable & { destroy: (error?: Error) => unknown; destroyed?: boolean };
  onStderr?: (listener: (chunk: Buffer) => void) => void;
  onExit?: (listener: () => void) => void;
  teardown: () => Promise<void>;
}

export interface VideoStreamLogger {
  info: (scope: string, message: string, detail?: unknown) => void;
  warn: (scope: string, message: string, detail?: unknown) => void;
  error: (scope: string, message: string, detail?: unknown) => void;
}

export interface VideoStreamManagerDeps {
  openAndroidSource?: (
    deviceId: string,
    options: AndroidStreamOptions,
    isClosed: () => boolean,
    log: VideoStreamLogger,
  ) => Promise<AndroidVideoSource>;
  detectDisplayInfo?: (deviceId: string) => Promise<DisplayFocusInfo>;
  onAndroidDisplayChange?: (deviceId: string, displayId: number) => void;
  logger?: VideoStreamLogger;
}

const consoleVideoLogger: VideoStreamLogger = {
  info: (_scope, message) => console.log(`[视频流] ${message}`),
  warn: (_scope, message) => console.warn(`[视频流] ${message}`),
  error: (_scope, message) => console.error(`[视频流] ${message}`),
};

interface AndroidStream {
  clientId?: string;
  displayId: number;
  isAlive: () => boolean;
  syncDisplay: () => Promise<void>;
  cleanup: (reason?: string, forceDestroyResponse?: boolean) => Promise<void>;
  teardown: Promise<void> | null;
}

class StreamCancelledError extends Error {
  constructor() {
    super('Android 视频请求已取消');
    this.name = 'StreamCancelledError';
  }
}

export class VideoStreamManager {
  private androidStreams = new Map<string, AndroidStream>();
  private androidTeardowns = new Map<string, Promise<void>>();
  private readonly openAndroidSource: NonNullable<VideoStreamManagerDeps['openAndroidSource']>;
  private readonly detectDisplayInfo: NonNullable<VideoStreamManagerDeps['detectDisplayInfo']>;
  private readonly onAndroidDisplayChange?: (deviceId: string, displayId: number) => void;
  private readonly log: VideoStreamLogger;

  constructor(deps: VideoStreamManagerDeps = {}) {
    this.openAndroidSource = deps.openAndroidSource ?? defaultOpenAndroidSource;
    this.detectDisplayInfo = deps.detectDisplayInfo ?? (
      // 当测试仅注入了自定义 openAndroidSource 而未注入 detectDisplayInfo 时，默认返回单屏 0，避免测试环境调用真实 adb。
      deps.openAndroidSource
        ? async () => ({ displayId: 0, displayIds: [0], reason: 'mock-default', focusedPackage: null })
        : detectAndroidDisplayInfo
    );
    this.onAndroidDisplayChange = deps.onAndroidDisplayChange;
    this.log = deps.logger ?? consoleVideoLogger;
  }

  async streamAndroid(deviceId: string, response: ServerResponse, options: AndroidStreamOptions = {}): Promise<void> {
    // 同一台设备只允许一条流；不同设备互不影响。
    // 若同一客户端页面发起重连或旧连接已失效，先优雅清理旧流再接管，避免重连竞态误报 409。
    while (true) {
      while (this.androidTeardowns.has(deviceId)) {
        await this.androidTeardowns.get(deviceId);
      }
      if (response.destroyed || response.writableEnded) return;
      const existing = this.androidStreams.get(deviceId);
      if (!existing) break;
      const sameClient = Boolean(options.clientId && existing.clientId === options.clientId);
      if (!existing.isAlive() || sameClient) {
        this.log.info('video', `${sameClient ? '同客户端重连' : '旧连接已失效'}，先释放设备 ${deviceId} 的旧流`);
        await existing.cleanup(sameClient ? '同客户端新连接接管' : '旧连接已失效', true);
        continue;
      }
      this.log.warn('video', `设备 ${deviceId} 视频流被另一个连接占用，拒绝新连接`);
      response.writeHead(409, { 'content-type': 'application/json; charset=utf-8' });
      response.end(JSON.stringify({ error: '该设备实时画面已被另一个连接占用' }));
      return;
    }

    const backpressureTimeoutMs = options.backpressureTimeoutMs ?? DEFAULT_BACKPRESSURE_TIMEOUT_MS;
    const displayWatchIntervalMs = options.displayWatchIntervalMs ?? DEFAULT_DISPLAY_WATCH_INTERVAL_MS;
    let source: AndroidVideoSource | null = null;
    let sourceTeardownPromise: Promise<void> | null = null;
    let closed = false;
    let cleanupPromise: Promise<void> | null = null;
    let backpressureTimer: NodeJS.Timeout | null = null;
    let displayWatchTimer: NodeJS.Timeout | null = null;
    let checkingDisplay = false;
    let activeDisplayId = options.displayId ?? 0;

    const teardownSource = (): Promise<void> => {
      if (!source) return Promise.resolve();
      if (sourceTeardownPromise) return sourceTeardownPromise;
      const current = source;
      sourceTeardownPromise = (async () => {
        current.stream.removeAllListeners('data');
        current.stream.destroy();
        await current.teardown().catch(() => undefined);
      })();
      return sourceTeardownPromise;
    };

    const clearBackpressureTimer = () => {
      if (backpressureTimer) {
        clearTimeout(backpressureTimer);
        backpressureTimer = null;
      }
    };

    const clearDisplayWatchTimer = () => {
      if (displayWatchTimer) {
        clearInterval(displayWatchTimer);
        displayWatchTimer = null;
      }
    };

    const onDrain = () => {
      clearBackpressureTimer();
      if (!closed && source && !source.stream.destroyed) {
        source.stream.resume();
      }
    };

    const stream: AndroidStream = {
      clientId: options.clientId,
      displayId: activeDisplayId,
      isAlive: () => !closed && !response.destroyed && !response.writableEnded,
      syncDisplay: async () => undefined,
      cleanup: async () => undefined,
      teardown: null,
    };

    const cleanup = async (reason?: string, forceDestroyResponse = false) => {
      if (cleanupPromise) {
        if (forceDestroyResponse && !response.destroyed) response.destroy();
        await cleanupPromise;
        await teardownSource();
        return;
      }
      closed = true;
      clearBackpressureTimer();
      clearDisplayWatchTimer();
      response.off('drain', onDrain);
      if (this.androidStreams.get(deviceId) === stream) this.androidStreams.delete(deviceId);
      if (reason) {
        this.log.info('video', `释放设备 ${deviceId} 视频流：${reason}`);
      }
      // 必须在 response.destroy() 之前创建并登记 cleanupPromise，
      // 防止 destroy() 同步触发 response close 事件导致重入覆盖 teardown Promise。
      cleanupPromise = teardownSource().finally(() => {
        if (stream.teardown === cleanupPromise) stream.teardown = null;
        if (this.androidTeardowns.get(deviceId) === cleanupPromise) this.androidTeardowns.delete(deviceId);
      });
      stream.teardown = cleanupPromise;
      this.androidTeardowns.set(deviceId, cleanupPromise);
      if (forceDestroyResponse && !response.destroyed) {
        // 背压卡死或被接管时必须直接销毁响应套接字，避免半开连接持续阻塞写入缓冲。
        response.destroy();
      }
      return cleanupPromise;
    };

    const syncDisplay = async () => {
      if (closed || checkingDisplay || options.displayId !== undefined) return;
      checkingDisplay = true;
      try {
        const info = await this.detectDisplayInfo(deviceId);
        if (closed) return;
        if (info.displayId !== activeDisplayId) {
          this.log.info('video', `检测到设备 ${deviceId} 前台屏幕切换：display_id ${activeDisplayId} → ${info.displayId}（可用屏=${JSON.stringify(info.displayIds)}），主动切换视频流`);
          if (!response.writableEnded && !response.destroyed) response.end();
          void cleanup(`前台屏幕切换至 display_id=${info.displayId}`);
        }
      } catch {
        // 切屏探测异常不影响当前正在播放的视频流。
      } finally {
        checkingDisplay = false;
      }
    };

    stream.cleanup = cleanup;
    stream.syncDisplay = syncDisplay;
    // 在任何异步预检之前占位，避免浏览器的重复媒体请求同时启动两条设备流。
    this.androidStreams.set(deviceId, stream);
    response.once('close', () => void cleanup('客户端连接关闭'));
    response.once('error', () => void cleanup('客户端连接错误'));

    try {
      const displayInfo = options.displayId !== undefined
        ? { displayId: options.displayId, displayIds: [options.displayId], reason: 'explicit' }
        : await this.detectDisplayInfo(deviceId);
      assertStreamOpen(closed || response.destroyed || response.writableEnded);
      activeDisplayId = displayInfo.displayId;
      stream.displayId = activeDisplayId;
      this.onAndroidDisplayChange?.(deviceId, activeDisplayId);
      if (displayInfo.displayIds.length > 1 || activeDisplayId > 0) {
        this.log.info('video', `设备 ${deviceId} 存在多虚拟屏：当前选择 display_id=${activeDisplayId}（可用屏=${JSON.stringify(displayInfo.displayIds)}，依据=${displayInfo.reason}）`);
      }

      source = await this.openAndroidSource(
        deviceId,
        { ...options, displayId: activeDisplayId },
        () => closed || response.destroyed || response.writableEnded,
        this.log,
      );
      assertStreamOpen(closed || response.destroyed || response.writableEnded);

      // 多屏设备或未锁定 displayId 时，定期检测前台焦点屏是否切换（如 MuMu 12 多标签切换 App），自动切流跟随。
      if (options.displayId === undefined && displayWatchIntervalMs > 0) {
        displayWatchTimer = setInterval(() => {
          void syncDisplay();
        }, displayWatchIntervalMs);
        displayWatchTimer.unref();
      }

      // 关闭 Nagle 算法并立即刷新响应头，避免 Windows 本地回环上小包（SPS/PPS 帧头）被延迟缓冲。
      response.socket?.setNoDelay(true);
      response.writeHead(200, {
        'content-type': 'application/vnd.app-step.scrcpy',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        connection: 'keep-alive',
      });
      if (typeof response.flushHeaders === 'function') response.flushHeaders();

      let streamBytes = 0;
      response.on('drain', onDrain);
      // 手动转发并监控背压：如果客户端停止消费且持续超过阈值未 drain，主动判定僵尸流并强制释放设备端编码器。
      source.stream.on('data', (chunk: Buffer) => {
        if (closed || response.destroyed || response.writableEnded) {
          void cleanup('响应已不可写');
          return;
        }
        streamBytes += chunk.length;
        const canContinue = response.write(chunk);
        if (!canContinue && source && !source.stream.destroyed) {
          source.stream.pause();
          if (!backpressureTimer) {
            backpressureTimer = setTimeout(() => {
              backpressureTimer = null;
              if (closed) return;
              this.log.warn('video', `客户端持续背压超时（${backpressureTimeoutMs}ms），强制断开并释放设备流：${deviceId}`);
              void cleanup('客户端写背压超时', true);
            }, backpressureTimeoutMs);
            backpressureTimer.unref();
          }
        }
      });

      source.onStderr?.((chunk: Buffer) => reportStreamError(response, 'scrcpy-server', chunk, this.log));
      response.once('close', () => {
        this.log.info('video', `连接关闭：scrcpy 帧流 ${streamBytes} 字节`);
      });
      source.stream.once('end', () => {
        if (!response.writableEnded && !response.destroyed) response.end();
        void cleanup('视频通道结束');
      });
      source.stream.once('close', () => {
        if (!response.writableEnded && !response.destroyed) response.end();
        void cleanup('视频通道关闭');
      });
      source.stream.once('error', () => {
        if (!response.destroyed) response.destroy();
        void cleanup('视频通道错误', true);
      });
      source.onExit?.(() => {
        if (!response.writableEnded && !response.destroyed) response.end();
        void cleanup('scrcpy-server 进程退出');
      });

      source.stream.resume();
    } catch (error) {
      const cancelled = error instanceof StreamCancelledError || closed || response.destroyed;
      await cleanup(cancelled ? '请求在启动阶段取消' : '启动视频流失败');
      if (cancelled) return;
      throw error;
    }
  }

  streamIos(response: ServerResponse, port = 9100): void {
    const upstream = httpRequest({ hostname: '127.0.0.1', port, path: '/', method: 'GET', timeout: 5000 }, (source) => {
      if ((source.statusCode ?? 500) >= 400) {
        response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
        response.end(JSON.stringify({ error: `WDA MJPEG 返回 HTTP ${source.statusCode}` }));
        source.resume();
        return;
      }
      response.writeHead(200, {
        'content-type': source.headers['content-type'] ?? 'multipart/x-mixed-replace; boundary=BoundaryString',
        'cache-control': 'no-store', connection: 'keep-alive',
      });
      source.pipe(response);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('连接 WDA MJPEG 超时')));
    upstream.on('error', (error) => {
      if (!response.headersSent) response.writeHead(502, { 'content-type': 'application/json; charset=utf-8' });
      if (!response.writableEnded) response.end(JSON.stringify({ error: `无法连接 WDA MJPEG：${error.message}` }));
    });
    response.once('close', () => upstream.destroy());
    upstream.end();
  }

  getAndroidDisplayId(deviceId: string): number | null {
    const stream = this.androidStreams.get(deviceId);
    return stream ? stream.displayId : null;
  }

  /** 操作后主动检查设备是否切换到了新的虚拟显示（如 MuMu 12 打开新标签页 App）。 */
  async syncAndroidDisplay(deviceId: string): Promise<void> {
    const stream = this.androidStreams.get(deviceId);
    if (!stream) return;
    await stream.syncDisplay();
  }

  async stopAndroid(deviceId: string): Promise<void> {
    const stream = this.androidStreams.get(deviceId);
    if (stream) {
      await stream.cleanup('主动停止设备视频流', true);
      await stream.teardown;
    }
    while (this.androidTeardowns.has(deviceId)) {
      await this.androidTeardowns.get(deviceId);
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.androidStreams.values()].map(async (stream) => {
      await stream.cleanup('服务关闭释放视频流', true);
      await stream.teardown;
    }));
  }
}

async function defaultOpenAndroidSource(
  deviceId: string,
  options: AndroidStreamOptions,
  isClosed: () => boolean,
  log: VideoStreamLogger,
): Promise<AndroidVideoSource> {
  let listener: Server | null = null;
  let androidServer: ChildProcess | null = null;
  let videoSocket: Socket | null = null;
  let reverseCreated = false;
  let socketName = '';
  let serverError = '';
  let tornDown = false;

  const teardown = async () => {
    if (tornDown) return;
    tornDown = true;
    videoSocket?.destroy();
    listener?.close();
    await Promise.all([
      androidServer ? terminateChild(androidServer) : Promise.resolve(),
    ]);
    await terminateDeviceServer(deviceId);
    if (reverseCreated) {
      await execute(
        resolveAdbExecutable(),
        ['-s', deviceId, 'reverse', '--remove', `localabstract:${socketName}`],
        { timeout: ADB_CLEANUP_TIMEOUT_MS },
      ).catch(() => undefined);
    }
  };

  try {
    const displayId = options.displayId ?? 0;
    const serverPath = await findScrcpyServer();
    assertStreamOpen(isClosed());
    log.info('video', `使用 scrcpy-server（display_id=${displayId}）：${serverPath}`);
    const scid = Math.floor(Math.random() * 0x7fffffff).toString(16).padStart(8, '0');
    socketName = `scrcpy_${scid}`;
    await execute(resolveAdbExecutable(), ['-s', deviceId, 'push', serverPath, DEVICE_SERVER_PATH], { timeout: ADB_PUSH_TIMEOUT_MS });
    assertStreamOpen(isClosed());
    listener = await createVideoListener();
    assertStreamOpen(isClosed());
    const listenerAddress = listener.address();
    if (!listenerAddress || typeof listenerAddress === 'string') throw new Error('无法取得 scrcpy 本地监听端口');
    const firstPacket = acceptWithFirstPacket(listener, () => androidServer, () => serverError, log);
    await execute(
      resolveAdbExecutable(),
      ['-s', deviceId, 'reverse', `localabstract:${socketName}`, `tcp:${listenerAddress.port}`],
      { timeout: ADB_CONTROL_TIMEOUT_MS },
    );
    reverseCreated = true;
    assertStreamOpen(isClosed());
    log.info('video', `ADB reverse 已建立：${socketName} → 127.0.0.1:${listenerAddress.port}`);
    const serverArgs = [
      '-s', deviceId, 'shell', `CLASSPATH=${DEVICE_SERVER_PATH}`, 'app_process', '/',
      'com.genymobile.scrcpy.Server', SCRCPY_VERSION, `scid=${scid}`, 'log_level=warn',
      `video_bit_rate=${options.bitRate ?? 4_000_000}`, `max_size=${options.maxSize ?? 1280}`, `max_fps=${options.maxFps ?? 30}`, 'audio=false',
      // 每秒一个关键帧：避免首帧黑屏后，静止页面长时间没有新关键帧。
      'video_codec_options=i-frame-interval:int=1',
      'control=false', 'raw_stream=false', 'send_device_meta=false',
      'send_codec_meta=false', 'send_frame_meta=true', 'cleanup=false',
    ];
    if (displayId > 0) {
      serverArgs.push(`display_id=${displayId}`);
    }
    androidServer = spawn(resolveAdbExecutable(), serverArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    // 部分 Android 设备和 Windows 模拟器下 adb shell 会把远程 stderr 合并到 stdout，双通道一并采集。
    const collectOutput = (chunk: Buffer) => { serverError = `${serverError}${chunk.toString()}`.slice(-2000); };
    androidServer.stdout!.on('data', collectOutput);
    androidServer.stderr!.on('data', collectOutput);
    videoSocket = await firstPacket;
    assertStreamOpen(isClosed());
    log.info('video', `已收到设备 ${deviceId} Android H.264 首包`);
    return {
      stream: videoSocket,
      onStderr: (handler) => {
        androidServer?.stdout?.on('data', handler);
        androidServer?.stderr?.on('data', handler);
      },
      onExit: (handler) => { androidServer?.once('exit', handler); },
      teardown,
    };
  } catch (error) {
    await teardown();
    throw error;
  }
}

export async function findScrcpyServer(): Promise<string> {
  const configured = process.env.SCRCPY_SERVER_PATH;
  if (configured && await exists(configured)) return resolve(configured);
  const lookupCommand = process.platform === 'win32' ? 'where' : 'which';
  const { stdout } = await execute(lookupCommand, ['scrcpy']).catch(() => ({ stdout: '' }));
  const executable = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!executable) throw new Error('未找到 scrcpy。请安装 scrcpy 3.2，或设置 SCRCPY_SERVER_PATH');
  const realExecutable = await realpath(executable).catch(() => executable);
  const executableDir = dirname(realExecutable);
  const candidates = [
    join(executableDir, 'scrcpy-server'),
    join(executableDir, 'scrcpy-server.jar'),
    join(executableDir, '..', 'share', 'scrcpy', 'scrcpy-server'),
    join(dirname(executableDir), 'share', 'scrcpy', 'scrcpy-server'),
  ];
  for (const candidate of candidates) if (await exists(candidate)) return resolve(candidate);
  throw new Error(`已找到 ${basename(executable)}，但未找到配套 scrcpy-server。请设置 SCRCPY_SERVER_PATH`);
}

function createVideoListener(): Promise<Server> {
  return new Promise((resolveListener, reject) => {
    const listener = createServer();
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', () => {
      listener.removeListener('error', reject);
      resolveListener(listener);
    });
  });
}

function acceptWithFirstPacket(
  listener: Server,
  getServerProcess: () => ChildProcess | null,
  getError: () => string,
  log: VideoStreamLogger,
): Promise<Socket> {
  return new Promise((resolveReady, reject) => {
    let settled = false;
    const timer = setTimeout(() => fail(new Error(`等待 scrcpy H.264 首包超时：${getError() || '设备未连接视频通道'}`)), 12_000);
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      listener.removeAllListeners('connection');
      reject(error);
    };
    listener.once('connection', (socket) => {
      log.info('video', 'scrcpy-server 已连接主机视频端口');
      socket.setNoDelay(true);
      socket.once('data', (chunk) => {
        if (settled) return socket.destroy();
        settled = true;
        clearTimeout(timer);
        socket.removeAllListeners();
        socket.pause();
        socket.unshift(chunk);
        log.info('video', `H.264 首包大小：${chunk.length} 字节`);
        listener.close();
        resolveReady(socket);
      });
      socket.once('end', () => fail(new Error('scrcpy 视频通道在首包前关闭')));
      socket.once('error', fail);
    });
    const watchServer = () => {
      const serverProcess = getServerProcess();
      if (serverProcess) {
        serverProcess.once('exit', (code) => fail(new Error(`scrcpy-server 在首包前退出：${getError() || code}`)));
      } else if (!settled) {
        setImmediate(watchServer);
      }
    };
    watchServer();
  });
}

function reportStreamError(response: ServerResponse, processName: string, chunk: Buffer, log: VideoStreamLogger): void {
  const detail = chunk.toString().trim();
  if (!detail) return;
  log.error('video', `${processName}：${detail}`);
  if (!response.writableEnded && !response.destroyed) {
    try {
      response.addTrailers({ 'x-stream-error': encodeURIComponent(`${processName}: ${detail.slice(-400)}`) });
    } catch {
      // 响应已关闭或不支持 trailer 时忽略。
    }
  }
}

async function exists(path: string): Promise<boolean> { try { await access(path); return true; } catch { return false; } }
function assertStreamOpen(closed: boolean): void { if (closed) throw new StreamCancelledError(); }

async function terminateChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveTermination) => {
    const forceTimer = setTimeout(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL'); }, 2000);
    forceTimer.unref();
    child.once('exit', () => { clearTimeout(forceTimer); resolveTermination(); });
    if (!child.kill('SIGTERM')) { clearTimeout(forceTimer); resolveTermination(); }
  });
}

async function terminateDeviceServer(deviceId: string): Promise<void> {
  await execute(
    resolveAdbExecutable(),
    ['-s', deviceId, 'shell', 'pkill', '-f', DEVICE_SERVER_PATH],
    { timeout: ADB_CLEANUP_TIMEOUT_MS },
  ).catch(() => undefined);
}
