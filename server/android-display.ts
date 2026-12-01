import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolveAdbExecutable } from './adb.js';

const execute = promisify(execFile);
const DISPLAY_QUERY_TIMEOUT_MS = 3_000;

export interface DisplayFocusInfo {
  displayId: number;
  displayIds: number[];
  reason: string;
  focusedPackage: string | null;
}

/** 构造 adb shell input 参数；在非 0 号虚拟屏上自动附加 `-d <displayId>`，保证操作精准注入到当前展示的屏幕。 */
export function buildAdbInputArgs(deviceId: string, displayId: number, inputArgs: string[]): string[] {
  return displayId > 0
    ? ['-s', deviceId, 'shell', 'input', '-d', String(displayId), ...inputArgs]
    : ['-s', deviceId, 'shell', 'input', ...inputArgs];
}

interface ParsedDisplayBlock {
  id: number;
  currentFocus: string | null;
  focusedApp: string | null;
}

const LAUNCHER_OR_SYSTEM_PATTERN = /(?:launcher|systemui|notificationshade|navigationbar|statusbar|com\.mumu\.launcher|com\.netease\.mumu)/i;

/**
 * 从 `dumpsys window displays`（以及可选的 `dumpsys activity activities`）输出中解析当前前台焦点所在的 display_id。
 * 兼容 Android 10–14 单屏设备与 MuMu 12 等多虚拟屏模拟器（桌面在 display 0，App 跑在 display 8/9 等场景）。
 */
export function parseFocusedDisplayInfo(windowDisplaysOutput: string, activityOutput = ''): DisplayFocusInfo {
  const blocks = parseDisplayBlocks(windowDisplaysOutput);
  const displayIds = blocks.map((block) => block.id);
  const knownIds = new Set(displayIds);

  const buildInfo = (displayId: number, reason: string): DisplayFocusInfo => {
    const matchedBlock = blocks.find((block) => block.id === displayId);
    return {
      displayId,
      displayIds: displayIds.length ? displayIds : [displayId],
      reason,
      focusedPackage: extractPackageName(matchedBlock?.currentFocus) ?? extractPackageName(matchedBlock?.focusedApp),
    };
  };

  // 1. 优先识别系统显式输出的顶层焦点 Display ID（如 mTopFocusedDisplayId / topFocusedDisplayId）。
  const explicitMatch = `${windowDisplaysOutput}\n${activityOutput}`.match(
    /\b(?:mTopFocusedDisplayId|topFocusedDisplayId|mFocusedDisplayId)\s*=\s*(\d+)\b/,
  );
  if (explicitMatch) {
    const explicitId = Number.parseInt(explicitMatch[1], 10);
    if (Number.isInteger(explicitId) && explicitId >= 0 && (knownIds.size === 0 || knownIds.has(explicitId))) {
      // 如果系统明确标出非 0 号焦点屏，直接采信；若标为 0，也先检查是否存在其他非桌面活动焦点屏（部分模拟器焦点字段滞后）。
      if (explicitId > 0) {
        return buildInfo(explicitId, 'topFocusedDisplayId');
      }
      const zeroBlock = blocks.find((block) => block.id === 0);
      const nonZeroActive = pickPreferredNonZeroDisplay(blocks);
      if (nonZeroActive !== null && isLauncherFocus(zeroBlock?.currentFocus ?? zeroBlock?.focusedApp)) {
        return buildInfo(nonZeroActive, 'nonZeroActiveAppFocus');
      }
      return buildInfo(0, 'topFocusedDisplayId');
    }
  }

  if (blocks.length === 0) {
    return { displayId: 0, displayIds: [0], reason: 'default', focusedPackage: null };
  }

  // 2. 多屏场景下优先选择当前焦点窗口为具体 App（非桌面/SystemUI）的虚拟屏。
  const preferredNonZero = pickPreferredNonZeroDisplay(blocks);
  if (preferredNonZero !== null) {
    return buildInfo(preferredNonZero, 'currentFocusNonZero');
  }

  // 3. 退而选择任意存在有效 mCurrentFocus 的屏幕（单屏或停留在桌面时为 display 0）。
  const anyFocused = blocks.find((block) => Boolean(block.currentFocus));
  if (anyFocused) {
    return buildInfo(anyFocused.id, 'currentFocus');
  }

  // 4. 若无 mCurrentFocus，再按 mFocusedApp 兜底。
  const appFocused = blocks.find((block) => Boolean(block.focusedApp && !isLauncherFocus(block.focusedApp)))
    ?? blocks.find((block) => Boolean(block.focusedApp));
  if (appFocused) {
    return buildInfo(appFocused.id, 'focusedApp');
  }

  return buildInfo(blocks[0]?.id ?? 0, 'fallback');
}

