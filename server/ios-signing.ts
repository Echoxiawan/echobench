import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const CACHE_TTL = 60_000;
let certificateCache: { at: number; teams: Map<string, string> } | null = null;

export interface SigningIdentity {
  hash: string;
  name: string;
  teamId: string;
  signingId?: string;
}

export interface ProfileSummary {
  name: string;
  teamId: string;
  appId: string;
  expiresAt: number;
  devices: string[];
  certSha1s: string[];
  path: string;
}

export interface SigningCandidate {
  teamId: string;
  identity: string;
  profile?: ProfileSummary;
  score: number;
  reason: string;
}

export interface SigningSelection {
  teamId: string;
  signingId: string;
  wdaBundleId: string;
  allowProvisioning: boolean;
  candidate: SigningCandidate;
}

interface Cache {
  at: number;
  identities: SigningIdentity[];
  profiles: ProfileSummary[];
}

let cache: Cache | null = null;

export function parseIdentities(stdout: string): SigningIdentity[] {
  const identities: SigningIdentity[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const match = line.match(/^\s*\d+\)\s+([0-9A-F]{40})\s+"(Apple Development|iPhone Developer): (.*?) \(([A-Z0-9]{10})\)"/);
    if (!match) continue;
    // 括号里的值是证书个人标识，不一定等于团队 ID；readIdentities 会用证书 OU 覆盖。
    const base: SigningIdentity = { hash: match[1], name: match[3].trim(), teamId: match[4] };
    if (match[2] !== 'Apple Development') base.signingId = match[2];
    identities.push(base);
  }
  return identities;
}

export function extractTeamFromSubject(subject: string): string {
  const normalized = subject.replace(/\s*=\s*/g, '=');
  for (const raw of normalized.split(/[/,]/)) {
    const token = raw.trim();
    if (token.startsWith('OU=')) return token.slice(3).trim();
  }
  return '';
}

async function readIdentities(): Promise<SigningIdentity[]> {
  const { stdout } = await exec('security', ['find-identity', '-v', '-p', 'codesigning'], { timeout: 5000, maxBuffer: 2 * 1024 * 1024 });
  const identities = parseIdentities(String(stdout));
  const teams = await certificateTeams().catch(() => new Map<string, string>());
  for (const identity of identities) {
    const team = teams.get(identity.hash.toUpperCase());
    if (team) identity.teamId = team;
  }
  return identities;
}

async function certificateTeams(): Promise<Map<string, string>> {
  if (certificateCache && Date.now() - certificateCache.at < CACHE_TTL) return certificateCache.teams;
  const { stdout } = await exec('security', ['find-certificate', '-a', '-p'], { timeout: 15_000, maxBuffer: 16 * 1024 * 1024 });
  const blocks = String(stdout).match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  const teams = new Map<string, string>();
  const infos = await Promise.all(blocks.map(async (pem) => {
    try { return await opensslCertificateInfo(pem); } catch { return null; }
  }));
  for (const info of infos) {
    if (info?.sha1 && info.team) teams.set(info.sha1, info.team);
  }
  certificateCache = { at: Date.now(), teams };
  return teams;
}

function opensslCertificateInfo(pem: string): Promise<{ sha1: string; team: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn('openssl', ['x509', '-noout', '-fingerprint', '-sha1', '-subject'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    let error = '';
    child.stdout.on('data', (chunk: Buffer) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk: Buffer) => { error += chunk.toString(); });
    child.once('error', reject);
    child.once('close', (code) => {
      if (code !== 0) return reject(new Error(error || `openssl exited ${code}`));
      let sha1 = '';
      let subject = '';
      for (const line of output.split(/\r?\n/)) {
        const lower = line.toLowerCase();
        if (lower.startsWith('sha1 fingerprint') || lower.startsWith('sha-1 fingerprint')) {
          sha1 = line.split('=').slice(1).join('=').replace(/[^0-9A-Fa-f]/g, '').toUpperCase();
        }
        if (lower.startsWith('subject=')) subject = line.slice('subject='.length);
      }
      resolve({ sha1, team: extractTeamFromSubject(subject) });
    });
    child.stdin.end(pem);
  });
}

