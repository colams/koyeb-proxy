import type { MenuItemConstructorOptions } from 'electron';

import type { TrafficSnapshot } from './traffic-stats';

/** 托盘菜单要展示的运行态（从 main 进程现有状态聚合，避免 tray 直接依赖 main 单例）。 */
export interface TrayStatus {
  localProxyListening: boolean;
  relayConfigured: boolean;
  traffic: TrafficSnapshot | null;
}

/** 托盘菜单里的两个可点项；回调由调用方提供。 */
export interface TrayHandlers {
  showWindow: () => void;
  quit: () => void;
}

const UNIT_BYTES = 'B';

/**
 * 字节数 → 人类可读文本（B/KB/MB/GB/TB）。
 * 用于托盘菜单与状态条；非有限值或非正值统一显示 0 B。
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const text = value >= 100
    ? String(Math.round(value))
    : value >= 10
      ? String(Math.round(value * 10) / 10)
      : String(Math.round(value * 100) / 100);
  return `${text} ${units[unit]}`;
}

/**
 * 组装托盘菜单模板。纯函数：只依赖传入的 status 与 handlers，便于单测覆盖。
 * 运行态项（本地代理 / 中继 / 流量）设为不可点，避免误操作。
 */
export function buildTrayMenuTemplate(status: TrayStatus, handlers: TrayHandlers): MenuItemConstructorOptions[] {
  const totals = status.traffic?.totals;
  const total = totals ? formatBytes(totals.total) : '0 B';
  const outbound = totals ? formatBytes(totals.outbound) : '0 B';
  const inbound = totals ? formatBytes(totals.inbound) : '0 B';
  return [
    { label: 'PoC Tool', enabled: false },
    { type: 'separator' },
    { label: '显示主窗口', click: handlers.showWindow },
    { type: 'separator' },
    { label: `本地代理：${status.localProxyListening ? '运行中' : '已停止'}`, enabled: false },
    { label: `Koyeb 中继：${status.relayConfigured ? '已配置' : '未配置'}`, enabled: false },
    { label: `总流量：${total}`, enabled: false },
    { label: `↑ ${outbound}   ↓ ${inbound}`, enabled: false },
    { type: 'separator' },
    { label: '退出', click: handlers.quit },
  ];
}