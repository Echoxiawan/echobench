import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const WINTUN_VERSION = '0.14.1';
const WINTUN_URL = `https://www.wintun.net/builds/wintun-${WINTUN_VERSION}.zip`;
const WINTUN_SHA256 = '07c256185d6ee3652e09fa55c0b673e2624b565e02c4b9091c79ca7d2f24ef51';

const GO_IOS_VERSION = process.env.GO_IOS_VERSION?.trim();
const GO_IOS_URL = GO_IOS_VERSION
  ? `https://github.com/danielpaulus/go-ios/releases/download/${GO_IOS_VERSION}/go-ios-win.zip`
  : 'https://github.com/danielpaulus/go-ios/releases/latest/download/go-ios-win.zip';

const root = resolve(process.cwd());
const target = join(root, 'resources', 'go-ios');

if (process.platform !== 'win32' && process.env.FORCE_BUNDLE_GO_IOS !== '1') {
  await mkdir(target, { recursive: true });
  await writeFile(join(target, '.gitkeep'), '');
  console.log(`[go-ios] 非 Windows 平台（${process.platform}），跳过 go-ios / wintun 内置打包`);
  process.exit(0);
}

const temporary = join(tmpdir(), `echobench-go-ios-${process.pid}-${Date.now()}`);
const goIosZip = join(temporary, 'go-ios-win.zip');
const goIosExtract = join(temporary, 'go-ios');
const wintunZip = join(temporary, `wintun-${WINTUN_VERSION}.zip`);
const wintunExtract = join(temporary, 'wintun');

try {
  await mkdir(goIosExtract, { recursive: true });
  await mkdir(wintunExtract, { recursive: true });

  console.log(`[go-ios] 下载 Windows go-ios：${GO_IOS_URL}`);
  await downloadFile(GO_IOS_URL, goIosZip);
  await extractZip(goIosZip, goIosExtract);
  const iosExe = await findFile(goIosExtract, 'ios.exe');
  if (!iosExe) throw new Error('go-ios-win.zip 中未找到 ios.exe');

  console.log(`[go-ios] 下载 WireGuard Wintun ${WINTUN_VERSION}：${WINTUN_URL}`);
  await downloadFile(WINTUN_URL, wintunZip);
  const actualWintunHash = createHash('sha256').update(await readFile(wintunZip)).digest('hex');
  if (actualWintunHash !== WINTUN_SHA256) {
    throw new Error(`wintun.zip 校验失败：期望 ${WINTUN_SHA256}，实际 ${actualWintunHash}`);
  }
  await extractZip(wintunZip, wintunExtract);
  const wintunArch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const wintunDll = join(wintunExtract, 'wintun', 'bin', wintunArch, 'wintun.dll');

  await mkdir(target, { recursive: true });
  for (const entry of await readdir(target)) {
    if (entry !== '.gitkeep') await rm(join(target, entry), { recursive: true, force: true });
  }
  await copyFile(iosExe, join(target, 'ios.exe'));
  await copyFile(wintunDll, join(target, 'wintun.dll'));
  await writeFile(join(target, 'VERSION'), `go-ios=${GO_IOS_VERSION || 'latest'}\nwintun=${WINTUN_VERSION}\n`, 'utf8');

  if (process.platform === 'win32') {
    await verifyGoIos(join(target, 'ios.exe'));
  }
  console.log(`[go-ios] 已内置 ios.exe 与 wintun.dll 到 ${target}`);
} finally {
  await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
}

async function downloadFile(url, destination) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'EchoBench-Build' },
    redirect: 'follow',
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok || !response.body) throw new Error(`下载失败（${url}）：HTTP ${response.status}`);
  await pipeline(Readable.fromWeb(response.body), createWriteStream(destination));
}

async function findFile(dir, targetName) {
  const entries = await readdir(dir);
  for (const entry of entries) {
    const full = join(dir, entry);
    const info = await stat(full);
    if (info.isDirectory()) {
      const nested = await findFile(full, targetName);
      if (nested) return nested;
    } else if (entry.toLowerCase() === targetName.toLowerCase()) {
      return full;
    }
  }
  return null;
}

async function extractZip(archive, destination) {
  if (process.platform === 'win32') {
    const env = { ...process.env, ECHOBENCH_ZIP: archive, ECHOBENCH_EXTRACT: destination };
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === 'psmodulepath') delete env[key];
    }
    await executeWithEnv('powershell.exe', [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference = 'Stop'; Add-Type -AssemblyName System.IO.Compression.FileSystem; [System.IO.Compression.ZipFile]::ExtractToDirectory($env:ECHOBENCH_ZIP, $env:ECHOBENCH_EXTRACT)",
    ], env);
    return;
  }
  await executeWithEnv('unzip', ['-q', archive, '-d', destination], process.env);
}

function executeWithEnv(file, args, env) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(file, args, { stdio: 'inherit', env });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`${file} 退出码 ${code ?? 'unknown'}`));
    });
  });
}

function verifyGoIos(executable) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(executable, ['version'], { stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk) => { output += chunk.toString(); });
    child.stderr.on('data', (chunk) => { output += chunk.toString(); });
    child.once('error', reject);
    child.once('exit', (code) => {
      if (code === 0) resolvePromise();
      else reject(new Error(`内置 go-ios 自检失败：退出码 ${code ?? 'unknown'}\n${output}`));
    });
  });
}
