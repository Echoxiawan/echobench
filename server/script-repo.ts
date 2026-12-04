import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { parseScript, stringifyScript } from '../electron/script.js';
import type {
  ProjectScript,
  ScriptRepoConfig,
  ScriptRepoFile,
  ScriptRepoStatus,
  ScriptRepoSyncResult,
  ScriptRepoTree,
} from '../src/types.js';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);
const naturalCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
const IGNORED_DIRS = new Set(['.git', 'node_modules', '.DS_Store', 'dist', 'release', '.idea', '.vscode']);

export interface ScriptRepoManagerOptions {
  dataDir?: string;
}

export function defaultScriptRepoDataDir(explicit?: string): string {
  return explicit?.trim() || process.env.ECHOBENCH_DATA_DIR?.trim() || join(homedir(), '.echobench');
}

export function defaultScriptRepoLocalDir(dataDir?: string): string {
  return join(defaultScriptRepoDataDir(dataDir), 'script-repo');
}

export function expandRepoDir(input: string, dataDir?: string): string {
  const trimmed = input.trim();
  if (!trimmed) return defaultScriptRepoLocalDir(dataDir);
  if (trimmed === '~') return homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(homedir(), trimmed.slice(2));
  }
  return resolve(trimmed);
}

/** 校验并规范化仓库内相对路径，严防路径穿越或触碰 .git 目录。 */
export function resolveSafeRepoPath(localDir: string, rawRelativePath: string): { relativePath: string; absolutePath: string } {
  const normalized = rawRelativePath
    .trim()
    .replaceAll('\\', '/')
    .replace(/^\/+/, '');
  if (!normalized) throw new Error('脚本相对路径不能为空');
  if (isAbsolute(rawRelativePath.trim())) throw new Error('请使用仓库内的相对路径，不要输入绝对路径');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.length === 0) throw new Error('脚本相对路径不能为空');
  if (segments.some((seg) => seg === '.' || seg === '..' || seg === '.git')) {
    throw new Error('非法脚本路径：不允许包含 .. 或 .git 目录');
  }
  const cleanRel = segments.join('/');
  const rootAbs = resolve(localDir);
  const abs = resolve(rootAbs, ...segments);
  const relBack = relative(rootAbs, abs);
  if (!relBack || relBack.startsWith('..') || isAbsolute(relBack)) {
    throw new Error('非法脚本路径：超出脚本库目录范围');
  }
  return { relativePath: cleanRel, absolutePath: abs };
}

/** 生成用于写入仓库的脚本副本：默认保留录制设备 UDID 便于溯源，按需才移除。 */
export function sanitizeScriptForRepo(script: ProjectScript, stripPrivateDevice = false): ProjectScript {
  const cloned = structuredClone(script);
  if (stripPrivateDevice && cloned.capabilities) {
    delete cloned.capabilities.udid;
  }
  return cloned;
}

export class ScriptRepoManager {
  private readonly dataDir: string;
  private readonly configPath: string;

  constructor(options: ScriptRepoManagerOptions = {}) {
    this.dataDir = defaultScriptRepoDataDir(options.dataDir);
    this.configPath = join(this.dataDir, 'script-repo.json');
  }