export function parseProfile(decoded: string, path: string): ProfileSummary | null {
  const teamId = decoded.match(/<key>TeamIdentifier<\/key>\s*<array>\s*<string>([^<]+)<\/string>/)?.[1] ?? '';
  const name = decoded.match(/<key>Name<\/key>\s*<string>([^<]*)<\/string>/)?.[1] ?? '';
  const appId = decoded.match(/<key>application-identifier<\/key>\s*<string>([^<]*)<\/string>/)?.[1] ?? '';
  const expires = decoded.match(/<key>ExpirationDate<\/key>\s*<date>([^<]*)<\/date>/)?.[1] ?? '';
  if (!teamId || !expires) return null;
  const devicesBlock = decoded.match(/<key>ProvisionedDevices<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] ?? '';
  const devices = [...devicesBlock.matchAll(/<string>([^<]+)<\/string>/g)].map((match) => match[1]);
  const certBlock = decoded.match(/<key>DeveloperCertificates<\/key>\s*<array>([\s\S]*?)<\/array>/)?.[1] ?? '';
  const certSha1s = [...certBlock.matchAll(/<data>([\s\S]*?)<\/data>/g)]
    .map((match) => createHash('sha1').update(Buffer.from(match[1].replace(/\s/g, ''), 'base64')).digest('hex').toUpperCase());
  const expiresAt = Date.parse(expires);
  return {
    name,
    teamId,
    appId,
    expiresAt: Number.isFinite(expiresAt) ? expiresAt : 0,
    devices,
    certSha1s,
    path,
  };
}

export function scoreCandidate(identity: SigningIdentity, profile: ProfileSummary | undefined, deviceId: string, bundleId?: string): SigningCandidate {
  const deviceIncluded = Boolean(profile?.devices.includes(deviceId));
  const wildcard = profile ? /(^|\.)\*$/.test(profile.appId) : false;
  const appIdSuffix = profile ? profile.appId.slice(profile.appId.indexOf('.') + 1) : '';
  const appMatch = Boolean(profile && bundleId && (wildcard || appIdSuffix.startsWith(bundleId) || bundleId.startsWith(appIdSuffix.replace(/\*$/, ''))));
  const future = Boolean(profile && profile.expiresAt > Date.now());
  const certIncluded = !profile || profile.certSha1s.length === 0 || profile.certSha1s.includes(identity.hash.toUpperCase());
  const score = profile && !future
    ? -100
    : !certIncluded
      ? -200
      : (deviceIncluded ? 100 : 0) + (appMatch ? 60 : 0) + (wildcard ? 20 : 0) + (future ? 20 : 0) + (profile ? 10 : 0);
  const reasons: string[] = [];
  if (profile) reasons.push(future ? 'profile 有效' : 'profile 已过期');
  if (profile && !certIncluded) reasons.push('profile 不包含该证书');
  if (deviceIncluded) reasons.push('设备已包含');
  if (appMatch) reasons.push('App ID 匹配');
  if (wildcard) reasons.push('通配 App ID');
  if (!profile) reasons.push('无 profile，允许自动注册');
  return {
    teamId: identity.teamId,
    identity: identity.name,
    profile,
    score,
    reason: reasons.join(' / '),
  };
}

export function chooseSigning(identities: SigningIdentity[], profiles: ProfileSummary[], deviceId: string, bundleId?: string): SigningSelection | null {
  if (identities.length === 0) return null;
  const candidates: SigningCandidate[] = [];
  for (const identity of identities) {
    const teamProfiles = profiles.filter((profile) => profile.teamId === identity.teamId);
    // 没有可用 profile 时仍可依靠自动注册，保留一个无 profile 候选作为兜底。
    candidates.push(scoreCandidate(identity, undefined, deviceId, bundleId));
    let best: SigningCandidate | null = null;
    for (const profile of teamProfiles) {
      const candidate = scoreCandidate(identity, profile, deviceId, bundleId);
      if (!best || candidate.score > best.score) best = candidate;
    }
    if (best && best.score >= 0) candidates.push(best);
  }
  candidates.sort((left, right) => right.score - left.score || left.teamId.localeCompare(right.teamId));
  const winner = candidates[0];
  if (!winner) return null;
  const matchedIdentity = identities.find((id) => id.teamId === winner.teamId && id.name === winner.identity);
  return {
    teamId: winner.teamId,
    signingId: matchedIdentity?.signingId ?? 'Apple Development',
    wdaBundleId: deriveWdaBundleId(winner.teamId),
    allowProvisioning: true,
    candidate: winner,
  };
}

