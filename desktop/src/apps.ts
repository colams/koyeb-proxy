import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { isChromiumKind } from './launch-plan';
import type { ScannedApp } from './types';

function run(file: string, args: string[], timeout = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

// ============================ macOS：扫描 .app ============================

function appRoots(): string[] {
  return ['/Applications', path.join(os.homedir(), 'Applications')];
}

function collectAppDirs(roots: string[]): string[] {
  const found: string[] = [];
  const visited = new Set<string>();

  const walk = (dir: string, depth: number): void => {
    if (visited.has(dir) || depth > 2) return;
    visited.add(dir);
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      if (entry.name.startsWith('.')) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.name.endsWith('.app')) {
        if (!found.includes(fullPath)) found.push(fullPath);
      } else {
        walk(fullPath, depth + 1);
      }
    }
  };

  for (const root of roots) walk(root, 0);
  return found;
}

interface InfoPlist {
  CFBundleDisplayName?: unknown;
  CFBundleName?: unknown;
  CFBundleIdentifier?: unknown;
  CFBundleExecutable?: unknown;
}

async function readApp(appPath: string): Promise<ScannedApp | null> {
  const infoPath = path.join(appPath, 'Contents', 'Info.plist');
  let info: InfoPlist;
  try {
    const json = await run('/usr/bin/plutil', ['-convert', 'json', '-o', '-', infoPath]);
    info = JSON.parse(json) as InfoPlist;
  } catch {
    return null;
  }

  const executableName = typeof info.CFBundleExecutable === 'string' ? info.CFBundleExecutable : '';
  const fallbackName = path.basename(appPath, '.app');
  const executablePath = path.join(appPath, 'Contents', 'MacOS', executableName || fallbackName);
  if (!executableName || !fs.existsSync(executablePath)) return null;

  const name =
    (typeof info.CFBundleDisplayName === 'string' && info.CFBundleDisplayName) ||
    (typeof info.CFBundleName === 'string' && info.CFBundleName) ||
    fallbackName;
  const bundleId = typeof info.CFBundleIdentifier === 'string' ? info.CFBundleIdentifier : '';
  return {
    id: appPath,
    name,
    bundleId,
    path: appPath,
    executablePath,
    kind: isChromiumKind(appPath, bundleId) ? 'chromium' : 'native',
    runningPids: [],
  };
}

// ============================ Windows：注册表 Uninstall + 开始菜单 ============================

export interface WindowsUninstallEntry {
  KeyName: string;
  DisplayName: string;
  DisplayIcon: string;
  InstallLocation: string;
  UninstallString: string;
  SystemComponent: number;
  ParentKeyName: string;
  ReleaseType: string;
  Publisher: string;
  DisplayVersion: string;
}

export interface WindowsShortcutEntry {
  Name: string;
  Target: string;
}

/**
 * PowerShell 子进程的标准输出前缀：中文系统上 [Console]::OutputEncoding 默认是 GBK(936)，
 * Node 侧按 UTF-8 解码就会把中文变成乱码。这里强制 UTF-8（无 BOM），并同步 $OutputEncoding。
 */
const POWERSHELL_UTF8_PREAMBLE = String.raw`$enc = New-Object System.Text.UTF8Encoding($false); [Console]::OutputEncoding = $enc; $OutputEncoding = $enc; `;

/**
 * PowerShell 枚举已安装软件：注册表 Uninstall（HKLM/HKCU，含 WOW6432Node）+ 开始菜单 .lnk 快捷方式。
 * 输出 { registry: WindowsUninstallEntry[], shortcuts: WindowsShortcutEntry[] }。
 * 使用 String.raw 保证 PowerShell 路径里的反斜杠原样保留（JS 转义会吃掉它们）。
 */
