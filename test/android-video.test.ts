import assert from 'node:assert/strict';
import test from 'node:test';
import {
  defaultHardwareAccelerationOrder,
  extractAvcCodecFromAnnexB,
  SCRCPY_FRAME_HEADER_SIZE,
  SCRCPY_PACKET_FLAG_CONFIG,
  SCRCPY_PACKET_FLAG_KEY_FRAME,
  startAndroidVideoStream,
  type DecodedFrameLike,
  type VideoDecoderInitLike,
  type VideoDecoderLike,
  type VideoStreamStatus,
} from '../src/android-video.js';

function buildScrcpyPacket(flags: bigint, pts: bigint, payload: Uint8Array): Uint8Array {
  const packet = new Uint8Array(SCRCPY_FRAME_HEADER_SIZE + payload.byteLength);
  const view = new DataView(packet.buffer);
  view.setBigUint64(0, flags | pts);
  view.setUint32(8, payload.byteLength);
  packet.set(payload, SCRCPY_FRAME_HEADER_SIZE);
  return packet;
}

class MockVideoDecoder implements VideoDecoderLike {
  state = 'unconfigured';
  decodeQueueSize = 0;
  configuredCount = 0;
  closedCount = 0;
  configuredWith: VideoDecoderConfig[] = [];
  decodedChunks: Array<{ type: string; timestamp: number; byteLength: number }> = [];
  readonly init: VideoDecoderInitLike;
  onDecode?: (chunk: { type: string; timestamp: number; byteLength: number }, decoder: MockVideoDecoder) => void;

  constructor(init: VideoDecoderInitLike) {
    this.init = init;
  }

  configure(config: VideoDecoderConfig): void {
    this.configuredCount += 1;
    this.configuredWith.push(config);
    this.state = 'configured';
  }

  decode(chunk: EncodedVideoChunk): void {
    if (this.state !== 'configured') {
      throw new Error('InvalidStateError: decoder is not configured');
    }
    const record = {
      type: chunk.type,
      timestamp: chunk.timestamp,
      byteLength: chunk.byteLength,
    };
    this.decodedChunks.push(record);
    this.onDecode?.(record, this);
  }

  close(): void {
    this.closedCount += 1;
    this.state = 'closed';
  }

  emitFrame(width = 720, height = 1280): { closed: boolean } {
    const tracker = { closed: false };
    const frame: DecodedFrameLike = {
      displayWidth: width,
      displayHeight: height,
      close: () => { tracker.closed = true; },
    };
    this.init.output(frame);
    return tracker;
  }

  fail(error: unknown): void {
    this.state = 'closed';
    this.init.error(error);
  }
}

function createMockChunk(init: EncodedVideoChunkInit): EncodedVideoChunk {
  const data = init.data as Uint8Array;
  return {
    type: init.type,
    timestamp: init.timestamp,
    byteLength: data.byteLength,
  } as unknown as EncodedVideoChunk;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('等待条件超时');
}