export function parseFocusedDisplayId(windowDisplaysOutput: string, activityOutput = ''): number {
  return parseFocusedDisplayInfo(windowDisplaysOutput, activityOutput).displayId;
}

/** 查询 Android 设备当前前台焦点所在的 display_id；查询失败时安全回退为 0。 */
export async function detectAndroidDisplayInfo(deviceId: string): Promise<DisplayFocusInfo> {
  try {
    const { stdout } = await execute(
      resolveAdbExecutable(),
      ['-s', deviceId, 'shell', 'dumpsys', 'window', 'displays'],
      { timeout: DISPLAY_QUERY_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
    );
    return parseFocusedDisplayInfo(stdout);
  } catch {
    return { displayId: 0, displayIds: [0], reason: 'error-fallback', focusedPackage: null };
  }
}

export async function detectAndroidDisplayId(deviceId: string): Promise<number> {
  return (await detectAndroidDisplayInfo(deviceId)).displayId;
}

function parseDisplayBlocks(output: string): ParsedDisplayBlock[] {
  const blocks: ParsedDisplayBlock[] = [];
  let current: ParsedDisplayBlock | null = null;

  for (const rawLine of output.split(/\r?\n/)) {
    const displayMatch = rawLine.match(/^\s*Display:\s*mDisplayId=(\d+)\b/);
    if (displayMatch) {
      current = {
        id: Number.parseInt(displayMatch[1], 10),
        currentFocus: null,
        focusedApp: null,
      };
      blocks.push(current);
      continue;
    }
    if (!current) continue;

    const focusMatch = rawLine.match(/\bmCurrentFocus=(.+)$/);
    if (focusMatch) {
      const value = focusMatch[1].trim();
      current.currentFocus = value === 'null' ? null : value;
      continue;
    }

    const appMatch = rawLine.match(/\bmFocusedApp=(.+)$/);
    if (appMatch) {
      const value = appMatch[1].trim();
      current.focusedApp = value === 'null' ? null : value;
    }
  }

  return blocks;
}

function pickPreferredNonZeroDisplay(blocks: ParsedDisplayBlock[]): number | null {
  // 优先选非 0 号屏上存在有效非桌面 mCurrentFocus 的屏幕（若存在多个，选最新/编号更大的虚拟屏）。
  const focusedApps = blocks
    .filter((block) => block.id > 0 && block.currentFocus && !isLauncherFocus(block.currentFocus))
    .sort((left, right) => right.id - left.id);
  if (focusedApps.length > 0) return focusedApps[0]!.id;

  // 若非 0 号屏虽无明确非桌面标记，但 Display 0 的 mCurrentFocus 为空，而某个非 0 号屏有 mCurrentFocus，也优先它。
  const zeroBlock = blocks.find((block) => block.id === 0);
  if (!zeroBlock?.currentFocus) {
    const anyNonZeroFocus = blocks
      .filter((block) => block.id > 0 && block.currentFocus)
      .sort((left, right) => right.id - left.id);
    if (anyNonZeroFocus.length > 0) return anyNonZeroFocus[0]!.id;
  }

  // 某些模拟器在切页瞬间 mCurrentFocus 短暂为空但 mFocusedApp 已有具体非桌面 Activity。
  const nonZeroActivity = blocks
    .filter((block) => block.id > 0 && block.focusedApp && !isLauncherFocus(block.focusedApp))
    .sort((left, right) => right.id - left.id);
  if (nonZeroActivity.length > 0 && isLauncherFocus(zeroBlock?.currentFocus ?? zeroBlock?.focusedApp)) {
    return nonZeroActivity[0]!.id;
  }

  return null;
}

function isLauncherFocus(value: string | null | undefined): boolean {
  if (!value) return true;
  return LAUNCHER_OR_SYSTEM_PATTERN.test(value);
}

function extractPackageName(value: string | null | undefined): string | null {
  if (!value) return null;
  const match = value.match(/(?:Window|ActivityRecord)\{[^}]*?\s([A-Za-z0-9_.]+)\//);
  return match?.[1] ?? null;
}