const WINDOWS_SCAN_SCRIPT = POWERSHELL_UTF8_PREAMBLE + String.raw`
$ErrorActionPreference = 'SilentlyContinue'
$regPaths = @(
  'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall',
  'HKCU:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall'
)
$registry = @()
foreach ($p in $regPaths) {
  if (-not (Test-Path $p)) { continue }
  foreach ($sub in (Get-ChildItem $p)) {
    $props = Get-ItemProperty $sub.PSPath
    if ($null -eq $props) { continue }
    $registry += [PSCustomObject]@{
      KeyName = [string]$sub.PSChildName
      DisplayName = [string]$props.DisplayName
      DisplayIcon = [string]$props.DisplayIcon
      InstallLocation = [string]$props.InstallLocation
      UninstallString = [string]$props.UninstallString
      SystemComponent = [int]$props.SystemComponent
      ParentKeyName = [string]$props.ParentKeyName
      ReleaseType = [string]$props.ReleaseType
      Publisher = [string]$props.Publisher
      DisplayVersion = [string]$props.DisplayVersion
    }
  }
}
$startDirs = @(
  (Join-Path $env:ProgramData 'Microsoft\Windows\Start Menu\Programs'),
  (Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs')
)
$sh = New-Object -ComObject WScript.Shell
$shortcuts = @()
foreach ($dir in $startDirs) {
  if (-not (Test-Path $dir)) { continue }
  foreach ($lnk in (Get-ChildItem $dir -Recurse -Filter *.lnk)) {
    try {
      $s = $sh.CreateShortcut($lnk.FullName)
      if ($s.TargetPath) {
        $shortcuts += [PSCustomObject]@{ Name = [string]$lnk.BaseName; Target = [string]$s.TargetPath }
      }
    } catch {}
  }
}
[PSCustomObject]@{ registry = $registry; shortcuts = $shortcuts } | ConvertTo-Json -Depth 3 -Compress
`;

/** 卸载器/安装器/运行库等不该作为"主程序"启动的 exe 名。 */
const SYSTEM_EXE_RE = /^(unins\d*|uninstall|uninstaller|setup|install|installer|vc_redist(\.x\d+)?|update|updater|dotnet)\.exe$/i;

/**
 * 基础组件/系统软件匹配规则（DisplayName + KeyName）。
 * 这些是运行时、驱动、开发依赖或系统自带组件，不是用户可直接启动的应用：
 * - .NET / VC++ / Runtime / Vulkan / Universal CRT（运行库）
 * - Intel / NVIDIA / Realtek / ST Micro / Dolby / 鼠标·无线·芯片组等驱动与硬件组件
 * - Microsoft Edge（系统自带浏览器）与 Edge WebView2
 * - Windows 更新/模拟器/Setup、Visual Studio 组件、IIS/Web Deploy/ASP.NET/SQL Server/Azure 依赖
 * - 输入法配置工具（属性设置）、Python Launcher 等
 */
const BASE_COMPONENT_RE = [
  /\.net( framework| core| runtime| host| desktop runtime)?/i,
  /visual c\+\+/i,
  /redistributable/i,
  /runtime/i,
  /vulkan/i,
  /universal crt/i,
  /^microsoft edge( |$)/i,
  /edge webview2/i,
  /^update for/i,
  /security update/i,
  /hotfix/i,
  /^vs_/i,
  /^microsoft visual studio(?! code)/i,
  /^windows (simulator|phone|mobile|sdk)/i,
  /windows (update health|setup remediation)/i,
  /iis\b[^a-z]*express/i,
  /web deploy/i,
  /asp\.net/i,
  /sql server/i,
  /azure (authoring tools|lib|libraries)/i,
  /documentation manager/i,
  /intellitrace/i,
  /entity framework/i,
  /type.?script sdk/i,
  /^python launcher/i,
  /^属性设置/i,
  // 驱动/硬件组件
  /intel(\(r\)|®| inc| corporation)?/i,
  /nvidia/i,
  /realtek/i,
  /st microelectronics/i,
  /dolby/i,
  /geforce experience/i,
  /mouse suite/i,
  /bluetooth/i,
  /wireless|wi-?fi/i,
  /chipset/i,
  /management engine/i,
  /processor graphics/i,
  /serial io/i,
  /accelerometer/i,
  /free.?fall/i,
  /trusted connect/i,
  /proset/i,
  /dynamic platform/i,
  /driver/i,
  /wdt device driver/i,
];

