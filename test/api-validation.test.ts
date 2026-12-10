import assert from 'node:assert/strict';
import test from 'node:test';
import { HttpError, mapApiError, readJsonBody, validateAttachSessionRequest, validateBatchStartRequest, validateSessionConfig } from '../server/api-validation.js';

test('无效 WDA URL 和批量启动参数按客户端错误拒绝', () => {
  assert.throws(
    () => validateSessionConfig({ platform: 'ios', deviceId: 'device-1', wdaDirectUrl: 'http://[' }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
  assert.throws(
    () => validateBatchStartRequest({ platform: 'invalid', devices: [] }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
  assert.throws(
    () => validateBatchStartRequest({ platform: 'android', dispatchMode: 'matrix', devices: [], cases: [], liveStream: false }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
});

test('会话配置校验平台、设备 ID、端口和未知字段', () => {
  const valid = validateSessionConfig({ platform: 'android', deviceId: '  emulator-5554  ', systemPort: 8200 });
  assert.equal(valid.deviceId, 'emulator-5554');
  assert.equal(valid.systemPort, 8200);
  assert.throws(
    () => validateSessionConfig({ platform: 'android', deviceId: ' ', systemPort: 70000 }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
  assert.throws(
    () => validateSessionConfig({ platform: 'android', deviceId: 'device-1', shellCommand: 'unexpected' }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
});

test('附加会话校验 HTTP 地址、平台、Session ID 和 MJPEG 端口', () => {
  const valid = validateAttachSessionRequest({
    appiumUrl: ' https://127.0.0.1:4723/ ',
    sessionId: ' session-1 ',
    platform: 'ios',
    mjpegPort: 9100,
  });
  assert.equal(valid.appiumUrl, 'https://127.0.0.1:4723/');
  assert.equal(valid.sessionId, 'session-1');
  assert.throws(
    () => validateAttachSessionRequest({ appiumUrl: 'file:///tmp/appium', sessionId: 'x', platform: 'android' }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
  assert.throws(
    () => validateAttachSessionRequest({ appiumUrl: 'http://localhost:4723', sessionId: 'x', platform: 'android', mjpegPort: 1.5 }),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
});

test('JSON 请求体按 UTF-8 字节数限制到 10MB，并拒绝无效 JSON', async () => {
  async function* chunks(value: string): AsyncGenerator<string> {
    yield value;
  }
  await assert.rejects(
    readJsonBody(chunks('{invalid}')),
    (error: unknown) => error instanceof HttpError && error.status === 400,
  );
  await assert.rejects(
    readJsonBody(chunks('{"value":"ok"}'), String(10 * 1024 * 1024 + 1)),
    (error: unknown) => error instanceof HttpError && error.status === 413,
  );
  const unicodeBody = `{"value":"${'🟢'.repeat(2_700_000)}"}`;
  assert.ok(unicodeBody.length < 10 * 1024 * 1024);
  await assert.rejects(
    readJsonBody(chunks(unicodeBody)),
    (error: unknown) => error instanceof HttpError && error.status === 413,
  );
});

test('将请求格式错误和 schema 错误映射为 400，保留内部错误为 500', () => {
  assert.deepEqual(mapApiError(new SyntaxError('bad json')), { status: 400, message: '请求 JSON 格式无效' });
  assert.deepEqual(mapApiError(new HttpError(413, '请求内容超过 10MB')), { status: 413, message: '请求内容超过 10MB' });
  assert.deepEqual(mapApiError(new Error('内部错误')), { status: 500, message: '内部错误' });
});