test('读流遇到非法帧长度时必须强制 abort 连接、cancel reader、关闭 decoder 并自动重连恢复', async () => {
  const decoders: MockVideoDecoder[] = [];
  const abortEvents: boolean[] = [];
  const cancelCounts: number[] = [];
  const urls: string[] = [];
  let renderedFrames = 0;
  let recoveredCount = 0;

  let callIndex = 0;
  const fetchImpl: typeof fetch = async (input, init) => {
    const idx = callIndex++;
    urls.push(String(input));
    let aborted = false;
    init?.signal?.addEventListener('abort', () => { aborted = true; abortEvents[idx] = true; });
    abortEvents[idx] = aborted;
    cancelCounts[idx] = 0;

    if (idx === 0) {
      // 第一条流先发一个非法长度（0）的包头触发解析异常，同时保持流挂起验证是否被强制取消。
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (!sent) {
            sent = true;
            controller.enqueue(new Uint8Array(SCRCPY_FRAME_HEADER_SIZE));
          }
        },
        cancel() {
          cancelCounts[idx] += 1;
        },
      });
      return new Response(body, { status: 200 });
    }

    // 第二条流（自动重连后）正常推送 config + keyframe。
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_CONFIG, 0n, new Uint8Array([0, 0, 0, 1, 0x67])));
        controller.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_KEY_FRAME, 1000n, new Uint8Array([0, 0, 0, 1, 0x65])));
      },
      cancel() {
        cancelCounts[idx] += 1;
      },
    });
    return new Response(body, { status: 200 });
  };

  const handle = startAndroidVideoStream({
    src: '/api/video/android',
    nonce: 1,
    clientId: 'tab-1',
    fetchImpl,
    createDecoder: (init) => {
      const decoder = new MockVideoDecoder(init);
      decoder.onDecode = (_chunk, current) => { current.emitFrame(); };
      decoders.push(decoder);
      return decoder;
    },
    createEncodedChunk: createMockChunk,
    reconnectDelaysMs: [20, 40],
    onFrame: () => { renderedFrames += 1; },
    onStatus: () => undefined,
    onRecovered: () => { recoveredCount += 1; },
    onError: (cause) => assert.fail(`不应触发最终失败：${String(cause)}`),
  });

  await waitUntil(() => renderedFrames === 1);

  assert.equal(abortEvents[0], true, '首条异常连接必须调用 AbortController.abort()');
  assert.equal(cancelCounts[0], 1, '首条异常连接必须调用 reader.cancel()');
  assert.equal(decoders[0]?.state, 'closed', '首条异常连接的 decoder 必须被关闭');
  assert.equal(recoveredCount, 1);
  assert.match(urls[0] ?? '', /clientId=tab-1&attempt=0/);
  assert.match(urls[1] ?? '', /clientId=tab-1&attempt=1/);

  handle.dispose();
  await waitUntil(() => abortEvents[1] === true && cancelCounts[1] === 1);
  assert.equal(decoders[1]?.state, 'closed');
});

test('VideoDecoder 偶发报错时在当前流内重建 decoder 并在下一个关键帧恢复，无需中断连接', async () => {
  const decoders: MockVideoDecoder[] = [];
  let fetchCount = 0;
  let renderedFrames = 0;
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const fetchImpl: typeof fetch = async () => {
    fetchCount += 1;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        streamController = controller;
      },
    });
    return new Response(body, { status: 200 });
  };

  const handle = startAndroidVideoStream({
    src: '/api/video/android',
    nonce: 2,
    clientId: 'tab-2',
    fetchImpl,
    createDecoder: (init) => {
      const decoder = new MockVideoDecoder(init);
      decoder.onDecode = (_chunk, current) => { current.emitFrame(); };
      decoders.push(decoder);
      return decoder;
    },
    createEncodedChunk: createMockChunk,
    reconnectDelaysMs: [20],
    maxDecoderRecoveries: 2,
    onFrame: () => { renderedFrames += 1; },
    onStatus: () => undefined,
    onError: (cause) => assert.fail(`偶发解码错不应导致流失败：${String(cause)}`),
  });

  await waitUntil(() => streamController !== null);
  streamController!.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_CONFIG, 0n, new Uint8Array([1, 2, 3])));
  streamController!.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_KEY_FRAME, 100n, new Uint8Array([4, 5])));
  await waitUntil(() => renderedFrames === 1);

  // 触发首次解码器异步报错：应原地重建新解码器。
  decoders[0]!.fail(new Error('EncodingError: transient decode error'));
  assert.equal(decoders.length, 2, '应立即创建新的 VideoDecoder');
  assert.equal(decoders[0]?.state, 'closed');
  assert.equal(decoders[1]?.state, 'configured');

  // 重建后收到非关键帧必须跳过，直到下一个关键帧到来才继续解码（并自动拼回缓存的 codecConfig）。
  streamController!.enqueue(buildScrcpyPacket(0n, 200n, new Uint8Array([6, 7])));
  streamController!.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_KEY_FRAME, 300n, new Uint8Array([8, 9])));
  await waitUntil(() => renderedFrames === 2);

  assert.equal(fetchCount, 1, '单次解码器自愈不应重新发起 HTTP 请求');
  assert.equal(decoders[1]?.decodedChunks.length, 1);
  assert.equal(decoders[1]?.decodedChunks[0]?.type, 'key');
  assert.equal(decoders[1]?.decodedChunks[0]?.byteLength, 5, '关键帧应附带缓存的 SPS/PPS codecConfig');

  handle.dispose();
});

