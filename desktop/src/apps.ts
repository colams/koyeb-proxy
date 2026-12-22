import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { isChromiumKind } from './launch-plan';
import type { ScannedApp } from './types';

function run(file: string, args: string[], timeout = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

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

/** 扫描 App；每个 Info.plist 由系统 plutil 转 JSON，避免引入 plist 解析依赖。 */
export async function scanInstalledApps(): Promise<ScannedApp[]> {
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

export async function listProcesses(): Promise<ProcessEntry[]> {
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

/** 纯函数：从 ps 的输出里找某个 App 可执行路径对应的进程。 */
export function findRunningPids(executablePath: string, processes: readonly ProcessEntry[]): number[] {
  return processes.filter((p) => p.command.includes(executablePath)).map((p) => p.pid);
}
