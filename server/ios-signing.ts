import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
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
    wdaBundleId: deriveWdaBundleId(bundleId, winner.teamId),
    allowProvisioning: true,
    candidate: winner,
  };
}

export async function detectIosSigning(deviceId: string, bundleId?: string): Promise<SigningSelection | null> {
  if (process.platform !== 'darwin') return null;
  const data = await loadSigningData();
  return chooseSigning(data.identities, data.profiles, deviceId, bundleId);
}

/** 扫描真机上是否已预装 WebDriverAgentRunner，返回去掉 .xctrunner 后缀的 WDA Bundle ID。 */
export function parseInstalledWdaBundleId(raw: string): string | null {
  const matches = [...raw.matchAll(/([A-Za-z0-9_.-]*WebDriverAgentRunner(?:\.xctrunner)?)/gi)]
    .map((m) => m[1].replace(/\.xctrunner$/i, '').trim())
    .filter((id) => id.includes('.'));
  if (matches.length === 0) return null;
  // 优先选用 EchoBench/自定义包名，其次兜底 facebook 官方默认包名。
  const preferred = matches.find((id) => !/^com\.facebook\./i.test(id));
  return preferred ?? matches[0];
}

export async function detectInstalledWda(udid: string): Promise<string | null> {
  if (process.platform !== 'darwin' || !udid) return null;
  // 1. 优先尝试 ideviceinstaller（兼容 iOS 15/16/17/18+ USB 真机）。
  //    ideviceinstaller >= 1.2 改为子命令语法 `list`（旧版 `-l` 已报 invalid option），
  //    因此先试新版语法，失败再回退旧版 `-l`，两者全失败才落到 devicectl。
  for (const args of [['-u', udid, 'list', '--all'], ['-u', udid, '-l']]) {
    try {
      const { stdout } = await exec('ideviceinstaller', args, { timeout: 8000, maxBuffer: 4 * 1024 * 1024 });
      const found = parseInstalledWdaBundleId(String(stdout));
      if (found) return found;
      // 命令成功但没有 WDA：说明真没装，无需再试其他工具。
      return null;
    } catch { /* 语法不兼容或未安装 ideviceinstaller 时尝试下一种方式。 */ }
  }
  // 2. 尝试 Xcode devicectl（兼容 iOS 17+ 真机；冷启动较慢，超时放宽到 15 秒）
  try {
    const { stdout } = await exec('xcrun', ['devicectl', 'device', 'info', 'apps', '--device', udid, '--json-output', '-'], { timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
    const found = parseInstalledWdaBundleId(String(stdout));
    if (found) return found;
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
    log('info', '检测到真机已预装 WDA，优先尝试免签名直接拉起', {
      deviceId: baseConfig.deviceId,
      wdaBundleId: installedWda,
    });
    try {
      return await createSession({
        ...baseConfig,
        usePreinstalledWDA: true,
        wdaBundleId: baseConfig.wdaBundleId || installedWda,
      });
    } catch (cause) {
      log('warn', '预装 WDA 拉起失败（可能签名已过期），自动回退为重新签名安装 WDA', {
        deviceId: baseConfig.deviceId,
        wdaBundleId: installedWda,
        reason: cause instanceof Error ? cause.message : String(cause),
      });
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

  return createSession(signedConfig);
}

function deriveWdaBundleId(bundleId?: string, teamId?: string): string {
  if (bundleId?.trim()) {
    const base = bundleId.replace(/[^A-Za-z0-9.-]/g, '');
    return `${base || 'com.echobench'}.WebDriverAgentRunner`;
  }
  const suffix = (teamId ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return suffix ? `com.echobench.${suffix}.WebDriverAgentRunner` : 'com.echobench.WebDriverAgentRunner';
}