test('VideoDecoder 连续报错超过恢复阈值时强制断开 HTTP 流并自动重连', async () => {
  const decoders: MockVideoDecoder[] = [];
  const abortEvents: boolean[] = [];
  const cancelCounts: number[] = [];
  let renderedFrames = 0;

  let callIndex = 0;
  const fetchImpl: typeof fetch = async (_input, init) => {
    const idx = callIndex++;
    abortEvents[idx] = false;
    cancelCounts[idx] = 0;
    init?.signal?.addEventListener('abort', () => { abortEvents[idx] = true; });

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_CONFIG, 0n, new Uint8Array([1, 2])));
        controller.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_KEY_FRAME, 10n, new Uint8Array([3, 4])));
      },
      cancel() {
        cancelCounts[idx] += 1;
      },
    });
    return new Response(body, { status: 200 });
  };

  const handle = startAndroidVideoStream({
    src: '/api/video/android',
    nonce: 3,
    clientId: 'tab-3',
    fetchImpl,
    createDecoder: (init) => {
      const decoder = new MockVideoDecoder(init);
      const decoderIndex = decoders.length;
      decoder.onDecode = (_chunk, current) => {
        if (decoderIndex === 0) {
          // 第一条连接中的解码器立刻报错，且 maxDecoderRecoveries=0 强制升级为断流重连。
          current.fail(new Error('Decoder crashed'));
          return;
        }
        current.emitFrame();
      };
      decoders.push(decoder);
      return decoder;
    },
    createEncodedChunk: createMockChunk,
    hardwareAccelerationOrder: ['prefer-software'],
    maxDecoderRecoveries: 0,
    reconnectDelaysMs: [20],
    onFrame: () => { renderedFrames += 1; },
    onStatus: () => undefined,
    onError: (cause) => assert.fail(`自动重连后不应失败：${String(cause)}`),
  });

  await waitUntil(() => renderedFrames === 1);
  assert.equal(abortEvents[0], true, '解码器连续失败后必须强制 abort 旧连接');
  assert.equal(cancelCounts[0], 1, '解码器连续失败后必须强制 cancel 旧 reader');
  assert.equal(decoders[0]?.state, 'closed');

  handle.dispose();
});

test('解码积压跳过非关键帧后，屏蔽同 GOP 后续非关键帧直到下一个关键帧恢复', async () => {
  const decoders: MockVideoDecoder[] = [];
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;

  const fetchImpl: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { streamController = controller; },
  }), { status: 200 });

  const handle = startAndroidVideoStream({
    src: '/api/video/android',
    nonce: 4,
    clientId: 'tab-4',
    fetchImpl,
    createDecoder: (init) => {
      const decoder = new MockVideoDecoder(init);
      decoders.push(decoder);
      return decoder;
    },
    createEncodedChunk: createMockChunk,
    onFrame: () => undefined,
    onStatus: () => undefined,
    onError: () => undefined,
  });

  await waitUntil(() => streamController !== null);
  const decoder = decoders[0]!;

  // 正常送入首关键帧
  streamController!.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_KEY_FRAME, 100n, new Uint8Array([1])));
  await waitUntil(() => decoder.decodedChunks.length === 1);

  // 模拟解码队列积压：跳过第一个 delta 帧
  decoder.decodeQueueSize = 3;
  streamController!.enqueue(buildScrcpyPacket(0n, 200n, new Uint8Array([2])));
  await new Promise((resolve) => setTimeout(resolve, 20));

  // 即使队列立刻降回 0，紧跟其后的同 GOP delta 帧也绝不能送进解码器
  decoder.decodeQueueSize = 0;
  streamController!.enqueue(buildScrcpyPacket(0n, 300n, new Uint8Array([3])));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(decoder.decodedChunks.length, 1, '丢弃 delta 帧后不得继续送入后续依赖 delta 帧');

  // 下一个关键帧到来后恢复解码
  streamController!.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_KEY_FRAME, 400n, new Uint8Array([4])));
  await waitUntil(() => decoder.decodedChunks.length === 2);
  assert.equal(decoder.decodedChunks[1]?.type, 'key');

  handle.dispose();
});

