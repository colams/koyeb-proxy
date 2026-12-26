import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';

import { findRunningPids } from '../src/apps';
import { buildLaunchSpec, buildPlainLaunchSpec, buildProxyOnlyLaunchSpec, buildSandboxProfile, DEFAULT_PROXY, isChromiumKind, proxyEnvironment } from '../src/launch-plan';
import { defaultConfig, loadConfig, normalizeConfig, saveConfig } from '../src/store';

describe('sandbox 启动方案', () => {
  it('先拒绝所有外部 network-outbound，再放行 localhost、mDNSResponder 与本机 unix socket', () => {
    const profile = buildSandboxProfile('/Users/demo');
    expect(profile).toContain('(deny network-outbound)');
    expect(profile).toContain('(allow network-outbound (remote ip "localhost:*"))');
    expect(profile).toContain('/private/var/run/mDNSResponder');
    expect(profile).toContain('^/private/(tmp|var/folders)/');
    expect(profile).toContain('^/Users/demo/\\.workbuddy(-ai)?/');
    expect(profile.indexOf('(deny network-outbound)')).toBeLessThan(profile.indexOf('localhost:*'));
    expect(profile.indexOf('(deny network-outbound)')).toBeLessThan(profile.indexOf('unix-socket'));
  });

  it('普通 App 用 sandbox-exec 包住；Chromium 再追加 --proxy-server 参数', () => {
    const base = { executablePath: '/Applications/Demo.app/Contents/MacOS/Demo' };
    const native = buildLaunchSpec({ ...base, kind: 'native' }, DEFAULT_PROXY, { HOME: '/Users/demo' });
    expect(native.command).toBe('/usr/bin/sandbox-exec');
    expect(native.args[0]).toBe('-p');
    expect(native.args[1]).toContain('(deny network-outbound)');
    expect(native.args[2]).toBe(base.executablePath);
    expect(native.args).toHaveLength(3);

    const chromium = buildLaunchSpec({ ...base, kind: 'chromium' }, DEFAULT_PROXY, {});
    expect(chromium.args).toContain('--no-sandbox');
    expect(chromium.args).toContain('--proxy-server=http://127.0.0.1:7890');
    expect(chromium.args).toContain('--proxy-bypass-list=localhost;127.0.0.1;::1');
  });

  it('代理环境变量把大小写、ALL_PROXY 与 NO_PROXY 都设好，并保留原环境', () => {
    const env = proxyEnvironment({ httpPort: 18080, socks5Port: 18081 }, { HOME: '/Users/demo', PATH: '/usr/bin' });
    expect(env.HOME).toBe('/Users/demo');
    expect(env.HTTP_PROXY).toBe('http://127.0.0.1:18080');
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:18080');
    expect(env.http_proxy).toBe('http://127.0.0.1:18080');
    expect(env.https_proxy).toBe('http://127.0.0.1:18080');
    expect(env.ALL_PROXY).toBe('socks5h://127.0.0.1:18081');
    expect(env.NO_PROXY).toBe('localhost,127.0.0.1,::1');
    expect(env.NODE_USE_ENV_PROXY).toBe('1');
  });

  it('普通启动（两个开关都关）：直接 spawn 可执行文件，不套 sandbox-exec、不注入代理', () => {
    const spec = buildPlainLaunchSpec({ executablePath: '/Applications/Demo.app/Contents/MacOS/Demo' }, { HOME: '/Users/demo', ELECTRON_RUN_AS_NODE: '1' });
    expect(spec.command).toBe('/Applications/Demo.app/Contents/MacOS/Demo');
    expect(spec.args).toEqual([]);
    expect(spec.env.HOME).toBe('/Users/demo');
    expect(spec.env.HTTP_PROXY).toBeUndefined();
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it('只走本地代理、不套沙箱：buildProxyOnlyLaunchSpec 注入代理环境变量但不包 sandbox-exec', () => {
    const app = { executablePath: '/Applications/Demo.app/Contents/MacOS/Demo', kind: 'chromium' as const };
    const spec = buildProxyOnlyLaunchSpec(app, DEFAULT_PROXY, { HOME: '/Users/demo', ELECTRON_RUN_AS_NODE: '1' });
    expect(spec.command).toBe(app.executablePath);
    expect(spec.args).toContain('--no-sandbox');
    expect(spec.args).toContain('--proxy-server=http://127.0.0.1:7890');
    expect(spec.args).not.toContain('-p');
    expect(spec.env.HTTPS_PROXY).toBe('http://127.0.0.1:7890');
    expect(spec.env.ALL_PROXY).toBe('socks5h://127.0.0.1:7891');
    expect(spec.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
  });

  it('通过 Frameworks 目录名或 bundleId 判断 Chromium/Electron', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'chromium-kind-'));
    try {
      mkdirSync(path.join(dir, 'Contents', 'Frameworks', 'Electron Framework.framework'), { recursive: true });
      expect(isChromiumKind(dir, 'com.example.demo')).toBe(true);
      srm(dir);
      expect(isChromiumKind(dir, 'com.google.Chrome')).toBe(true);
      expect(isChromiumKind('/no/such/app', 'com.example.native')).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('识别 Microsoft Edge（bundleId 或 Microsoft Edge Framework）', () => {
    expect(isChromiumKind('/no/such/app', 'com.microsoft.edgemac')).toBe(true);
    expect(isChromiumKind('/no/such/app', 'com.microsoft.edgemac.Beta')).toBe(true);
    const dir = mkdtempSync(path.join(tmpdir(), 'chromium-edge-'));
    try {
      mkdirSync(path.join(dir, 'Contents', 'Frameworks', 'Microsoft Edge Framework.framework'), { recursive: true });
      expect(isChromiumKind(dir, 'com.example.unknown')).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('配置与进程匹配', () => {
  it('默认配置和非法配置都能回退到安全默认值；套沙箱默认不选中；旧版 configuredApps 迁移为 appRouting', () => {
    const saved = loadConfig('/this/path/does/not/exist.json');
    expect(saved).toEqual(defaultConfig());
    // 新格式：appRouting 直接解析
    expect(normalizeConfig({ appRouting: { '/a.app': { proxy: true, relay: true } }, proxy: { httpPort: 'bad' } })).toEqual({
      appRouting: { '/a.app': { proxy: true, relay: true, sandbox: false } },
      proxy: DEFAULT_PROXY,
      network: { relayWsUrl: '' },
    });
    // 旧格式迁移：configuredApps → { proxy: true, relay: false }
    expect(normalizeConfig({ configuredApps: ['/a.app', 1, '/a.app'], proxy: { httpPort: 'bad' } })).toEqual({
      appRouting: { '/a.app': { proxy: true, relay: false, sandbox: false } },
      proxy: DEFAULT_PROXY,
      network: { relayWsUrl: '' },
    });
    // sandbox 显式 true 要保留（用户主动勾选才套沙箱）
    expect(normalizeConfig({ appRouting: { '/a.app': { proxy: true, relay: true, sandbox: true } } }).appRouting['/a.app']).toEqual({
      proxy: true, relay: true, sandbox: true,
    });
    // sandbox 显式 false 要保留（只走代理、不套沙箱）
    expect(normalizeConfig({ appRouting: { '/a.app': { proxy: true, relay: true, sandbox: false } } }).appRouting['/a.app']).toEqual({
      proxy: true, relay: true, sandbox: false,
    });
  });

  it('saveConfig 原子写入 0600，并可被 loadConfig 读回', () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'desktop-store-'));
    try {
      const file = path.join(dir, 'config.json');
      const config = { appRouting: { '/Applications/Demo.app': { proxy: true, relay: false, sandbox: true } }, proxy: { httpPort: 7890, socks5Port: 7891 }, network: { relayWsUrl: '' } };
      saveConfig(file, config);
      expect(loadConfig(file)).toEqual(config);
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
      expect(raw).toEqual(config);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('findRunningPids 只匹配完整可执行路径所在进程', () => {
    const processes = [
      { pid: 1, command: '/Applications/Demo.app/Contents/MacOS/Demo --flag' },
      { pid: 2, command: '/Applications/Demo.app/Contents/MacOS/Demo Helper' },
      { pid: 3, command: '/usr/bin/other' },
    ];
    expect(findRunningPids('/Applications/Demo.app/Contents/MacOS/Demo', processes)).toEqual([1, 2]);
    expect(findRunningPids('/Applications/Other.app/Contents/MacOS/Other', processes)).toEqual([]);
  });
});

function srm(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}
