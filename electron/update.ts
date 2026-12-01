import { XMLParser } from 'fast-xml-parser';

const REPO_URL = 'https://github.com/Echoxiawan/echobench';
const RELEASES_ATOM_URL = `${REPO_URL}/releases.atom`;
const RELEASES_API_URL = 'https://api.github.com/repos/Echoxiawan/echobench/releases/latest';
const RELEASES_LATEST_URL = `${REPO_URL}/releases/latest`;

export interface ReleaseAsset {
  name?: string;
  browser_download_url?: string;
}

export interface GitHubRelease {
  tagName: string;
  htmlUrl: string;
  body: string;
  assets: ReleaseAsset[];
}

export interface ReleaseCheckOptions {
  includePrerelease?: boolean;
}

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

export function parseSemver(value: string): ParsedSemver | null {
  const normalized = value.trim().replace(/^v/i, '');
  const match = normalized.match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
  if (!match) return null;
  return {
    major: Number.parseInt(match[1], 10),
    minor: match[2] ? Number.parseInt(match[2], 10) : 0,
    patch: match[3] ? Number.parseInt(match[3], 10) : 0,
    prerelease: match[4] ? match[4].split('.').filter(Boolean) : [],
  };
}

export function isPrerelease(value: string): boolean {
  const parsed = parseSemver(value);
  return Boolean(parsed && parsed.prerelease.length > 0);
}

/** 比较两个语义化版本号，返回 >0 表示 left 更新，<0 表示 right 更新，0 表示相等。 */
export function compareVersions(left: string, right: string): number {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;
  // 同主次修订号时，正式版高于预发布版（如 1.0.2 > 1.0.2-beta.1）。
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const maxLength = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < maxLength; index += 1) {
    const partA = a.prerelease[index];
    const partB = b.prerelease[index];
    if (partA === undefined) return -1;
    if (partB === undefined) return 1;
    if (partA === partB) continue;
    const numericA = /^\d+$/.test(partA);
    const numericB = /^\d+$/.test(partB);
    if (numericA && numericB) return Number.parseInt(partA, 10) - Number.parseInt(partB, 10);
    if (numericA) return -1;
    if (numericB) return 1;
    return partA.localeCompare(partB);
  }
  return 0;
}

export function isNewerVersion(candidate: string, current: string): boolean {
  return compareVersions(candidate, current) > 0;
}

/**
 * GitHub REST API 对匿名请求限制为每小时 60 次。
 * 更新检查按以下顺序降级：
 * 1. Releases Atom（不占 API 配额、含更新说明）
 * 2. GitHub Releases API（含安装包直链与更新说明）
 * 3. GitHub `/releases/latest` JSON 端点（不占 API 配额，兜底限流场景）
 */
