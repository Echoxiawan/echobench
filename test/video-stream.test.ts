import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { VideoStreamManager, type AndroidVideoSource } from '../server/video-stream.js';

class MockServerResponse extends EventEmitter {
  statusCode = 0;
  headers: Record<string, string> = {};
  headersSent = false;
  writableEnded = false;
  destroyed = false;
  writtenChunks: Buffer[] = [];
  endedBody = '';
  backpressured = false;

  writeHead(status: number, headers: Record<string, string> = {}): this {
    this.statusCode = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }

  write(chunk: Buffer | string): boolean {
    if (this.destroyed || this.writableEnded) return false;
    this.writtenChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    return !this.backpressured;
  }

  end(chunk?: Buffer | string): this {
    if (chunk !== undefined) {
      this.endedBody += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : chunk;
    }
    this.writableEnded = true;
    this.emit('finish');
    return this;
  }

  destroy(): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.emit('close');
    return this;
  }

  closeFromClient(): void {
    this.destroyed = true;
    this.emit('close');
  }

  triggerDrain(): void {
    this.backpressured = false;
    this.emit('drain');
  }
}

async function waitUntil(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail('等待条件超时');
}

test('不同客户端并发请求同一设备时返回 409，客户端断开后立即释放流表', async () => {
  let openedCount = 0;
  let teardownCount = 0;
  const streams: PassThrough[] = [];

  const manager = new VideoStreamManager({
    openAndroidSource: async (): Promise<AndroidVideoSource> => {
      openedCount += 1;
      const stream = new PassThrough();
      streams.push(stream);
      return {
        stream,
        teardown: async () => { teardownCount += 1; },
      };
    },
  });

  const first = new MockServerResponse();
  await manager.streamAndroid('emulator-5554', first as unknown as ServerResponse, { clientId: 'client-A' });
  assert.equal(first.statusCode, 200);
  assert.equal(openedCount, 1);

  // 第二个不同客户端应收到 409
  const second = new MockServerResponse();
  await manager.streamAndroid('emulator-5554', second as unknown as ServerResponse, { clientId: 'client-B' });
  assert.equal(second.statusCode, 409);
  assert.match(second.endedBody, /已被另一个连接占用/);
  assert.equal(openedCount, 1);

  // 第一个客户端关闭连接后，服务端应释放流表，随后新客户端可以正常建立连接
  first.closeFromClient();
  await waitUntil(() => teardownCount === 1);

  const third = new MockServerResponse();
  await manager.streamAndroid('emulator-5554', third as unknown as ServerResponse, { clientId: 'client-B' });
  assert.equal(third.statusCode, 200);
  assert.equal(openedCount, 2);

  await manager.close();
  assert.equal(teardownCount, 2);
});

test('同一客户端重连时自动释放旧流并接管，避免重连竞态误报 409', async () => {
  let teardownCount = 0;
  const manager = new VideoStreamManager({
    openAndroidSource: async (): Promise<AndroidVideoSource> => ({
      stream: new PassThrough(),
      teardown: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
        teardownCount += 1;
      },
    }),
  });

  const first = new MockServerResponse();
  await manager.streamAndroid('emulator-5554', first as unknown as ServerResponse, { clientId: 'same-tab' });
  assert.equal(first.statusCode, 200);

  // 模拟旧 TCP 连接尚未触发 close 时，同一页面重连请求已到达
  const reconnect = new MockServerResponse();
  await manager.streamAndroid('emulator-5554', reconnect as unknown as ServerResponse, { clientId: 'same-tab' });
  assert.equal(first.destroyed, true, '旧连接必须被强制销毁');
  assert.equal(teardownCount, 1, '旧流必须先完整清理完毕');
  assert.equal(reconnect.statusCode, 200, '同客户端重连应成功而非报 409');

  await manager.close();
  assert.equal(teardownCount, 2);
});

test('客户端持续背压停摆超过阈值时，服务端主动断开僵尸连接并释放设备流', async () => {
  let teardownCount = 0;
  let activeStream: PassThrough | null = null;

  const manager = new VideoStreamManager({
    openAndroidSource: async (): Promise<AndroidVideoSource> => {
      activeStream = new PassThrough();
      return {
        stream: activeStream,
        teardown: async () => { teardownCount += 1; },
      };
    },
  });

  const zombie = new MockServerResponse();
  zombie.backpressured = true;

  await manager.streamAndroid('emulator-5554', zombie as unknown as ServerResponse, {
    clientId: 'client-zombie',
    backpressureTimeoutMs: 40,
  });
  assert.equal(zombie.statusCode, 200);

  // 推送数据触发背压，且永不触发 drain，模拟客户端读流循环异常退出但未关闭 HTTP 连接
  activeStream!.write(Buffer.from([1, 2, 3, 4]));

  await waitUntil(() => zombie.destroyed && teardownCount === 1);

  // 僵尸连接被清理后，即使另一个新客户端来连接也不会再遭遇 409
  const next = new MockServerResponse();
  await manager.streamAndroid('emulator-5554', next as unknown as ServerResponse, { clientId: 'client-fresh' });
  assert.equal(next.statusCode, 200);

  await manager.close();
  assert.equal(teardownCount, 2);
});

