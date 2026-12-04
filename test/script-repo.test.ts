import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
  ScriptRepoManager,
  parseGitPorcelain,
  resolveSafeRepoPath,
  sanitizeScriptForRepo,
} from '../server/script-repo.js';
import type { ProjectScript } from '../src/types.js';

const execFileAsync = promisify(execFile);

const sampleScript: ProjectScript = {
  version: 1,
  name: '01-登录成功',
  platform: 'android',
  capabilities: {
    udid: 'PRIVATE-DEVICE-001',
    appPackage: 'com.demo.app',
    appActivity: '.MainActivity',
  },
  steps: [
    {
      id: 's1',
      action: 'tap',
      description: '点击登录',
      target: {
        label: '登录',
        mode: 'coordinate',
        coordinate: { xRatio: 0.5, yRatio: 0.5 },
      },
    },
  ],
};

test('resolveSafeRepoPath 拦截路径穿越与 .git 目录访问', () => {
  const safe = resolveSafeRepoPath('/tmp/repo', 'android/01-auth/01-login.yaml');
  assert.equal(safe.relativePath, 'android/01-auth/01-login.yaml');
  assert.throws(() => resolveSafeRepoPath('/tmp/repo', '../secret.yaml'), /非法脚本路径/);
  assert.throws(() => resolveSafeRepoPath('/tmp/repo', '.git/config'), /非法脚本路径/);
  assert.throws(() => resolveSafeRepoPath('/tmp/repo', '/etc/passwd'), /相对路径/);
});

test('sanitizeScriptForRepo 默认保留录制设备 udid，显式开启时可剥离', () => {
  const kept = sanitizeScriptForRepo(sampleScript);
  assert.equal(kept.capabilities.udid, 'PRIVATE-DEVICE-001');
  assert.equal(kept.capabilities.appPackage, 'com.demo.app');

  const cleaned = sanitizeScriptForRepo(sampleScript, true);
  assert.equal(cleaned.capabilities.udid, undefined);
  assert.equal(cleaned.capabilities.appPackage, 'com.demo.app');
  assert.equal(sampleScript.capabilities.udid, 'PRIVATE-DEVICE-001');
});

test('parseGitPorcelain 正确解析新增与修改文件', () => {
  const parsed = parseGitPorcelain('?? android/01-login.yaml\n M ios/02-pay.yaml\nA  android/03-home.yaml\n');
  assert.deepEqual(parsed, [
    { path: 'android/01-login.yaml', state: 'untracked' },
    { path: 'ios/02-pay.yaml', state: 'modified' },
    { path: 'android/03-home.yaml', state: 'added' },
  ]);
});

test('ScriptRepoManager 完整协作闭环：A 克隆写入并推送 → B 克隆拉取并读取（无私人 UDID）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'echobench-repo-test-'));
  const bareRemote = join(root, 'remote.git');
  const dataA = join(root, 'user-a');
  const dataB = join(root, 'user-b');
  try {
    await execFileAsync('git', ['init', '--bare', bareRemote]);

    // 测试同学 A：克隆远端、保存脚本（自动剥离个人 udid）、提交并推送
    const repoA = new ScriptRepoManager({ dataDir: dataA });
    const initA = await repoA.initOrClone({
      remoteUrl: bareRemote,
      localDir: join(dataA, 'cases'),
      authorName: 'QA-Alice',
      authorEmail: 'alice@example.com',
    });
    assert.equal(initA.ok, true);

    const saved = await repoA.saveScript({
      relativePath: 'android/01-auth/01-login',
      script: sampleScript,
      stripPrivateDevice: true,
    });
    assert.equal(saved.relativePath, 'android/01-auth/01-login.yaml');

    const treeBeforePush = await repoA.getTree();
    assert.equal(treeBeforePush.files.length, 1);
    assert.equal(treeBeforePush.files[0].gitStatus, 'untracked');
    assert.equal(treeBeforePush.files[0].appId, 'com.demo.app');

    const pushed = await repoA.push('feat(cases): 新增登录用例');
    assert.equal(pushed.ok, true);
    assert.equal(pushed.pushed, true);
    assert.ok(pushed.commitHash);
    assert.equal(pushed.status.hasChanges, false);

    // 测试同学 B：克隆同一统一仓库，验证能读到 A 推送的用例且已去除 A 的私人 udid
    const repoB = new ScriptRepoManager({ dataDir: dataB });
    const initB = await repoB.initOrClone({
      remoteUrl: bareRemote,
      localDir: join(dataB, 'cases'),
      authorName: 'QA-Bob',
      authorEmail: 'bob@example.com',
    });
    assert.equal(initB.ok, true);

    const treeB = await repoB.getTree();
    assert.equal(treeB.files.length, 1);
    assert.equal(treeB.files[0].relativePath, 'android/01-auth/01-login.yaml');
    assert.equal(treeB.files[0].gitStatus, 'clean');

    const loaded = await repoB.readScript('android/01-auth/01-login.yaml');
    assert.equal(loaded.script.name, '01-登录成功');
    assert.equal(loaded.script.capabilities.udid, undefined);
    assert.equal(loaded.script.capabilities.appPackage, 'com.demo.app');

    // A 再新增一条并推送，B 一键拉取即可同步
    await repoA.saveScript({
      relativePath: 'android/01-auth/02-logout.yaml',
      script: { ...sampleScript, name: '02-退出登录' },
    });
    await repoA.push('feat(cases): 新增退出登录用例');

    const pulledB = await repoB.pull();
    assert.equal(pulledB.ok, true);
    const treeBAfterPull = await repoB.getTree();
    assert.deepEqual(
      treeBAfterPull.files.map((f) => f.relativePath),
      ['android/01-auth/01-login.yaml', 'android/01-auth/02-logout.yaml'],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
