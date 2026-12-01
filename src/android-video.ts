export const ANDROID_VIDEO_CODEC = 'avc1.42C029';
export const SCRCPY_FRAME_HEADER_SIZE = 12;
export const MAX_SCRCPY_PACKET_SIZE = 16 * 1024 * 1024;
export const SCRCPY_PACKET_FLAG_CONFIG = 1n << 63n;
export const SCRCPY_PACKET_FLAG_KEY_FRAME = 1n << 62n;
export const SCRCPY_PACKET_PTS_MASK = (1n << 62n) - 1n;

const DEFAULT_RECONNECT_DELAYS_MS = [600, 1200, 2500, 4000];
const DEFAULT_MAX_DECODER_RECOVERIES = 2;
const DEFAULT_DECODER_RECOVERY_WINDOW_MS = 10_000;

export type VideoStreamStatus = 'idle' | 'loading' | 'playing' | 'failed';

export interface DecodedFrameLike {
  displayWidth: number;
  displayHeight: number;
  close: () => void;
}

export interface VideoDecoderLike {
  readonly state: string;
  readonly decodeQueueSize: number;
  configure: (config: VideoDecoderConfig) => void;
  decode: (chunk: EncodedVideoChunk) => void;
  close: () => void;
}

export interface VideoDecoderInitLike {
  output: (frame: DecodedFrameLike) => void;
  error: (error: unknown) => void;
}

export interface AndroidVideoStreamOptions {
  src: string;
  nonce: number;
  clientId: string;
  onFrame: (frame: DecodedFrameLike) => void;
  onStatus: (status: VideoStreamStatus) => void;
  onError: (cause: unknown) => void;
  onRecovered?: () => void;
  fetchImpl?: typeof fetch;
  createDecoder?: (init: VideoDecoderInitLike) => VideoDecoderLike;
  createEncodedChunk?: (init: EncodedVideoChunkInit) => EncodedVideoChunk;
  reconnectDelaysMs?: number[];
  maxDecoderRecoveries?: number;
  decoderRecoveryWindowMs?: number;
}

export interface AndroidVideoStreamHandle {
  dispose: () => void;
}

class StreamHttpError extends Error {
  readonly status: number;
  readonly fatal: boolean;

  constructor(status: number, message: string, fatal: boolean) {
    super(message);
    this.name = 'StreamHttpError';
    this.status = status;
    this.fatal = fatal;
  }
}