test('启动阶段等待设备视频通道时客户端提前断开，不泄漏随后打开的资源也不抛出 500', async () => {
  let resolveSource: ((source: AndroidVideoSource) => void) | null = null;
  let teardownCount = 0;
  let openCalls = 0;
  const openedStream = new PassThrough();

  const manager = new VideoStreamManager({
    openAndroidSource: () => {
      openCalls += 1;
      if (openCalls === 1) {
        return new Promise<AndroidVideoSource>((resolve) => {
          resolveSource = resolve;
        });
      }
      return Promise.resolve({
        stream: new PassThrough(),
        teardown: async () => { teardownCount += 1; },
      });
    },
  });

  const aborted = new MockServerResponse();
  const pending = manager.streamAndroid('emulator-5554', aborted as unknown as ServerResponse, { clientId: 'client-cancel' });

  await waitUntil(() => resolveSource !== null);
  // 客户端在首包就绪前取消请求
  aborted.closeFromClient();

  // 底层稍后才返回已打开的 source
  resolveSource!({
    stream: openedStream,
    teardown: async () => { teardownCount += 1; },
  });

  // 不应向外抛错，且必须立即 teardown 刚打开的 source 并释放流表
  await pending;
  assert.equal(teardownCount, 1);
  assert.equal(openedStream.destroyed, true);

  // 同一个 manager 的流表已清空，后续连接可正常建立
  const healthy = new MockServerResponse();
  await manager.streamAndroid('emulator-5554', healthy as unknown as ServerResponse, { clientId: 'client-ok' });
  assert.equal(healthy.statusCode, 200);
  await manager.close();
  assert.equal(teardownCount, 2);
});

test('多虚拟屏设备自动采集前台焦点 display_id，前台切屏时主动结束旧流并切到新屏', async () => {
  const openedDisplayIds: number[] = [];
  const notifiedDisplays: number[] = [];
  let teardownCount = 0;
  let currentFocus = { displayId: 8, displayIds: [0, 8, 9], reason: 'currentFocusNonZero', focusedPackage: 'com.android.settings' };

  const manager = new VideoStreamManager({
    detectDisplayInfo: async () => currentFocus,
    onAndroidDisplayChange: (_deviceId, displayId) => { notifiedDisplays.push(displayId); },
    openAndroidSource: async (_deviceId, options): Promise<AndroidVideoSource> => {
      openedDisplayIds.push(options.displayId ?? 0);
      return {
        stream: new PassThrough(),
        teardown: async () => { teardownCount += 1; },
      };
    },
  });

  const first = new MockServerResponse();
  await manager.streamAndroid('emulator-5554', first as unknown as ServerResponse, {
    clientId: 'tab-display',
    displayWatchIntervalMs: 0,
  });
  assert.equal(first.statusCode, 200);
  assert.deepEqual(openedDisplayIds, [8]);
  assert.deepEqual(notifiedDisplays, [8]);
  assert.equal(manager.getAndroidDisplayId('emulator-5554'), 8);

  // 模拟用户在模拟器中切到 display 9 的另一个标签页 App
  currentFocus = { displayId: 9, displayIds: [0, 8, 9], reason: 'topFocusedDisplayId', focusedPackage: 'com.tencent.mm' };
  await manager.syncAndroidDisplay('emulator-5554');
  await waitUntil(() => first.writableEnded && teardownCount === 1);
  assert.equal(manager.getAndroidDisplayId('emulator-5554'), null);

  // 前端收到流结束后自动重连，服务端应立即拉起 display 9 的新流
  const second = new MockServerResponse();
  await manager.streamAndroid('emulator-5554', second as unknown as ServerResponse, {
    clientId: 'tab-display',
    displayWatchIntervalMs: 0,
  });
  assert.equal(second.statusCode, 200);
  assert.deepEqual(openedDisplayIds, [8, 9]);
  assert.deepEqual(notifiedDisplays, [8, 9]);
  assert.equal(manager.getAndroidDisplayId('emulator-5554'), 9);

  await manager.close();
  assert.equal(teardownCount, 2);
});