/** 过滤 Windows 系统/基础组件/更新类条目：这些不是用户可直接启动的应用。 */
export function isExcludedSystemEntry(e: WindowsUninstallEntry): boolean {
  if (e.SystemComponent === 1) return true;
  if (e.ParentKeyName) return true;
  if (/^(update|hotfix|securityupdate|servicingstackupdate|\.netframework)$/i.test(e.KeyName || '')) return true;
  const name = `${e.DisplayName || ''} ${e.KeyName || ''}`.trim();
  if (!name) return false;
  if (/^kb\d{6,}/i.test(name)) return true;
  return BASE_COMPONENT_RE.some((re) => re.test(name));
}

/**
 * 清洗路径值：DisplayIcon 常见两种形态——`"C:\x\a.exe",0`（引号包在路径外）与 `"C:\x\a.exe"`。
 * 因此先剥外层引号，再去 ",index" 后缀，最后再剥一次引号（覆盖 `"path",0` 形态）。
 */
export function cleanPathValue(raw: string | undefined): string {
  if (!raw) return '';
  let s = raw.trim();
  s = s.replace(/^"|"$/g, '');
  const m = s.match(/^(.*),\d+$/);
  if (m) s = m[1];
  s = s.replace(/^"|"$/g, '');
  return s.trim();
}