export function createStreamClientId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return `client-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

export function buildAndroidStreamUrl(src: string, nonce: number, clientId: string, attempt: number): string {
  const separator = src.includes('?') ? '&' : '?';
  const params = new URLSearchParams({
    v: String(nonce),
    clientId,
    attempt: String(attempt),
  });
  return `${src}${separator}${params.toString()}`;
}

export function concatenateBytes(left: Uint8Array, right: Uint8Array): Uint8Array {
  if (left.byteLength === 0) return right;
  if (right.byteLength === 0) return left;
  const joined = new Uint8Array(left.byteLength + right.byteLength);
  joined.set(left);
  joined.set(right, left.byteLength);
  return joined;
}

/**
 * 启动 Android scrcpy H.264 实时视频流消费与 WebCodecs 解码循环。
 * 保证任何异常路径都会强制 abort HTTP 连接、cancel reader 并关闭 VideoDecoder，
 * 支持单流内解码器重建自愈以及流级指数退避自动重连。
 */
export function startAndroidVideoStream(options: AndroidVideoStreamOptions): AndroidVideoStreamHandle {
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const createDecoder = options.createDecoder ?? ((init) => new VideoDecoder(init as VideoDecoderInit));
  const createEncodedChunk = options.createEncodedChunk ?? ((init) => new EncodedVideoChunk(init));
  const reconnectDelaysMs = options.reconnectDelaysMs ?? DEFAULT_RECONNECT_DELAYS_MS;
  const maxDecoderRecoveries = options.maxDecoderRecoveries ?? DEFAULT_MAX_DECODER_RECOVERIES;
  const decoderRecoveryWindowMs = options.decoderRecoveryWindowMs ?? DEFAULT_DECODER_RECOVERY_WINDOW_MS;

  let disposed = false;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let reconnectAttempt = 0;
  let activeCleanup: (() => void) | null = null;

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const closeDecoderSafely = (decoder: VideoDecoderLike | null) => {
    if (!decoder || decoder.state === 'closed') return;
    try {
      decoder.close();
    } catch {
      // 忽略已关闭解码器的二次关闭异常。
    }
  };

  const runAttempt = async (attemptIndex: number): Promise<void> => {
    if (disposed) return;

    const controller = new AbortController();
    let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    let decoder: VideoDecoderLike | null = null;
    let attemptClosed = false;
    let fatalCause: unknown = null;
    let pending = new Uint8Array(0);
    let codecConfig = new Uint8Array(0);
    let basePts: bigint | null = null;
    let lastTimestamp = -1;
    let receivedKeyFrame = false;
    let decoderErrorTimestamps: number[] = [];

    const cleanupAttempt = () => {
      const firstCleanup = !attemptClosed;
      attemptClosed = true;
      // 先中止 HTTP 请求，确保服务端立刻收到断连信号并释放 scrcpy-server 与流表。
      if (firstCleanup) controller.abort();
      const currentReader = reader;
      reader = null;
      if (currentReader) {
        void currentReader.cancel().catch(() => undefined);
      }
      const currentDecoder = decoder;
      decoder = null;
      closeDecoderSafely(currentDecoder);
      pending = new Uint8Array(0);
    };

    activeCleanup = cleanupAttempt;

    const abortAttemptWithFailure = (cause: unknown) => {
      if (disposed || attemptClosed) return;
      fatalCause = cause;
      cleanupAttempt();
    };

    const configureNewDecoder = (): VideoDecoderLike => {
      const next = createDecoder({
        output: (frame) => {
          try {
            if (!disposed && !attemptClosed) {
              // 稳定出画后清零重连计数，确保后续长时间运行遇到抖动仍可自动恢复。
              reconnectAttempt = 0;
              options.onFrame(frame);
            }
          } finally {
            frame.close();
          }
        },
        error: (cause) => {
          handleDecoderError(next, cause);
        },
      });
      next.configure({
        codec: ANDROID_VIDEO_CODEC,
        optimizeForLatency: true,
        hardwareAcceleration: 'prefer-software',
      });
      return next;
    };

    const handleDecoderError = (failedDecoder: VideoDecoderLike, cause: unknown) => {
      if (disposed || attemptClosed) return;
      // 忽略已经替换掉的旧解码器延迟回调。
      if (decoder !== failedDecoder) {
        closeDecoderSafely(failedDecoder);
        return;
      }
      closeDecoderSafely(failedDecoder);
      decoder = null;

      const now = Date.now();
      decoderErrorTimestamps = decoderErrorTimestamps.filter((at) => now - at <= decoderRecoveryWindowMs);
      decoderErrorTimestamps.push(now);

      if (decoderErrorTimestamps.length <= maxDecoderRecoveries) {
        // 偶发解码错误：原地重建解码器并等待下一秒的关键帧，无需打断 scrcpy-server。
        receivedKeyFrame = false;
        try {
          decoder = configureNewDecoder();
          return;
        } catch (rebuildCause) {
          abortAttemptWithFailure(rebuildCause);
          return;
        }
      }

      // 短时间内连续解码失败，强制断开当前流并交给外层重连流程处理。
      abortAttemptWithFailure(cause);
    };

    const ensureDecoder = (): VideoDecoderLike | null => {
      if (disposed || attemptClosed) return null;
      if (decoder && decoder.state === 'configured') return decoder;
      if (decoder) {
        closeDecoderSafely(decoder);
        decoder = null;
      }
      receivedKeyFrame = false;
      decoder = configureNewDecoder();
      return decoder;
    };

    const decodePacket = (flagsAndPts: bigint, payload: Uint8Array) => {
      if (disposed || attemptClosed) return;
      if ((flagsAndPts & SCRCPY_PACKET_FLAG_CONFIG) !== 0n) {
        codecConfig = payload.slice();
        // SPS/PPS 配置变更（如旋屏或分辨率切换）后，等待伴随新配置的关键帧再继续解码。
        receivedKeyFrame = false;
        return;
      }

      const keyFrame = (flagsAndPts & SCRCPY_PACKET_FLAG_KEY_FRAME) !== 0n;
      if (!receivedKeyFrame && !keyFrame) return;

      const activeDecoder = ensureDecoder();
      if (!activeDecoder || activeDecoder.state !== 'configured') return;

      if (!keyFrame && activeDecoder.decodeQueueSize > 2) {
        // 一旦跳过任意非关键帧，后续依赖该帧的 P 帧均不可解码，必须等待下一个关键帧恢复。
        receivedKeyFrame = false;
        return;
      }

      const pts = flagsAndPts & SCRCPY_PACKET_PTS_MASK;
      basePts ??= pts;
      let timestamp = Number(pts - basePts);
      if (!Number.isSafeInteger(timestamp) || timestamp < 0) timestamp = Math.max(0, lastTimestamp + 1);
      timestamp = Math.max(timestamp, lastTimestamp + 1);
      lastTimestamp = timestamp;

      const data = keyFrame && codecConfig.byteLength > 0 ? concatenateBytes(codecConfig, payload) : payload;
      try {
        activeDecoder.decode(createEncodedChunk({ type: keyFrame ? 'key' : 'delta', timestamp, data }));
        if (keyFrame) receivedKeyFrame = true;
      } catch (decodeCause) {
        handleDecoderError(activeDecoder, decodeCause);
      }
    };

    const parsePackets = () => {
      let offset = 0;
      const view = new DataView(pending.buffer, pending.byteOffset, pending.byteLength);
      while (!disposed && !attemptClosed && pending.byteLength - offset >= SCRCPY_FRAME_HEADER_SIZE) {
        const packetSize = view.getUint32(offset + 8);
        if (packetSize === 0 || packetSize > MAX_SCRCPY_PACKET_SIZE) {
          throw new Error(`非法 scrcpy 帧长度：${packetSize}`);
        }
        const packetEnd = offset + SCRCPY_FRAME_HEADER_SIZE + packetSize;
        if (packetEnd > pending.byteLength) break;
        decodePacket(view.getBigUint64(offset), pending.subarray(offset + SCRCPY_FRAME_HEADER_SIZE, packetEnd));
        offset = packetEnd;
      }
      if (offset > 0) {
        pending = offset >= pending.byteLength ? new Uint8Array(0) : pending.slice(offset);
      }
    };

    let failure: unknown = null;
    try {
      decoder = configureNewDecoder();
      const url = buildAndroidStreamUrl(options.src, options.nonce, options.clientId, attemptIndex);
      const response = await fetchImpl(url, { signal: controller.signal, cache: 'no-store' });
      if (disposed || attemptClosed) {
        void response.body?.cancel().catch(() => undefined);
        return;
      }
      if (!response.ok) {
        const value = await response.json().catch(() => ({ error: `HTTP ${response.status}` })) as { error?: string };
        const message = value.error ?? `HTTP ${response.status}`;
        const fatal = isFatalHttpError(response.status, message);
        throw new StreamHttpError(response.status, message, fatal);
      }
      if (!response.body) throw new Error('浏览器未提供流式响应读取能力');
      if (attemptIndex > 0) options.onRecovered?.();

      reader = response.body.getReader();
      while (!disposed && !attemptClosed) {
        const result = await reader.read();
        if (result.done) {
          if (!disposed && !attemptClosed) {
            throw new Error('Android 视频流已断开');
          }
          break;
        }
        if (result.value && result.value.byteLength > 0) {
          pending = concatenateBytes(pending, result.value);
          parsePackets();
        }
      }
      if (fatalCause !== null) failure = fatalCause;
    } catch (cause) {
      failure = fatalCause ?? cause;
    } finally {
      // 无论成功退出、EOF 还是异常抛出，都强制执行完整清理，彻底杜绝流泄漏。
      cleanupAttempt();
      if (activeCleanup === cleanupAttempt) activeCleanup = null;
    }

    if (disposed || failure === null) return;
    if (isAbortError(failure) && fatalCause === null) return;

    const nonRetryable = failure instanceof StreamHttpError && failure.fatal;
    if (!nonRetryable && reconnectAttempt < reconnectDelaysMs.length) {
      const delay = reconnectDelaysMs[reconnectAttempt] ?? reconnectDelaysMs.at(-1) ?? 2000;
      reconnectAttempt += 1;
      options.onStatus('loading');
      clearReconnectTimer();
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        void runAttempt(attemptIndex + 1);
      }, delay);
      return;
    }

    options.onStatus('failed');
    options.onError(failure);
  };

  void runAttempt(0);

  return {
    dispose: () => {
      if (disposed) return;
      disposed = true;
      clearReconnectTimer();
      activeCleanup?.();
      activeCleanup = null;
    },
  };
}

function isAbortError(cause: unknown): boolean {
  return cause instanceof Error && cause.name === 'AbortError'
    || (typeof DOMException !== 'undefined' && cause instanceof DOMException && cause.name === 'AbortError');
}

function isFatalHttpError(status: number, message: string): boolean {
  if (status === 400 || status === 404) return true;
  if (status === 409) {
    // 只有明确因会话不再存在/平台不匹配导致的 409 属于不可重试错误；
    // 瞬时“已被另一个连接占用”允许退避重试，给服务端释放旧流留出时间。
    return message.includes('当前不是 Android 会话')
      || message.includes('附加会话没有可用的 Android 视频设备')
      || message.includes('设备不在多端同步会话中');
  }
  return false;
}
