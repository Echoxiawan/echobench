import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  compareVersions,
  digestMatches,
  downloadAsset,
  fetchLatestGitHubRelease,
  fetchLatestReleaseAssets,
  isNewerVersion,
  isPrerelease,
  parseGitHubReleaseApi,
  parseGitHubReleaseAtom,
  pickDownloadAsset,
  pickDownloadUrl,
  type FetchLike,
} from '../electron/update.js';

const atom = `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <link rel="alternate" type="text/html" href="https://github.com/Echoxiawan/echobench/releases/tag/v0.2.0"/>
    <id>tag:github.com,2008:Repository/1457545109/v0.1.9</id>
    <title>EchoBench 稳定版</title>
    <updated>2026-11-16T10:00:00Z</updated>
    <content type="html">&lt;h2&gt;更新&lt;/h2&gt;&lt;p&gt;内置 adb&amp;amp;修复更新检查&lt;/p&gt;</content>
  </entry>
</feed>`;

test('从 Release 链接解析 tag，并清理发布说明', () => {
  const release = parseGitHubReleaseAtom(atom);
  assert.equal(release?.tagName, 'v0.2.0');
  assert.equal(release?.htmlUrl, 'https://github.com/Echoxiawan/echobench/releases/tag/v0.2.0');
  assert.match(release?.body ?? '', /内置 adb&修复更新检查/);
});

test('Releases Atom 优先按语义化版本号选择最新版本，不受旧版本编辑时间干扰', () => {
  const release = parseGitHubReleaseAtom(`<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <entry>
    <link rel="alternate" href="https://github.com/Echoxiawan/echobench/releases/tag/v1.0.0"/>
    <id>tag:github.com,2008:Repository/1457545109/v1.0.0</id>
    <title>编辑过的旧版本</title>
    <updated>2026-12-02T10:00:00Z</updated>
    <content type="html">edited old</content>
  </entry>
  <entry>
    <link rel="alternate" href="https://github.com/Echoxiawan/echobench/releases/tag/v1.0.2"/>
    <id>tag:github.com,2008:Repository/1457545109/v1.0.2</id>
    <title>最新版本</title>
    <updated>2026-12-01T10:00:00Z</updated>
    <content type="html">new</content>
  </entry>
  <entry>
    <link rel="alternate" href="https://github.com/Echoxiawan/echobench/releases/tag/v1.1.0-beta.1"/>
    <id>tag:github.com,2008:Repository/1457545109/v1.1.0-beta.1</id>
    <title>预发布版</title>
    <updated>2026-12-03T10:00:00Z</updated>
    <content type="html">beta</content>
  </entry>
</feed>`);
  assert.equal(release?.tagName, 'v1.0.2');
  assert.equal(release?.htmlUrl, 'https://github.com/Echoxiawan/echobench/releases/tag/v1.0.2');
  assert.equal(release?.body, 'new');
});

test('语义化版本号正确比较正式版、预发布版与两段版本号', () => {
  assert.equal(isNewerVersion('v1.0.2', '1.0.1'), true);
  assert.equal(isNewerVersion('1.1', '1.0.9'), true);
  assert.equal(isNewerVersion('1.0.2', '1.0.2-beta.1'), true);
  assert.equal(isNewerVersion('1.0.2-beta.2', '1.0.2-beta.1'), true);
  assert.equal(isNewerVersion('1.0.2-beta.1', '1.0.2'), false);
  assert.equal(compareVersions('v1.0.2', '1.0.2'), 0);
  assert.equal(isPrerelease('1.0.2-rc.1'), true);
  assert.equal(isPrerelease('1.0.2'), false);
});

test('Atom 返回 403 时降级到 GitHub API，并显式禁用缓存', async () => {
  const requested: Array<{ url: string; cache?: RequestCache }> = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = String(input);
    requested.push({ url, cache: init?.cache });
    if (url.endsWith('.atom')) return new Response('', { status: 403 });
    return Response.json({
      tag_name: 'v0.2.0',
      html_url: 'https://github.com/Echoxiawan/echobench/releases/tag/v0.2.0',
      body: 'API fallback',
      assets: [],
    });
  };
  const release = await fetchLatestGitHubRelease(fetchImpl);
  assert.equal(release.tagName, 'v0.2.0');
  assert.deepEqual(requested.map((item) => item.url.endsWith('.atom')), [true, false]);
  assert.deepEqual(requested.map((item) => item.cache), ['no-store', 'no-store']);
});