test('会话已终止类 409 立刻失败不重试，瞬时占用 409 允许自动重连', async () => {
  const statuses: VideoStreamStatus[] = [];
  const errors: unknown[] = [];
  let fatalCalls = 0;

  const fatalHandle = startAndroidVideoStream({
    src: '/api/video/android',
    nonce: 5,
    clientId: 'tab-5',
    fetchImpl: async () => {
      fatalCalls += 1;
      return new Response(JSON.stringify({ error: '当前不是 Android 会话' }), { status: 409 });
    },
    createDecoder: (init) => new MockVideoDecoder(init),
    createEncodedChunk: createMockChunk,
    reconnectDelaysMs: [10, 10],
    onFrame: () => undefined,
    onStatus: (status) => statuses.push(status),
    onError: (cause) => errors.push(cause),
  });

  await waitUntil(() => errors.length === 1);
  assert.equal(fatalCalls, 1, '会话已终止的 409 不应盲目重试');
  assert.equal(statuses.at(-1), 'failed');
  fatalHandle.dispose();

  let transientCalls = 0;
  let rendered = 0;
  const retryHandle = startAndroidVideoStream({
    src: '/api/video/android',
    nonce: 6,
    clientId: 'tab-6',
    fetchImpl: async () => {
      transientCalls += 1;
      if (transientCalls === 1) {
        return new Response(JSON.stringify({ error: '该设备实时画面已被另一个连接占用' }), { status: 409 });
      }
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_KEY_FRAME, 10n, new Uint8Array([9])));
        },
      }), { status: 200 });
    },
    createDecoder: (init) => {
      const decoder = new MockVideoDecoder(init);
      decoder.onDecode = (_chunk, current) => { current.emitFrame(); };
      return decoder;
    },
    createEncodedChunk: createMockChunk,
    reconnectDelaysMs: [15],
    onFrame: () => { rendered += 1; },
    onStatus: () => undefined,
    onError: (cause) => assert.fail(`瞬时占用重连成功不应报错：${String(cause)}`),
  });

  await waitUntil(() => rendered === 1);
  assert.equal(transientCalls, 2);
  retryHandle.dispose();
});

test('从 Annex-B SPS 精确解析 H.264 codec 字符串，并按 Electron 与浏览器区分加速优先级', () => {
  // 4 字节起始码 + High Profile 4.1 (0x64 0x00 0x29)
  assert.equal(
    extractAvcCodecFromAnnexB(new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x29, 0xac])),
    'avc1.640029',
  );
  // 3 字节起始码 + Main Profile 4.0 (0x4D 0x40 0x28)
  assert.equal(
    extractAvcCodecFromAnnexB(new Uint8Array([0, 0, 1, 0x27, 0x4d, 0x40, 0x28])),
    'avc1.4D4028',
  );
  assert.equal(extractAvcCodecFromAnnexB(new Uint8Array([0, 0, 0, 1, 0x68, 0xee])), null);

  assert.deepEqual(
    defaultHardwareAccelerationOrder('Mozilla/5.0 Chrome/156.0 Electron/45.3.2 Safari/537.36'),
    ['no-preference', 'prefer-hardware', 'prefer-software'],
  );
  assert.deepEqual(
    defaultHardwareAccelerationOrder('Mozilla/5.0 Chrome/134.0.0.0 Safari/537.36'),
    ['prefer-software', 'no-preference', 'prefer-hardware'],
  );
});

