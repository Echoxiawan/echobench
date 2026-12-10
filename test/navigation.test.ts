import assert from 'node:assert/strict';
import test from 'node:test';
import { isInternalAppUrl } from '../electron/navigation.js';

const appUrl = 'http://127.0.0.1:4710';

test('只允许同源地址留在 Electron 应用窗口', () => {
  assert.equal(isInternalAppUrl('http://127.0.0.1:4710/', appUrl), true);
  assert.equal(isInternalAppUrl('http://127.0.0.1:4710/api/health', appUrl), true);
  assert.equal(isInternalAppUrl('http://127.0.0.1:4711/', appUrl), false);
  assert.equal(isInternalAppUrl('http://localhost:4710/', appUrl), false);
  assert.equal(isInternalAppUrl('https://127.0.0.1:4710/', appUrl), false);
});

test('拒绝用 userinfo 或主机名前缀伪装成本地源的 URL', () => {
  assert.equal(isInternalAppUrl('http://127.0.0.1:4710@evil.example/', appUrl), false);
  assert.equal(isInternalAppUrl('http://127.0.0.1:4710.evil.example/', appUrl), false);
  assert.equal(isInternalAppUrl('http://user:pass@127.0.0.1:4710/', appUrl), false);
  assert.equal(isInternalAppUrl('not a URL', appUrl), false);
});