function isUsableExe(p: string): boolean {
  if (!/\.exe$/i.test(p)) return false;
  if (SYSTEM_EXE_RE.test(path.basename(p))) return false;
  if (isSystemBuiltinExe(p)) return false;
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

/**
 * Windows 系统内置的可执行文件不算用户安装的软件：
 * 位于 C:\Windows\（含 WinNT）下的系统工具（control.exe、charmap.exe、powershell.exe 等），
 * 以及装在 ...\Uninstall\ 里的卸载器（如 Intel 的 igxpin.exe）。
 */
function isSystemBuiltinExe(p: string): boolean {
  const norm = path.win32.normalize(p).toLowerCase();
  if (/^([a-z]:)?\\(?:windows|winnt)\\/.test(norm) || norm.startsWith('\\\\windows')) return true;
  if (/\\uninstall\\/.test(norm)) return true;
  if (/[^a-z0-9]unins/.test(norm) || /uninstall/i.test(path.basename(norm))) return true;
  return false;
}

function firstExistingExe(dir: string): string | null {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
      if (e.isFile() && /\.exe$/i.test(e.name) && !SYSTEM_EXE_RE.test(e.name)) {
        return path.join(dir, e.name);
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** 从注册表条目解析主可执行文件路径：DisplayIcon → InstallLocation → UninstallString。 */
export function extractExePath(e: WindowsUninstallEntry): string | null {
  const icon = cleanPathValue(e.DisplayIcon);
  if (icon && isUsableExe(icon)) return icon;

  const loc = cleanPathValue(e.InstallLocation);
  if (loc) {
    const candidates = [
      path.basename(loc),
      (e.DisplayName || '').replace(/[\\/:*?"<>|]/g, '').trim(),
    ];
    for (const c of candidates) {
      if (!c) continue;
      const p = path.join(loc, `${c}.exe`);
      if (isUsableExe(p)) return p;
    }
    const found = firstExistingExe(loc);
    if (found) return found;
  }

  const un = cleanPathValue(e.UninstallString);
  if (un && isUsableExe(un)) return un;
  return null;
}

/** 合并注册表 + 开始菜单结果，按 exe 路径去重，返回可显示的 App 列表。 */
export function buildWindowsApps(registry: unknown, shortcuts: unknown): ScannedApp[] {
  const map = new Map<string, ScannedApp>();
  const add = (exePath: string, name: string): void => {
    if (!isUsableExe(exePath)) return;
    const key = exePath.toLowerCase();
    if (map.has(key)) return;
    const cleanName = name.trim() || path.basename(exePath, path.extname(exePath));
    map.set(key, {
      id: exePath,
      name: cleanName,
      bundleId: '',
      path: exePath,
      executablePath: exePath,
      kind: isChromiumKind(exePath, '') ? 'chromium' : 'native',
      runningPids: [],
    });
  };

  const regList = Array.isArray(registry) ? registry : registry ? [registry] : [];
  for (const raw of regList) {
    const e = raw as WindowsUninstallEntry;
    if (!e || typeof e !== 'object') continue;
    if (isExcludedSystemEntry(e)) continue;
    const exe = extractExePath(e);
    if (exe && !isSystemBuiltinExe(exe)) add(exe, e.DisplayName || e.KeyName || '');
  }

  const lnkList = Array.isArray(shortcuts) ? shortcuts : shortcuts ? [shortcuts] : [];
  for (const raw of lnkList) {
    const s = raw as WindowsShortcutEntry;
    if (!s || typeof s !== 'object') continue;
    const target = cleanPathValue(s.Target);
    if (!target || !/\.exe$/i.test(target)) continue;
    // 快捷方式也可能指向系统/基础组件（如 Microsoft Edge、Dolby、驱动配套），按名称过滤。
    if (BASE_COMPONENT_RE.some((re) => re.test(s.Name || ''))) continue;
    if (isSystemBuiltinExe(target)) continue;
    add(target, s.Name || '');
  }

  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

async function scanWindowsApps(): Promise<ScannedApp[]> {
  try {
    const out = await run(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', WINDOWS_SCAN_SCRIPT],
      30_000,
    );
    const parsed = JSON.parse(out.replace(/^\uFEFF/, '')) as { registry?: unknown; shortcuts?: unknown };
    return buildWindowsApps(parsed.registry, parsed.shortcuts);
  } catch (error) {
    console.warn('[scanWindowsApps] failed:', (error as Error).message);
    return [];
  }
}

/** 扫描已安装的 App：macOS 扫 /Applications 的 .app，Windows 扫注册表 + 开始菜单。 */
export async function scanInstalledApps(): Promise<ScannedApp[]> {
  if (process.platform === 'win32') return scanWindowsApps();
  const dirs = collectAppDirs(appRoots());
  const apps = (await Promise.all(dirs.map((dir) => readApp(dir)))).filter(
    (app): app is ScannedApp => app !== null,
  );
  return apps.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
}

export interface ProcessEntry {
  pid: number;
  command: string;
}

async function listProcessesWindows(): Promise<ProcessEntry[]> {
  try {
    const out = await run(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command',
        POWERSHELL_UTF8_PREAMBLE +
          'Get-CimInstance Win32_Process | Select-Object ProcessId, CommandLine | ConvertTo-Json -Compress'],
      20_000,
    );
    // 去掉可能的 BOM，避免 JSON.parse 失败。
    const parsed = JSON.parse(out.replace(/^\uFEFF/, '')) as unknown;
    const arr = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
    return arr.map((p) => ({ pid: Number((p as { ProcessId?: unknown }).ProcessId), command: String((p as { CommandLine?: unknown }).CommandLine ?? '') }));
  } catch {
    return [];
  }
}

export async function listProcesses(): Promise<ProcessEntry[]> {
  if (process.platform === 'win32') return listProcessesWindows();
  try {
    const out = await run('/bin/ps', ['-axww', '-o', 'pid=,command=']);
    const result: ProcessEntry[] = [];
    for (const line of out.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const match = /^(\d+)\s+(.*)$/.exec(trimmed);
      if (match) result.push({ pid: Number(match[1]), command: match[2] });
    }
    return result;
  } catch {
    return [];
  }
}

/** 纯函数：从进程列表里找某个 App 可执行路径对应的进程（Windows 命令行大小写不敏感）。 */
export function findRunningPids(executablePath: string, processes: readonly ProcessEntry[]): number[] {
  const win = process.platform === 'win32';
  const needle = win ? executablePath.toLowerCase() : executablePath;
  return processes
    .filter((p) => (win ? p.command.toLowerCase() : p.command).includes(needle))
    .map((p) => p.pid);
}
