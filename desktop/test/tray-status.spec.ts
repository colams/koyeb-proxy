import { describe, expect, it } from 'vitest';

import { buildTrayMenuTemplate, formatBytes } from '../src/tray-status';
import type { TrayStatus } from '../src/tray-status';
import type { TrafficSnapshot } from '../src/traffic-stats';

function emptyTrafficSnapshot(): TrafficSnapshot {
  return { since: new Date().toISOString(), updatedAt: new Date().toISOString(), totals: { outbound: 0, inbound: 0, total: 0 }, apps: [] };
}

describe('formatBytes', () => {
  it('把字节数换算成 B/KB/MB/GB 可读文本', () => {
    expect(formatBytes(0)).toBe('0 B');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1024)).toBe('1 KB');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(1048576)).toBe('1 MB');
    expect(formatBytes(1073741824)).toBe('1 GB');
  });

  it('非法输入统一显示 0 B', () => {
    expect(formatBytes(-1)).toBe('0 B');
    expect(formatBytes(Number.NaN)).toBe('0 B');
  });
});

describe('buildTrayMenuTemplate', () => {
  it('给出显示窗口与退出两个可点项，状态项只读', () => {
    const shown: string[] = [];
    const quit: string[] = [];
    const handlers = { showWindow: () => shown.push('show'), quit: () => quit.push('quit') };
    const menu = buildTrayMenuTemplate({ localProxyListening: true, relayConfigured: true, traffic: null }, handlers);
    const byLabel = (label: string) => menu.find((item) => item.label === label);
    expect(byLabel('显示主窗口')?.click).toBeDefined();
    expect(byLabel('退出')?.click).toBeDefined();
    byLabel('显示主窗口')?.click?.(null, null as never);
    byLabel('退出')?.click?.(null, null as never);
    expect(shown).toEqual(['show']);
    expect(quit).toEqual(['quit']);
  });

  it('展示本地代理、中继与流量状态，开关关闭时显示停止/未配置', () => {
    const traffic = emptyTrafficSnapshot();
    traffic.totals = { outbound: 2048, inbound: 1024, total: 3072 };
    const status: TrayStatus = { localProxyListening: false, relayConfigured: false, traffic };
    const labels = buildTrayMenuTemplate(status, { showWindow: () => {}, quit: () => {} }).map((item) => item.label).filter((label) => label !== undefined);
    expect(labels).toContain('本地代理：已停止');
    expect(labels).toContain('Koyeb 中继：未配置');
    expect(labels).toContain('总流量：3 KB');
    expect(labels).toContain('↑ 2 KB   ↓ 1 KB');
    expect(labels).toContain('PoC Tool');
    expect(labels).toContain('显示主窗口');
    expect(labels).toContain('退出');
  });

  it('无流量统计时显示 0 B', () => {
    const labels = buildTrayMenuTemplate({ localProxyListening: true, relayConfigured: false, traffic: null }, { showWindow: () => {}, quit: () => {} })
      .map((item) => item.label).filter((label) => label !== undefined);
    expect(labels).toContain('总流量：0 B');
    expect(labels).toContain('↑ 0 B   ↓ 0 B');
  });
});