export async function detectIosSigning(deviceId: string, bundleId?: string): Promise<SigningSelection | null> {
  if (process.platform !== 'darwin') return null;
  const data = await loadSigningData();
  return chooseSigning(data.identities, data.profiles, deviceId, bundleId);
}

/** 从应用列表输出中提取所有 WebDriverAgentRunner 包名（去掉 .xctrunner 后缀，去重）。 */
export function parseInstalledWdaBundleIds(raw: string): string[] {
  return [...new Set([...raw.matchAll(/([A-Za-z0-9_.-]*WebDriverAgentRunner(?:\.xctrunner)?)/gi)]
    .map((m) => m[1].replace(/\.xctrunner$/i, '').trim())
    .filter((id) => id.includes('.')))];
}

/**
 * 多个 WDA 共存时挑选最可能拉起成功的那个：
 * 1. 该设备上次成功拉起的 WDA（历史记录最可靠）；
 * 2. EchoBench 自己签名安装的 WDA（与当前选择的本机证书一致，最可能有效）；
 * 3. 其他工具的自定义包名；
 * 4. 兜底 facebook 官方默认包名。
 * excluded 中的包名（本进程内已拉起失败过）直接跳过；全部被排除时返回 null 表示需要重装。
 */
export function pickPreferredWdaBundleId(candidates: string[], lastWorking?: string | null, excluded?: ReadonlySet<string>): string | null {
  const usable = excluded?.size ? candidates.filter((id) => !excluded.has(id)) : candidates;
  if (usable.length === 0) return null;
  if (lastWorking && usable.includes(lastWorking)) return lastWorking;
  const own = usable.find((id) => /^com\.echobench\./i.test(id));
  if (own) return own;
  const preferred = usable.find((id) => !/^com\.facebook\./i.test(id));
  return preferred ?? usable[0];
}

/** 扫描真机上是否已预装 WebDriverAgentRunner，返回去掉 .xctrunner 后缀的 WDA Bundle ID。 */
export function parseInstalledWdaBundleId(raw: string): string | null {
  return pickPreferredWdaBundleId(parseInstalledWdaBundleIds(raw));
}

interface WdaStateFile { devices?: Record<string, { bundleId?: unknown; okAt?: unknown }> }

function wdaStatePath(): string {
  const dataDir = process.env.ECHOBENCH_DATA_DIR?.trim() || join(homedir(), '.echobench');
  return join(dataDir, 'wda-state.json');
}

/** 读取该设备上次成功拉起的 WDA 包名。 */
export async function readLastWorkingWda(udid: string): Promise<string | null> {
  try {
    const parsed = JSON.parse(await readFile(wdaStatePath(), 'utf8')) as WdaStateFile;
    const bundleId = parsed.devices?.[udid]?.bundleId;
    return typeof bundleId === 'string' && bundleId ? bundleId : null;
  } catch { return null; }
}

/** 记录该设备最近一次成功拉起/安装的 WDA 包名，下次连接优先复用；失败不影响连接流程。 */
export async function writeLastWorkingWda(udid: string, bundleId: string): Promise<void> {
  try {
    const path = wdaStatePath();
    let state: WdaStateFile = {};
    try { state = JSON.parse(await readFile(path, 'utf8')) as WdaStateFile; } catch { /* 首次写入。 */ }
    state.devices = { ...(state.devices ?? {}), [udid]: { bundleId, okAt: Date.now() } };
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, JSON.stringify(state, null, 2));
  } catch { /* 记录失败不影响连接。 */ }
}

/** 本进程内拉起失败过的 WDA 包名（udid → bundleIds），避免同一失效 WDA 被反复尝试、每次都白等启动超时。 */
const wdaLaunchFailures = new Map<string, Set<string>>();

/** 预装拉起超时（runner 进程未能启动 HTTP 服务）的错误特征。 */
const PREINSTALL_LAUNCH_TIMEOUT_PATTERN = /Failed to start the preinstalled WebDriverAgent in \d+\s*ms/i;