test('Atom 与 GitHub API 均受限时降级到免配额 /releases/latest JSON 通道', async () => {
  const requested: string[] = [];
  const fetchImpl: FetchLike = async (input) => {
    const url = String(input);
    requested.push(url);
    if (url.endsWith('.atom')) return new Response('', { status: 503 });
    if (url.includes('api.github.com')) return new Response('', { status: 403 });
    return Response.json({
      tag_name: 'v1.0.2',
      update_url: '/Echoxiawan/echobench/releases/tag/v1.0.2',
    });
  };
  const release = await fetchLatestGitHubRelease(fetchImpl);
  assert.equal(release.tagName, 'v1.0.2');
  assert.equal(release.htmlUrl, 'https://github.com/Echoxiawan/echobench/releases/tag/v1.0.2');
  assert.equal(requested.length, 3);
});

test('解析 API 返回并按平台选择安装包', () => {
  const release = parseGitHubReleaseApi({
    tag_name: 'v0.2.0',
    html_url: 'https://github.com/Echoxiawan/echobench/releases/tag/v0.2.0',
    body: 'release',
    assets: [
      { name: 'EchoBench-0.2.0-mac-arm64.dmg', browser_download_url: 'https://example.com/app.dmg' },
      { name: 'EchoBench-0.2.0-win-x64.exe', browser_download_url: 'https://example.com/app.exe' },
    ],
  });
  assert.equal(pickDownloadUrl(release.assets, 'darwin'), 'https://example.com/app.dmg');
  assert.equal(pickDownloadUrl(release.assets, 'win32'), 'https://example.com/app.exe');
});


test('按平台挑选安装包时优先匹配当前架构，其余架构兜底', () => {
  const assets = [
    { name: 'EchoBench-1.2.6-mac-x64.dmg', browser_download_url: 'https://example.com/x64.dmg' },
    { name: 'EchoBench-1.2.6-mac-arm64.dmg', browser_download_url: 'https://example.com/arm64.dmg' },
  ];
  assert.equal(pickDownloadAsset(assets, 'darwin', 'arm64')?.browser_download_url, 'https://example.com/arm64.dmg');
  assert.equal(pickDownloadAsset(assets, 'darwin', 'x64')?.browser_download_url, 'https://example.com/x64.dmg');
  assert.equal(pickDownloadAsset(assets, 'darwin', 'ia32')?.browser_download_url, 'https://example.com/x64.dmg');
});

test('拉取 Release assets 时校验版本一致并保留 sha256 digest', async () => {
  const fetchImpl: FetchLike = async () => Response.json({
    tag_name: 'v1.2.6',
    html_url: 'https://github.com/Echoxiawan/echobench/releases/tag/v1.2.6',
    body: '',
    assets: [
      {
        name: 'EchoBench-1.2.6-mac-arm64.dmg',
        browser_download_url: 'https://example.com/EchoBench-1.2.6-mac-arm64.dmg',
        digest: 'sha256:abc',
      },
    ],
  });
  const assets = await fetchLatestReleaseAssets(fetchImpl, '1.2.6');
  assert.equal(assets[0]?.digest, 'sha256:abc');
  await assert.rejects(
    () => fetchLatestReleaseAssets(fetchImpl, '1.2.7'),
    /不一致/,
  );
});

test('digest 校验区分缺失、匹配、不匹配与非法格式', () => {
  const sha = createHash('sha256').update('payload').digest('hex');
  assert.equal(digestMatches(undefined, sha), null);
  assert.equal(digestMatches('', sha), null);
  assert.equal(digestMatches(`sha256:${sha}`, sha), true);
  assert.equal(digestMatches(`sha256:${sha.toUpperCase()}`, sha), true);
  assert.equal(digestMatches(`sha256:${'0'.repeat(64)}`, sha), false);
  assert.equal(digestMatches('md5:abc', sha), false);
});

test('流式下载计算 sha256 与进度，并拒绝不完整响应', async () => {
  const payload = new TextEncoder().encode('echobench-dmg-payload');
  const received: Uint8Array[] = [];
  const progress: Array<{ received: number; total: number | null }> = [];
  const outcome = await downloadAsset('https://example.com/app.dmg', {
    fetchImpl: async () => new Response(payload, {
      status: 200,
      headers: { 'content-length': String(payload.byteLength) },
    }),
    onProgress: (item) => progress.push(item),
    writeChunk: async (chunk) => { received.push(chunk); },
  });
  assert.equal(outcome.size, payload.byteLength);
  assert.equal(outcome.sha256, createHash('sha256').update(payload).digest('hex'));
  assert.deepEqual(Buffer.concat(received.map((chunk) => Buffer.from(chunk))), Buffer.from(payload));
  assert.deepEqual(progress.at(-1), { received: payload.byteLength, total: payload.byteLength });

  await assert.rejects(
    () => downloadAsset('https://example.com/app.dmg', {
      fetchImpl: async () => new Response(payload, {
        status: 200,
        headers: { 'content-length': String(payload.byteLength + 16) },
      }),
    }),
    /下载安装包不完整/,
  );
});