test('首帧解码模式报错与动态 SPS 变更时自动切换加速模式并更新 codec', async () => {
  const decoders: MockVideoDecoder[] = [];
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  let renderedMeta: { codec: string; hardwareAcceleration: string } | null = null;

  const fetchImpl: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { streamController = controller; },
  }), { status: 200 });

  const handle = startAndroidVideoStream({
    src: '/api/video/android',
    nonce: 7,
    clientId: 'tab-7',
    fetchImpl,
    hardwareAccelerationOrder: ['prefer-software', 'no-preference'],
    createDecoder: (init) => {
      const decoder = new MockVideoDecoder(init);
      decoder.onDecode = (_chunk, current) => {
        const cfg = current.configuredWith.at(-1);
        if (cfg?.hardwareAcceleration === 'prefer-software') {
          // 模拟 Windows Electron 下 prefer-software 无法解码 H.264，触发自动切换到 no-preference。
          current.fail(new Error('EncodingError: software decoder unsupported'));
          return;
        }
        current.emitFrame();
      };
      decoders.push(decoder);
      return decoder;
    },
    createEncodedChunk: createMockChunk,
    onFrame: (_frame, meta) => { renderedMeta = meta; },
    onStatus: () => undefined,
    onError: (cause) => assert.fail(`切换加速模式后不应报错：${String(cause)}`),
  });

  await waitUntil(() => streamController !== null);
  // 发送 High Profile 4.1 SPS 配置包
  streamController!.enqueue(buildScrcpyPacket(
    SCRCPY_PACKET_FLAG_CONFIG,
    0n,
    new Uint8Array([0, 0, 0, 1, 0x67, 0x64, 0x00, 0x29, 0xac]),
  ));
  // 第一个关键帧在 prefer-software 下失败并自动切换为 no-preference
  streamController!.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_KEY_FRAME, 100n, new Uint8Array([0, 0, 0, 1, 0x65])));
  // 下一个关键帧由 no-preference + avc1.640029 正常解出
  streamController!.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_KEY_FRAME, 200n, new Uint8Array([0, 0, 0, 1, 0x65])));

  await waitUntil(() => renderedMeta !== null);
  assert.deepEqual(renderedMeta, { codec: 'avc1.640029', hardwareAcceleration: 'no-preference' });

  handle.dispose();
});

test('持续黑帧可主动切换加速模式，全部模式耗尽后通知上层降级预览', async () => {
  const decoders: MockVideoDecoder[] = [];
  let streamController: ReadableStreamDefaultController<Uint8Array> | null = null;
  const fetchImpl: typeof fetch = async () => new Response(new ReadableStream<Uint8Array>({
    start(controller) { streamController = controller; },
  }), { status: 200 });

  const handle = startAndroidVideoStream({
    src: '/api/video/android',
    nonce: 8,
    clientId: 'tab-8',
    fetchImpl,
    hardwareAccelerationOrder: ['no-preference', 'prefer-software'],
    createDecoder: (init) => {
      const decoder = new MockVideoDecoder(init);
      decoders.push(decoder);
      return decoder;
    },
    createEncodedChunk: createMockChunk,
    onFrame: () => undefined,
    onStatus: () => undefined,
    onError: () => undefined,
  });

  await waitUntil(() => streamController !== null);
  assert.equal(decoders[0]?.configuredWith[0]?.hardwareAcceleration, 'no-preference');
  assert.equal(handle.reportBlackFrame(), true);
  assert.equal(decoders[1]?.configuredWith[0]?.hardwareAcceleration, 'prefer-software');
  assert.equal(handle.reportBlackFrame(), false, '没有更多候选模式时应返回 false');
  handle.dispose();

  // 所有模式均解码失败且重试耗尽后触发 onFallbackNeeded
  let fallbackTriggered = false;
  const failingHandle = startAndroidVideoStream({
    src: '/api/video/android',
    nonce: 9,
    clientId: 'tab-9',
    fetchImpl: async () => new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(buildScrcpyPacket(SCRCPY_PACKET_FLAG_KEY_FRAME, 10n, new Uint8Array([1, 2])));
      },
    }), { status: 200 }),
    hardwareAccelerationOrder: ['no-preference'],
    maxDecoderRecoveries: 0,
    reconnectDelaysMs: [],
    createDecoder: (init) => {
      const decoder = new MockVideoDecoder(init);
      decoder.onDecode = (_chunk, current) => { current.fail(new Error('EncodingError')); };
      return decoder;
    },
    createEncodedChunk: createMockChunk,
    onFrame: () => undefined,
    onStatus: () => undefined,
    onError: () => undefined,
    onFallbackNeeded: () => { fallbackTriggered = true; },
  });

  await waitUntil(() => fallbackTriggered);
  failingHandle.dispose();
});