/**
 * 本进程内确认"预装拉起方式"整体不可用的设备。
 * 预装拉起主路径走 RemoteXPC 后台启动；隧道缺失时 Appium 回退 devicectl 前台启动，
 * 而 Xcode 27 DDI 下 runner 无法后台化、HTTP 服务不起，必然超时——与 WDA 包名无关，
 * 因此按设备记忆，避免每次连接都白等一次启动超时。
 */
const preinstallUnusableDevices = new Set<string>();

/**
 * 检测 Appium RemoteXPC 隧道注册表是否可用。
 * iOS 17+ 真机的预装 WDA 拉起依赖该隧道（sudo ... driver run xcuitest tunnel-creation 创建）；
 * 未创建时预装拉起注定失败，调用方应直接走签名安装路径。
 */
export async function isRemoteXpcTunnelAvailable(): Promise<boolean> {
  if (process.platform !== 'darwin') return false;
  // appium-ios-remotexpc 把隧道注册表端口写入 strongbox（env-paths: ~/Library/Application Support/appium-xcuitest-driver-nodejs/strongbox）。
  const portFile = join(homedir(), 'Library', 'Application Support', 'appium-xcuitest-driver-nodejs', 'strongbox', 'tunnelRegistryPort');
  let port: number;
  try {
    const raw = await readFile(portFile, 'utf8');
    port = Number.parseInt(raw.replace(/[^0-9]/g, ''), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  } catch { return false; }
  return new Promise<boolean>((resolve) => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(1500);
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}

export function markWdaLaunchFailed(udid: string, bundleId: string): void {
  const set = wdaLaunchFailures.get(udid) ?? new Set<string>();
  set.add(bundleId);
  wdaLaunchFailures.set(udid, set);
}

export async function detectInstalledWda(udid: string): Promise<string | null> {
  if (process.platform !== 'darwin' || !udid) return null;
  const lastWorking = await readLastWorkingWda(udid);
  const excluded = wdaLaunchFailures.get(udid);
  const pick = (raw: string) => pickPreferredWdaBundleId(parseInstalledWdaBundleIds(raw), lastWorking, excluded);
  // 1. 优先尝试 ideviceinstaller（兼容 iOS 15/16/17/18+ USB 真机）。
  //    ideviceinstaller >= 1.2 改为子命令语法 `list`（旧版 `-l` 已报 invalid option），
  //    因此先试新版语法，失败再回退旧版 `-l`，两者全失败才落到 devicectl。
  for (const args of [['-u', udid, 'list', '--all'], ['-u', udid, '-l']]) {
    try {
      const { stdout } = await exec('ideviceinstaller', args, { timeout: 8000, maxBuffer: 4 * 1024 * 1024 });
      // 命令成功即代表设备通信正常：返回挑选结果（可能为 null），无需再试其他工具。
      return pick(String(stdout));
    } catch { /* 语法不兼容或未安装 ideviceinstaller 时尝试下一种方式。 */ }
  }
  // 2. 尝试 Xcode devicectl（兼容 iOS 17+ 真机；冷启动较慢，超时放宽到 15 秒）
  try {
    const { stdout } = await exec('xcrun', ['devicectl', 'device', 'info', 'apps', '--device', udid, '--json-output', '-'], { timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
    return pick(String(stdout));
  } catch { /* devicectl 不可用或设备版本低于 iOS 17 时忽略。 */ }
  return null;
}

/** 自动发现完整 Xcode Developer 目录，防止新电脑 xcode-select 指向 CommandLineTools 导致 xcodebuild 失败。 */
export function resolveXcodeDeveloperDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (process.platform !== 'darwin') return undefined;
  const current = env.DEVELOPER_DIR?.trim();
  if (current && existsSync(join(current, 'usr', 'bin', 'xcodebuild'))) return current;
  const standard = '/Applications/Xcode.app/Contents/Developer';
  if (existsSync(join(standard, 'usr', 'bin', 'xcodebuild'))) return standard;
  return undefined;
}

async function loadSigningData(): Promise<{ identities: SigningIdentity[]; profiles: ProfileSummary[] }> {
  if (cache && Date.now() - cache.at < CACHE_TTL) return cache;
  const identities = await readIdentities().catch(() => []);
  const profiles = await readProfiles().catch(() => []);
  cache = { at: Date.now(), identities, profiles };
  return cache;
}

async function readProfiles(): Promise<ProfileSummary[]> {
  const dirs = [
    join(homedir(), 'Library', 'Developer', 'Xcode', 'UserData', 'Provisioning Profiles'),
    join(homedir(), 'Library', 'MobileDevice', 'Provisioning Profiles'),
  ];
  const profiles: ProfileSummary[] = [];
  for (const dir of dirs) {
    let files: string[];
    try { files = await readdir(dir); } catch { continue; }
    for (const file of files) {
      if (!file.endsWith('.mobileprovision')) continue;
      const path = join(dir, file);
      try {
        const { stdout } = await exec('security', ['cms', '-D', '-i', path], { timeout: 5000, maxBuffer: 4 * 1024 * 1024 });
        const summary = parseProfile(String(stdout), path);
        if (summary) profiles.push(summary);
      } catch { /* 跳过损坏或无法解码的 profile。 */ }
    }
  }
  return profiles;
}

import { isIosSimulator } from './devices.js';
import { windowsWda } from './windows-ios.js';
import type { SessionConfig, SessionState } from '../src/types.js';

export interface AutoIosWdaDeps {
  isSimulator?: (udid: string) => Promise<boolean>;
  detectInstalledWda?: (udid: string) => Promise<string | null>;
  detectSigning?: (udid: string, bundleId?: string) => Promise<SigningSelection | null>;
  persistWda?: (udid: string, bundleId: string) => Promise<void>;
  isTunnelAvailable?: () => Promise<boolean>;
  log?: (level: 'info' | 'warn', message: string, detail?: unknown) => void;
}

/**
 * 统一的 iOS 连接自适应策略（同时覆盖单设备、多端同步与批量回放）：
 * 0. Windows 平台：通过内置 go-ios 拉起手机已装 WDA 并转发 8100/9100，直连 WDA；
 * 1. macOS 模拟器：免真机签名直接建立会话；
 * 2. macOS 真机已预装 WDA：优先 usePreinstalledWDA 直接拉起（换新电脑无 Apple ID 也能连）；
 * 3. macOS 真机未装 WDA 或预装 WDA 过期失效：自动选择本机最佳证书 + 唯一 WDA Bundle ID 重新编译签名安装。
 */
export async function createIosSessionWithAutoWda(
  baseConfig: SessionConfig,
  createSession: (config: SessionConfig) => Promise<SessionState>,
  deps: AutoIosWdaDeps = {},
): Promise<SessionState> {
  const checkSim = deps.isSimulator ?? isIosSimulator;
  const checkWda = deps.detectInstalledWda ?? detectInstalledWda;
  const checkSigning = deps.detectSigning ?? detectIosSigning;
  const persistWda = deps.persistWda ?? writeLastWorkingWda;
  const checkTunnel = deps.isTunnelAvailable ?? isRemoteXpcTunnelAvailable;
  const log = deps.log ?? (() => undefined);

  if (process.platform === 'win32') {
    const localWdaPort = baseConfig.wdaLocalPort ?? 8100;
    const localMjpegPort = baseConfig.mjpegServerPort ?? 9100;
    const handle = await windowsWda.start({
      udid: baseConfig.deviceId,
      localWdaPort,
      localMjpegPort,
      wdaBundleId: baseConfig.wdaBundleId,
      platformVersion: baseConfig.platformVersion,
    });
    try {
      log('info', 'Windows 已拉起真机 WDA，直连 WDA 创建会话', {
        deviceId: baseConfig.deviceId,
        wdaUrl: handle.wdaUrl,
        mjpegServerPort: handle.localMjpegPort,
        wdaBundleId: handle.bundleId,
      });
      return await createSession({
        ...baseConfig,
        wdaDirectUrl: handle.wdaUrl,
        wdaLocalPort: handle.localWdaPort,
        mjpegServerPort: handle.localMjpegPort,
        wdaBundleId: handle.bundleId,
      });
    } catch (cause) {
      await windowsWda.stop(baseConfig.deviceId);
      throw cause;
    }
  }

  if (await checkSim(baseConfig.deviceId)) {
    log('info', '检测到 iOS 模拟器，免真机签名直接启动 WDA', { deviceId: baseConfig.deviceId });
    return createSession({
      ...baseConfig,
      usePreinstalledWDA: false,
      allowProvisioning: false,
    });
  }

  const userSpecifiedSigning = Boolean(baseConfig.xcodeOrgId?.trim());
  const installedWda = !userSpecifiedSigning ? await checkWda(baseConfig.deviceId).catch(() => null) : null;

  if (installedWda) {
    // 预装拉起依赖 RemoteXPC 隧道（iOS 17+）；隧道未创建时 Appium 只能回退 devicectl 前台启动，
    // 而 Xcode 27 DDI 下 runner 无法后台化、HTTP 服务不起，必然白等启动超时后再回退重装。
    // 因此隧道不可用（或本进程内已确认超时失败）时直接走签名安装路径，本机有证书时仅十几秒。
    const tunnelReady = await checkTunnel().catch(() => false);
    if (!tunnelReady) {
      log('info', 'RemoteXPC 隧道未创建，跳过预装 WDA 拉起，直接签名安装（如需免签名拉起，请先运行：sudo node node_modules/appium/index.js driver run xcuitest tunnel-creation）', {
        deviceId: baseConfig.deviceId,
        wdaBundleId: installedWda,
      });
    } else if (preinstallUnusableDevices.has(baseConfig.deviceId)) {
      log('info', '此前预装 WDA 拉起已超时失败，本次直接签名安装 WDA', {
        deviceId: baseConfig.deviceId,
        wdaBundleId: installedWda,
      });
    } else {
      log('info', '检测到真机已预装 WDA，优先尝试免签名直接拉起', {
        deviceId: baseConfig.deviceId,
        wdaBundleId: installedWda,
      });
      try {
        const session = await createSession({
          ...baseConfig,
          usePreinstalledWDA: true,
          wdaBundleId: baseConfig.wdaBundleId || installedWda,
          // 预装 WDA 拉起通常 5–20 秒；失效时不要干等默认 120 秒，快速回退重装（重装仅需十几秒）。
          wdaLaunchTimeout: 60_000,
        });
        await persistWda(baseConfig.deviceId, installedWda);
        return session;
      } catch (cause) {
        const reason = cause instanceof Error ? cause.message : String(cause);
        markWdaLaunchFailed(baseConfig.deviceId, installedWda);
        if (PREINSTALL_LAUNCH_TIMEOUT_PATTERN.test(reason)) preinstallUnusableDevices.add(baseConfig.deviceId);
        log('warn', '预装 WDA 拉起失败（可能签名已过期），自动回退为重新签名安装 WDA', {
          deviceId: baseConfig.deviceId,
          wdaBundleId: installedWda,
          reason,
        });
      }
    }
  }

  const signedConfig: SessionConfig = { ...baseConfig, usePreinstalledWDA: false };
  if (!userSpecifiedSigning) {
    const selection = await checkSigning(baseConfig.deviceId, baseConfig.bundleId).catch(() => null);
    if (selection) {
      signedConfig.xcodeOrgId = selection.teamId;
      signedConfig.xcodeSigningId = selection.signingId;
      if (!signedConfig.wdaBundleId) signedConfig.wdaBundleId = selection.wdaBundleId;
      signedConfig.allowProvisioning = true;
      log('info', '自动选择本机 WDA 签名团队并安装 WDA', {
        teamId: selection.teamId,
        signingId: selection.signingId,
        identity: selection.candidate.identity,
        score: selection.candidate.score,
        reason: selection.candidate.reason,
        profile: selection.candidate.profile?.name,
        wdaBundleId: signedConfig.wdaBundleId,
      });
    } else {
      log('warn', '未在当前电脑找到可用的 Apple Development 证书，且手机未预装可用 WDA');
    }
  }

  const session = await createSession(signedConfig);
  // 重装成功同样记录，下次连接直接命中该 WDA，跳过签名检测与安装。
  if (signedConfig.wdaBundleId) await persistWda(baseConfig.deviceId, signedConfig.wdaBundleId);
  return session;
}

function deriveWdaBundleId(teamId?: string): string {
  // 统一使用团队派生的固定 WDA 包名，与被测 app 无关。
  // 若随被测 app 派生，不同用例会安装不同的 WDA，设备上多个 development WDA 互相挤占，
  // 单设备、多端同步与批量回放交替使用时每次都要重新安装。
  const suffix = (teamId ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return suffix ? `com.echobench.${suffix}.WebDriverAgentRunner` : 'com.echobench.WebDriverAgentRunner';
}