  async getConfig(): Promise<ScriptRepoConfig> {
    const fallback: ScriptRepoConfig = {
      remoteUrl: '',
      branch: '',
      localDir: defaultScriptRepoLocalDir(this.dataDir),
      authorName: '',
      authorEmail: '',
    };
    try {
      const raw = await readFile(this.configPath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<ScriptRepoConfig>;
      return {
        remoteUrl: typeof parsed.remoteUrl === 'string' ? parsed.remoteUrl.trim() : '',
        branch: typeof parsed.branch === 'string' ? parsed.branch.trim() : '',
        localDir: typeof parsed.localDir === 'string' && parsed.localDir.trim()
          ? expandRepoDir(parsed.localDir, this.dataDir)
          : fallback.localDir,
        authorName: typeof parsed.authorName === 'string' ? parsed.authorName.trim() : '',
        authorEmail: typeof parsed.authorEmail === 'string' ? parsed.authorEmail.trim() : '',
      };
    } catch {
      return fallback;
    }
  }

  async saveConfig(patch: Partial<ScriptRepoConfig>): Promise<ScriptRepoConfig> {
    const current = await this.getConfig();
    const next: ScriptRepoConfig = {
      remoteUrl: patch.remoteUrl !== undefined ? patch.remoteUrl.trim() : current.remoteUrl,
      branch: patch.branch !== undefined ? patch.branch.trim() : current.branch,
      localDir: patch.localDir !== undefined
        ? expandRepoDir(patch.localDir, this.dataDir)
        : current.localDir,
      authorName: patch.authorName !== undefined ? patch.authorName.trim() : (current.authorName ?? ''),
      authorEmail: patch.authorEmail !== undefined ? patch.authorEmail.trim() : (current.authorEmail ?? ''),
    };
    await mkdir(dirname(this.configPath), { recursive: true });
    await writeFile(this.configPath, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    await chmod(this.configPath, 0o600).catch(() => undefined);
    return next;
  }

  async getStatus(): Promise<ScriptRepoStatus> {
    const config = await this.getConfig();
    const gitVersion = await this.detectGitVersion();
    const gitAvailable = Boolean(gitVersion);
    const localDir = config.localDir;
    const dirExists = existsSync(localDir);
    const isGitRepo = dirExists && existsSync(join(localDir, '.git'));
    const configured = Boolean(config.remoteUrl || isGitRepo);

    if (!gitAvailable) {
      return {
        gitAvailable: false,
        configured,
        initialized: dirExists,
        isGitRepo,
        localDir,
        remoteUrl: config.remoteUrl,
        branch: config.branch,
        changedFiles: [],
        hasChanges: false,
        error: '未检测到本机 Git，请先安装 Git 后重启 EchoBench',
      };
    }

    if (!isGitRepo) {
      return {
        gitAvailable: true,
        gitVersion,
        configured,
        initialized: dirExists,
        isGitRepo: false,
        localDir,
        remoteUrl: config.remoteUrl,
        branch: config.branch,
        changedFiles: [],
        hasChanges: false,
      };
    }

    let branch = config.branch;
    let remoteUrl = config.remoteUrl;
    let changedFiles: string[] = [];
    let lastCommit: string | undefined;

    try {
      const b = await this.git(localDir, ['rev-parse', '--abbrev-ref', 'HEAD'], 8_000);
      if (b.stdout.trim() && b.stdout.trim() !== 'HEAD') branch = b.stdout.trim();
    } catch { /* 空仓库尚未有首个 commit。 */ }

    try {
      const r = await this.git(localDir, ['remote', 'get-url', 'origin'], 8_000);
      if (r.stdout.trim()) remoteUrl = r.stdout.trim();
    } catch { /* 纯本地仓库无 origin。 */ }

    try {
      const st = await this.git(localDir, ['status', '--porcelain=v1', '-uall'], 8_000);
      changedFiles = parseGitPorcelain(st.stdout).map((item) => item.path);
    } catch { /* 忽略状态解析异常。 */ }

    try {
      const log = await this.git(localDir, ['log', '-1', '--format=%h %s (%cr)'], 8_000);
      if (log.stdout.trim()) lastCommit = log.stdout.trim();
    } catch { /* 尚无 commit。 */ }

    return {
      gitAvailable: true,
      gitVersion,
      configured: true,
      initialized: true,
      isGitRepo: true,
      localDir,
      remoteUrl,
      branch,
      changedFiles,
      hasChanges: changedFiles.length > 0,
      lastCommit,
    };
  }

  /** 一键初始化或克隆 Git 仓库（支持任意 GitLab / GitHub / Gitee / 自建仓库地址）。 */
  async initOrClone(patch?: Partial<ScriptRepoConfig>): Promise<ScriptRepoSyncResult> {
    const config = patch ? await this.saveConfig(patch) : await this.getConfig();
    const gitVersion = await this.detectGitVersion();
    if (!gitVersion) {
      throw new Error('未检测到本机 Git，请先安装 Git（macOS: xcode-select --install，Windows: winget install Git.Git）');
    }

    const localDir = config.localDir;
    const isExistingGit = existsSync(join(localDir, '.git'));

    if (isExistingGit) {
      if (config.remoteUrl) {
        const hasOrigin = await this.git(localDir, ['remote', 'get-url', 'origin'], 8_000).then(() => true).catch(() => false);
        if (hasOrigin) {
          await this.git(localDir, ['remote', 'set-url', 'origin', config.remoteUrl], 8_000);
        } else {
          await this.git(localDir, ['remote', 'add', 'origin', config.remoteUrl], 8_000);
        }
      }
      if (config.branch) {
        await this.git(localDir, ['fetch', 'origin', config.branch], 60_000).catch(() => undefined);
        const switched = await this.git(localDir, ['checkout', config.branch], 15_000).then(() => true).catch(() => false);
        if (!switched) {
          await this.git(localDir, ['checkout', '-b', config.branch, `origin/${config.branch}`], 15_000)
            .catch(() => this.git(localDir, ['checkout', '-b', config.branch], 15_000));
        }
      }
      if (config.remoteUrl) {
        return this.pull();
      }
      const status = await this.getStatus();
      return { ok: true, message: '已连接到本地 Git 脚本库', status };
    }

    if (!config.remoteUrl) {
      await mkdir(localDir, { recursive: true });
      await this.git(localDir, ['init', ...(config.branch ? ['-b', config.branch] : [])], 15_000);
      const status = await this.getStatus();
      return { ok: true, message: '已初始化本地 Git 脚本库（尚未配置远端地址）', status };
    }

    // 检查目标目录是否已存在且非空
    if (existsSync(localDir)) {
      const entries = await readdir(localDir);
      if (entries.length > 0) {
        throw new Error(`目标目录已存在且不为空（${localDir}），请选择空目录或已存在的 Git 仓库目录`);
      }
    } else {
      await mkdir(dirname(localDir), { recursive: true });
    }

    const cloneArgs = ['clone', ...(config.branch ? ['-b', config.branch] : []), config.remoteUrl, localDir];
    logger.info('repo', '开始克隆脚本库', { localDir, branch: config.branch || 'default' });
    await this.git(dirname(localDir), cloneArgs, 120_000);
    const status = await this.getStatus();
    return {
      ok: true,
      message: `已成功克隆仓库到 ${localDir}`,
      status,
    };
  }

  /** 拉取远端最新用例。 */
  async pull(): Promise<ScriptRepoSyncResult> {
    const config = await this.getConfig();
    const localDir = config.localDir;
    if (!existsSync(join(localDir, '.git'))) {
      throw new Error('脚本库尚未初始化，请先点击「连接 / 克隆仓库」');
    }
    const remoteUrl = await this.git(localDir, ['remote', 'get-url', 'origin'], 8_000)
      .then((res) => res.stdout.trim())
      .catch(() => '');
    if (!remoteUrl) {
      const status = await this.getStatus();
      return { ok: true, message: '当前为纯本地仓库，未配置远端 origin', status };
    }

    const currentBranch = await this.resolveActiveBranch(localDir, config.branch);
    logger.info('repo', '拉取脚本库最新变更', { localDir, branch: currentBranch || 'default' });
    try {
      const args = currentBranch
        ? ['pull', '--rebase', '--autostash', 'origin', currentBranch]
        : ['pull', '--rebase', '--autostash'];
      await this.git(localDir, args, 60_000);
    } catch (cause) {
      const detail = formatGitError(cause);
      // 若远端是全新空仓库，不视为错误
      if (/couldn't find remote ref|does not appear to be a git repository/i.test(detail) && /couldn't find remote ref/i.test(detail)) {
        const status = await this.getStatus();
        return { ok: true, message: '远端分支尚无提交，可直接保存脚本后提交推送', status };
      }
      throw new Error(`拉取最新脚本失败：${detail}`);
    }

    const status = await this.getStatus();
    return { ok: true, message: '已拉取远端最新脚本', status };
  }

  /** 一键暂存、提交并推送到远端统一仓库。 */
  async push(commitMessage: string): Promise<ScriptRepoSyncResult> {
    const config = await this.getConfig();
    const localDir = config.localDir;
    if (!existsSync(join(localDir, '.git'))) {
      throw new Error('脚本库尚未初始化，请先点击「连接 / 克隆仓库」');
    }
    const message = commitMessage.trim() || `chore(cases): 更新测试脚本 (${new Date().toISOString().slice(0, 16).replace('T', ' ')})`;

    await this.ensureCommitIdentity(localDir, config);
    await this.git(localDir, ['add', '-A'], 15_000);
    const st = await this.git(localDir, ['status', '--porcelain=v1'], 8_000);
    let commitHash: string | undefined;

    if (st.stdout.trim()) {
      await this.git(localDir, ['commit', '-m', message], 20_000);
      const rev = await this.git(localDir, ['rev-parse', '--short', 'HEAD'], 8_000);
      commitHash = rev.stdout.trim() || undefined;
    }

    const remoteUrl = await this.git(localDir, ['remote', 'get-url', 'origin'], 8_000)
      .then((res) => res.stdout.trim())
      .catch(() => '');
    if (!remoteUrl) {
      const status = await this.getStatus();
      return {
        ok: true,
        message: commitHash ? `已提交到本地仓库（${commitHash}），未配置远端地址故跳过推送` : '本地没有需要提交的改动',
        commitHash,
        pushed: false,
        status,
      };
    }

    const branch = await this.resolveActiveBranch(localDir, config.branch);
    const pushArgs = branch ? ['push', '-u', 'origin', branch] : ['push'];
    try {
      await this.git(localDir, pushArgs, 60_000);
    } catch (firstErr) {
      const firstDetail = formatGitError(firstErr);
      if (/non-fast-forward|fetch first|rejected/i.test(firstDetail)) {
        // 远端有新提交时自动 rebase 后重试推送
        await this.pull();
        await this.git(localDir, pushArgs, 60_000);
      } else {
        throw new Error(`推送到远端仓库失败：${firstDetail}`);
      }
    }

    const status = await this.getStatus();
    return {
      ok: true,
      message: commitHash ? `已提交并推送到远端仓库（${commitHash}）` : '已将本地提交同步推送到远端仓库',
      commitHash,
      pushed: true,
      status,
    };
  }

  /** 扫描脚本库全部目录与 YAML 文件，附带元数据与 Git 状态。 */
  async getTree(): Promise<ScriptRepoTree> {
    const status = await this.getStatus();
    if (!status.initialized || !existsSync(status.localDir)) {
      return { status, files: [], directories: [] };
    }

    const gitStatusMap = new Map<string, ScriptRepoFile['gitStatus']>();
    if (status.isGitRepo && status.gitAvailable) {
      try {
        const st = await this.git(status.localDir, ['status', '--porcelain=v1', '-uall'], 8_000);
        for (const entry of parseGitPorcelain(st.stdout)) {
          gitStatusMap.set(entry.path, entry.state);
        }
      } catch { /* 忽略 Git 状态读取失败。 */ }
    }

    const files: ScriptRepoFile[] = [];
    const dirSet = new Set<string>();
    await walkYamlFiles(status.localDir, '', files, dirSet, gitStatusMap);

    files.sort((a, b) => {
      const dirDiff = naturalCollator.compare(a.directory, b.directory);
      return dirDiff !== 0 ? dirDiff : naturalCollator.compare(a.fileName, b.fileName);
    });
    const directories = [...dirSet].sort((a, b) => naturalCollator.compare(a, b));
    return { status, files, directories };
  }

  async readScript(rawRelativePath: string): Promise<{ relativePath: string; script: ProjectScript; rawYaml: string }> {
    const config = await this.getConfig();
    const { relativePath, absolutePath } = resolveSafeRepoPath(config.localDir, rawRelativePath);
    const rawYaml = await readFile(absolutePath, 'utf8');
    const script = parseScript(rawYaml);
    return { relativePath, script, rawYaml };
  }

  async saveScript(input: {
    relativePath: string;
    script: ProjectScript;
    stripPrivateDevice?: boolean;
  }): Promise<{ relativePath: string; absolutePath: string }> {
    const config = await this.getConfig();
    let targetRel = input.relativePath.trim();
    if (!/\.ya?ml$/i.test(targetRel)) targetRel = `${targetRel}.yaml`;
    const { relativePath, absolutePath } = resolveSafeRepoPath(config.localDir, targetRel);
    const sanitized = sanitizeScriptForRepo(input.script, Boolean(input.stripPrivateDevice));
    const yamlContent = stringifyScript(sanitized);
    await mkdir(dirname(absolutePath), { recursive: true });
    await writeFile(absolutePath, yamlContent, 'utf8');
    logger.info('repo', '已保存脚本到统一仓库', { relativePath, platform: sanitized.platform, steps: sanitized.steps.length });
    return { relativePath, absolutePath };
  }

  async deleteScript(rawRelativePath: string): Promise<{ ok: boolean }> {
    const config = await this.getConfig();
    const { relativePath, absolutePath } = resolveSafeRepoPath(config.localDir, rawRelativePath);
    await rm(absolutePath, { force: true });
    logger.info('repo', '已从脚本库删除脚本', { relativePath });
    return { ok: true };
  }

  private async detectGitVersion(): Promise<string | undefined> {
    try {
      const { stdout } = await execFileAsync('git', ['--version'], { timeout: 3_000 });
      return String(stdout ?? '').trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private async resolveActiveBranch(localDir: string, preferred: string): Promise<string> {
    if (preferred.trim()) return preferred.trim();
    try {
      const res = await this.git(localDir, ['rev-parse', '--abbrev-ref', 'HEAD'], 5_000);
      const name = res.stdout.trim();
      return name && name !== 'HEAD' ? name : '';
    } catch {
      return '';
    }
  }

  private async ensureCommitIdentity(localDir: string, config: ScriptRepoConfig): Promise<void> {
    const name = config.authorName?.trim()
      || await this.git(localDir, ['config', 'user.name'], 5_000).then((r) => r.stdout.trim()).catch(() => '');
    const email = config.authorEmail?.trim()
      || await this.git(localDir, ['config', 'user.email'], 5_000).then((r) => r.stdout.trim()).catch(() => '');
    if (config.authorName?.trim()) {
      await this.git(localDir, ['config', 'user.name', config.authorName.trim()], 5_000);
    } else if (!name) {
      await this.git(localDir, ['config', 'user.name', 'EchoBench QA'], 5_000);
    }
    if (config.authorEmail?.trim()) {
      await this.git(localDir, ['config', 'user.email', config.authorEmail.trim()], 5_000);
    } else if (!email) {
      await this.git(localDir, ['config', 'user.email', 'qa@echobench.local'], 5_000);
    }
  }

  private async git(cwd: string, args: string[], timeout: number): Promise<{ stdout: string; stderr: string }> {
    const result = await execFileAsync('git', args, {
      cwd,
      timeout,
      maxBuffer: 4 * 1024 * 1024,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        LC_ALL: 'C',
      },
    });
    return {
      stdout: String(result.stdout ?? ''),
      stderr: String(result.stderr ?? ''),
    };
  }
}

export function parseGitPorcelain(stdout: string): Array<{ path: string; state: ScriptRepoFile['gitStatus'] }> {
  const results: Array<{ path: string; state: ScriptRepoFile['gitStatus'] }> = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const code = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    if (filePath.includes(' -> ')) filePath = filePath.split(' -> ').pop()!.trim();
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      filePath = filePath.slice(1, -1);
    }
    const cleanPath = filePath.replaceAll(sep, '/');
    const state: ScriptRepoFile['gitStatus'] = code === '??'
      ? 'untracked'
      : code.includes('A')
        ? 'added'
        : 'modified';
    results.push({ path: cleanPath, state });
  }
  return results;
}

async function walkYamlFiles(
  rootDir: string,
  relDir: string,
  files: ScriptRepoFile[],
  dirSet: Set<string>,
  gitStatusMap: Map<string, ScriptRepoFile['gitStatus']>,
): Promise<void> {
  const currentDir = relDir ? join(rootDir, ...relDir.split('/')) : rootDir;
  let entries: string[];
  try {
    entries = await readdir(currentDir);
  } catch {
    return;
  }

  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry) || entry.startsWith('.')) continue;
    const fullPath = join(currentDir, entry);
    let info;
    try {
      info = await stat(fullPath);
    } catch {
      continue;
    }
    const nextRel = relDir ? posix.join(relDir, entry) : entry;
    if (info.isDirectory()) {
      await walkYamlFiles(rootDir, nextRel, files, dirSet, gitStatusMap);
      continue;
    }
    if (!/\.ya?ml$/i.test(entry)) continue;
    if (relDir) dirSet.add(relDir);

    const gitStatus = gitStatusMap.get(nextRel) ?? 'clean';
    try {
      const content = await readFile(fullPath, 'utf8');
      const parsed = parseScript(content);
      const appId = parsed.platform === 'android'
        ? (parsed.capabilities.appPackage || undefined)
        : (parsed.capabilities.bundleId || undefined);
      files.push({
        relativePath: nextRel,
        directory: relDir,
        fileName: entry,
        name: parsed.name || entry,
        platform: parsed.platform,
        stepCount: parsed.steps.length,
        appId,
        updatedAt: info.mtime.toISOString(),
        gitStatus,
      });
    } catch (cause) {
      files.push({
        relativePath: nextRel,
        directory: relDir,
        fileName: entry,
        name: entry,
        platform: 'unknown',
        stepCount: 0,
        updatedAt: info.mtime.toISOString(),
        gitStatus,
        parseError: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }
}

function formatGitError(cause: unknown): string {
  const err = cause as { stderr?: string; stdout?: string; message?: string };
  const text = `${err?.stderr ?? ''}\n${err?.message ?? String(cause)}`.trim();
  if (/authentication failed|could not read username|permission denied \(publickey\)/i.test(text)) {
    return 'Git 鉴权失败，请确认已配置 SSH 密钥或本机 Git 凭据管理器（HTTPS 令牌）';
  }
  if (/conflict|merge conflict|could not apply/i.test(text)) {
    return '与远端存在文件冲突，请在本地目录解决冲突后重试';
  }
  const firstLine = text.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? 'Git 执行失败';
  return firstLine.slice(0, 240);
}