export async function fetchLatestGitHubRelease(
  fetchImpl: FetchLike = fetch,
  options: ReleaseCheckOptions = {},
): Promise<GitHubRelease> {
  const errors: string[] = [];

  try {
    const response = await fetchImpl(RELEASES_ATOM_URL, {
      headers: {
        Accept: 'application/atom+xml',
        'Cache-Control': 'no-cache',
        'User-Agent': 'EchoBench',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`GitHub Releases Atom HTTP ${response.status}`);
    const release = parseGitHubReleaseAtom(await response.text(), options);
    if (!release) throw new Error('GitHub Releases Atom 中没有发布记录');
    return release;
  } catch (error) {
    errors.push(message(error));
  }

  try {
    const response = await fetchImpl(RELEASES_API_URL, {
      headers: {
        Accept: 'application/vnd.github+json',
        'Cache-Control': 'no-cache',
        'User-Agent': 'EchoBench',
        'X-GitHub-Api-Version': '2022-11-28',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`GitHub Releases API HTTP ${response.status}`);
    return parseGitHubReleaseApi(await response.json());
  } catch (error) {
    errors.push(message(error));
  }

  try {
    const response = await fetchImpl(RELEASES_LATEST_URL, {
      headers: {
        Accept: 'application/json',
        'Cache-Control': 'no-cache',
        'User-Agent': 'EchoBench',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`GitHub Latest Page HTTP ${response.status}`);
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('json')) {
      return parseGitHubLatestJson(await response.json());
    }
    const tagName = tagFromReleaseUrl(response.url);
    if (!tagName) throw new Error('无法从 GitHub Latest 跳转地址解析版本号');
    return {
      tagName,
      htmlUrl: response.url || `${REPO_URL}/releases/tag/${encodeURIComponent(tagName)}`,
      body: '',
      assets: [],
    };
  } catch (error) {
    errors.push(message(error));
  }

  throw new Error(`无法获取 GitHub Releases：${errors.join('；')}`);
}

export function parseGitHubReleaseAtom(xml: string, options: ReleaseCheckOptions = {}): GitHubRelease | null {
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
  const document = parser.parse(xml) as { feed?: { entry?: unknown } };
  const entries = Array.isArray(document.feed?.entry) ? document.feed.entry : [document.feed?.entry];
  const parsedReleases = entries
    .filter((value): value is Record<string, unknown> => Boolean(value && typeof value === 'object'))
    .map((entry) => {
      const links = Array.isArray(entry.link) ? entry.link : [entry.link];
      const alternate = links.find((value): value is Record<string, unknown> => (
        Boolean(value && typeof value === 'object' && (value as Record<string, unknown>)['@_rel'] === 'alternate')
      ));
      const htmlUrl = typeof alternate?.['@_href'] === 'string' ? alternate['@_href'] : '';
      const tagName = tagFromReleaseUrl(htmlUrl) || tagFromEntryId(text(entry.id));
      const updated = Date.parse(text(entry.updated));
      return {
        tagName,
        htmlUrl,
        body: htmlToText(text(entry.content)),
        assets: [],
        updatedAt: Number.isFinite(updated) ? updated : 0,
      };
    })
    .filter((release) => Boolean(release.tagName && release.htmlUrl));

  const candidates = options.includePrerelease
    ? parsedReleases
    : parsedReleases.filter((release) => !isPrerelease(release.tagName));

  // 优先按语义化版本号降序选择最高版本，避免编辑旧版发布说明导致 updated 时间反超而漏报更新。
  candidates.sort((left, right) => {
    const versionDiff = compareVersions(right.tagName, left.tagName);
    if (versionDiff !== 0) return versionDiff;
    return right.updatedAt - left.updatedAt;
  });

  const release = candidates[0];
  if (!release) return null;
  return {
    tagName: release.tagName,
    htmlUrl: release.htmlUrl,
    body: release.body,
    assets: [],
  };
}

export function parseGitHubReleaseApi(value: unknown): GitHubRelease {
  if (!value || typeof value !== 'object') throw new Error('GitHub Releases API 返回格式无效');
  const release = value as { tag_name?: unknown; html_url?: unknown; body?: unknown; assets?: unknown };
  if (typeof release.tag_name !== 'string' || !release.tag_name) throw new Error('GitHub Releases API 缺少 tag_name');
  const assets = Array.isArray(release.assets)
    ? release.assets.filter((asset): asset is ReleaseAsset => Boolean(asset && typeof asset === 'object'))
    : [];
  return {
    tagName: release.tag_name,
    htmlUrl: typeof release.html_url === 'string' ? release.html_url : '',
    body: typeof release.body === 'string' ? release.body : '',
    assets,
  };
}

function parseGitHubLatestJson(value: unknown): GitHubRelease {
  if (!value || typeof value !== 'object') throw new Error('GitHub Latest JSON 返回格式无效');
  const release = value as { tag_name?: unknown; update_url?: unknown };
  if (typeof release.tag_name !== 'string' || !release.tag_name) {
    throw new Error('GitHub Latest JSON 缺少 tag_name');
  }
  const htmlUrl = typeof release.update_url === 'string' && release.update_url.startsWith('/')
    ? `https://github.com${release.update_url}`
    : `${REPO_URL}/releases/tag/${encodeURIComponent(release.tag_name)}`;
  return {
    tagName: release.tag_name,
    htmlUrl,
    body: '',
    assets: [],
  };
}

export function pickDownloadUrl(assets: ReleaseAsset[], platform: NodeJS.Platform = process.platform): string | undefined {
  const patterns = platform === 'win32'
    ? [/\.exe$/i, /\.msi$/i]
    : platform === 'darwin'
      ? [/\.dmg$/i, /\.zip$/i]
      : [/\.AppImage$/i, /\.deb$/i];
  for (const pattern of patterns) {
    const match = assets.find((asset) => asset.name && pattern.test(asset.name) && asset.browser_download_url);
    if (match?.browser_download_url) return match.browser_download_url;
  }
  return undefined;
}

function text(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (value && typeof value === 'object' && '#text' in value) return text((value as { '#text'?: unknown })['#text']);
  return '';
}

function tagFromReleaseUrl(value: string): string {
  const match = value.match(/\/releases\/tag\/([^/?#]+)/i);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function tagFromEntryId(value: string): string {
  const match = value.match(/\/([^/]+)$/);
  if (!match) return '';
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return match[1];
  }
}

function htmlToText(value: string): string {
  return value
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '- ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function message(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
