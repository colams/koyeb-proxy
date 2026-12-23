import * as fs from 'node:fs';
import * as path from 'node:path';

import type { ClientIdentity } from './local-proxy/client-identity';

export interface TrafficTotals {
  outbound: number;
  inbound: number;
  total: number;
}

export interface TrafficAppSnapshot extends TrafficTotals {
  id: string;
  name: string;
}

export interface TrafficSnapshot {
  since: string;
  updatedAt: string;
  totals: TrafficTotals;
  apps: TrafficAppSnapshot[];
}

interface StoredAppRecord {
  name?: string;
  outbound?: number;
  inbound?: number;
}

interface ProgramRecord {
  id: string;
  name: string;
  outbound: number;
  inbound: number;
}

interface Persisted {
  since?: string;
  updatedAt?: string;
  totals?: { outbound?: number; inbound?: number };
  apps?: Record<string, StoredAppRecord>;
}

function toTotals(outbound: number, inbound: number): TrafficTotals {
  return { outbound, inbound, total: outbound + inbound };
}

function nonNegative(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

/** 合并同名程序的多条记录时，优先保留规范的 app: 路径、再选较短的 id。 */
function shouldReplaceProgramId(candidate: string, current: string): boolean {
  if (candidate === current) return false;
  if (candidate.startsWith('app:') !== current.startsWith('app:')) return candidate.startsWith('app:');
  return candidate.length < current.length;
}

/**
 * 网络流量统计（自然字节数）：outbound = App → 目标（上行），inbound = 目标 → App（下行）。
 * 只统计经本地代理转发的 TCP 载荷字节，不含 HTTP CONNECT/SOCKS 握手、WebSocket 控制帧等开销。
 * 数据按 userData/traffic-stats.json 持久化（0600），重启后继续累计。
 */
export class TrafficStats {
  private since: string;
  private updatedAt: string;
  private outbound = 0;
  private inbound = 0;
  /** 按程序名聚合；同一 App 的多个进程/不同 identity id 最终只占一行。 */
  private readonly apps = new Map<string, ProgramRecord>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly filePath: string) {
    const now = new Date().toISOString();
    this.since = now;
    this.updatedAt = now;
    this.load();
  }

  private load(): void {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Persisted;
      if (typeof raw.since === 'string') this.since = raw.since;
      if (typeof raw.updatedAt === 'string') this.updatedAt = raw.updatedAt;
      this.outbound = nonNegative(raw.totals?.outbound);
      this.inbound = nonNegative(raw.totals?.inbound);
      if (raw.apps && typeof raw.apps === 'object') {
        for (const [id, record] of Object.entries(raw.apps)) {
          if (!record || typeof record !== 'object') continue;
          const name = typeof record.name === 'string' && record.name ? record.name : id;
          // 旧版可能把同一个 App 按多个 id 分开存（例如 node 子进程的命令行被当成
          // App 路径）；加载时按程序名合并，已有累计不会丢。
          this.addProgram(id, name, nonNegative(record.outbound), nonNegative(record.inbound));
        }
      }
    } catch {
      // 没有历史文件或文件坏了：从零开始。
    }
  }

  record(identity: ClientIdentity | null, direction: 'inbound' | 'outbound', bytes: number): void {
    if (!Number.isFinite(bytes) || bytes <= 0) return;
    const size = Math.floor(bytes);
    const id = identity?.id ?? 'unknown';
    const name = identity?.name ?? '未识别进程';
    if (direction === 'outbound') this.outbound += size;
    else this.inbound += size;

    this.addProgram(id, name, direction === 'outbound' ? size : 0, direction === 'inbound' ? size : 0);
    this.updatedAt = new Date().toISOString();
    this.scheduleSave();
  }

  private addProgram(id: string, name: string, outbound: number, inbound: number): void {
    const previous = this.apps.get(name);
    if (!previous) {
      this.apps.set(name, { id, name, outbound, inbound });
      return;
    }
    previous.outbound += outbound;
    previous.inbound += inbound;
    if (shouldReplaceProgramId(id, previous.id)) previous.id = id;
  }

  snapshot(): TrafficSnapshot {
    return {
      since: this.since,
      updatedAt: this.updatedAt,
      totals: toTotals(this.outbound, this.inbound),
      apps: [...this.apps.values()]
        .map((record) => ({ id: record.id, name: record.name, ...toTotals(record.outbound, record.inbound) }))
        .sort((a, b) => b.total - a.total || a.name.localeCompare(b.name, 'zh-CN')),
    };
  }

  reset(): TrafficSnapshot {
    const now = new Date().toISOString();
    this.since = now;
    this.updatedAt = now;
    this.outbound = 0;
    this.inbound = 0;
    this.apps.clear();
    this.flush();
    return this.snapshot();
  }

  private scheduleSave(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.flush();
    }, 1000);
    this.saveTimer.unref?.();
  }

  flush(): void {
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    const tmp = `${this.filePath}.${process.pid}.tmp`;
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
      const data: Persisted = {
        since: this.since,
        updatedAt: this.updatedAt,
        totals: { outbound: this.outbound, inbound: this.inbound },
        apps: Object.fromEntries([...this.apps.values()].map((record) => [
          record.id,
          { name: record.name, outbound: record.outbound, inbound: record.inbound },
        ])),
      };
      const serialized = JSON.stringify(data, null, 2) + '\n';
      try {
        fs.writeFileSync(tmp, serialized, { encoding: 'utf8', mode: 0o600 });
        fs.chmodSync(tmp, 0o600);
        fs.renameSync(tmp, this.filePath);
      } catch {
        // rename 失败（macOS 沙箱/扩展属性/文件锁）：回退为直接写目标文件，并清理 tmp。
        fs.writeFileSync(this.filePath, serialized, { encoding: 'utf8', mode: 0o600 });
        try { fs.unlinkSync(tmp); } catch { /* tmp 可能没写成 */ }
      }
    } catch {
      // 统计落盘失败不应影响代理转发。
      try { fs.unlinkSync(tmp); } catch { /* 清理残留 */ }
    }
  }
}
