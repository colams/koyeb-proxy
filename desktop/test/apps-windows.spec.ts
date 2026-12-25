import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

import {
  buildWindowsApps,
  cleanPathValue,
  extractExePath,
  isExcludedSystemEntry,
  type WindowsUninstallEntry,
} from '../src/apps';

const dirs: string[] = [];
function tempDir(): string {
  const d = mkdtempSync(path.join(tmpdir(), 'kp-winapps-'));
  dirs.push(d);
  return d;
}
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

function makeExe(dir: string, name: string): string {
  const p = path.join(dir, name);
  writeFileSync(p, '');
  return p;
}

function entry(partial: Partial<WindowsUninstallEntry>): WindowsUninstallEntry {
  return {
    KeyName: 'demo', DisplayName: 'Demo', DisplayIcon: '', InstallLocation: '',
    UninstallString: '', SystemComponent: 0, ParentKeyName: '', ReleaseType: '',
    Publisher: '', DisplayVersion: '',
    ...partial,
  };
}

describe('Windows 已安装软件扫描', () => {
  it('isExcludedSystemEntry 过滤系统/更新/运行时，保留普通应用', () => {
    expect(isExcludedSystemEntry(entry({ SystemComponent: 1 }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ ParentKeyName: 'Parent' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Update for Microsoft Word' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Security Update KB5034441' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ KeyName: 'KB5034441', DisplayName: 'Security Update' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Microsoft Visual C++ 2015 Redistributable' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Demo App', KeyName: 'demo' }))).toBe(false);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Visual Studio Code' }))).toBe(false);
  });

  it('isExcludedSystemEntry 过滤基础组件/系统软件，保留第三方应用', () => {
    // 运行时 / 驱动 / 系统自带
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Microsoft Windows Desktop Runtime - 9.0.23 (x64)' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Vulkan Run Time Libraries 1.0.65.1' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Universal CRT Redistributable' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'NVIDIA GeForce Experience 3.13.1.30' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Realtek High Definition Audio Driver' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'ST Microelectronics 3 Axis Digital Accelerometer Solution' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Dolby Atmos Sound System' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Intel(R) Chipset Device Software' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Lenovo Mouse Suite Upgrade Check' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'FreeFall Protection Settings' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Microsoft Edge' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Microsoft Edge WebView2 Runtime' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'vs_communitymsi' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Microsoft Visual Studio 2017 Tools for Unity' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Microsoft Azure Authoring Tools - v2.9.5.3' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'IIS 10.0 Express' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Microsoft SQL Server 2012 Command Line Utilities' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: '属性设置', Publisher: '搜狗公司' }))).toBe(true);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Python Launcher' }))).toBe(true);

    // 第三方应用 / 开发者工具应保留
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Microsoft Visual Studio Code' }))).toBe(false);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Python 3.15.2 (64-bit)' }))).toBe(false);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'PowerShell 7 (x64)' }))).toBe(false);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Microsoft Azure Compute Emulator - v2.9.5.3' }))).toBe(false);
    expect(isExcludedSystemEntry(entry({ DisplayName: 'Adobe Reader XI - Chinese Simplified' }))).toBe(false);
    expect(isExcludedSystemEntry(entry({ DisplayName: '7-Zip 26.06 (x64 edition)' }))).toBe(false);
  });

  it('cleanPathValue 去引号与 ,index 后缀', () => {
    expect(cleanPathValue('"C:\\Program Files\\A\\a.exe",0')).toBe('C:\\Program Files\\A\\a.exe');
    expect(cleanPathValue('C:\\A\\a.exe,1')).toBe('C:\\A\\a.exe');
    expect(cleanPathValue('C:\\A\\a.exe')).toBe('C:\\A\\a.exe');
    expect(cleanPathValue('')).toBe('');
    expect(cleanPathValue(undefined)).toBe('');
  });

  it('extractExePath 从 DisplayIcon / InstallLocation / UninstallString 解析主 exe', () => {
    const dir = tempDir();
    const appExe = makeExe(dir, 'Demo.exe');
    makeExe(dir, 'uninstall.exe'); // 系统卸载器应被排除

    // DisplayIcon 指向 exe
    expect(extractExePath(entry({ DisplayIcon: `"${appExe}",0` }))).toBe(appExe);

    // InstallLocation + DisplayName 候选
    expect(extractExePath(entry({ InstallLocation: dir, DisplayName: 'Demo' }))).toBe(appExe);

    // InstallLocation 无匹配名时取第一个非系统 exe
    const dir2 = tempDir();
    const other = makeExe(dir2, 'main.exe');
    expect(extractExePath(entry({ InstallLocation: dir2, DisplayName: 'NoMatch' }))).toBe(other);

    // 都没有 → null
    expect(extractExePath(entry({}))).toBeNull();
  });

  it('buildWindowsApps 合并注册表 + 快捷方式、去重、排序并识别 Chromium', () => {
    const dir = tempDir();
    const chrome = makeExe(dir, 'chrome.exe');
    const app = makeExe(dir, 'MyApp.exe');

    const registry = [
      entry({ DisplayName: 'My App', DisplayIcon: app, KeyName: 'myapp' }),
      entry({ DisplayName: 'My App (dup)', DisplayIcon: app, KeyName: 'myapp2' }), // 同 exe 去重
      entry({ DisplayName: 'Google Chrome', DisplayIcon: chrome, KeyName: 'chrome' }),
      entry({ DisplayName: 'Update for Foo', KeyName: 'KB1' }), // 被过滤
    ];
    const shortcuts = [
      { Name: 'My App Shortcut', Target: app }, // 同 exe，去重
      { Name: 'Microsoft Edge', Target: 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe' }, // 基础组件 → 过滤
    ];
    const apps = buildWindowsApps(registry, shortcuts);

    expect(apps).toHaveLength(2);
    expect(apps.map((a) => a.name)).toEqual(['Google Chrome', 'My App']);
    const byName = Object.fromEntries(apps.map((a) => [a.name, a]));
    expect(byName['My App'].kind).toBe('native');
    expect(byName['My App'].bundleId).toBe('');
    expect(byName['Google Chrome'].kind).toBe('chromium');
  });
});
