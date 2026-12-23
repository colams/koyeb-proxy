import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import * as net from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';

import { identityFromCommand, identifyLocalClient } from '../src/local-proxy/client-identity';
import { TrafficStats } from '../src/traffic-stats';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function tempFile(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'traffic-stats-'));
  dirs.push(dir);
  return path.join(dir, 'traffic-stats.json');
}

describe('流量统计', () => {
  it('identityFromCommand 把 app 内进程归到同一个 App，把 CLI 进程归为 proc', () => {
    expect(identityFromCommand(10, '/Users/user/Applications/AionUi.app/Contents/MacOS/AionUi'))
      .toMatchObject({ name: 'AionUi', id: 'app:/Users/user/Applications/AionUi.app' });
    expect(identityFromCommand(11, '/Users/user/Applications/AionUi.app/Contents/Frameworks/AionUi Helper (GPU).app/Contents/MacOS/AionUi Helper (GPU)'))
      .toMatchObject({ name: 'AionUi', id: 'app:/Users/user/Applications/AionUi.app' });
    expect(identityFromCommand(12, '/usr/bin/curl https://example.com')).toMatchObject({ name: 'curl', id: 'proc:curl' });
  });

  it('identityFromCommand 从 node 参数里的 .app/Contents/ 提取根 App，不把整段命令行当路径', () => {
    const wrappedWorkBuddy = '/Users/user/.workbuddy/binaries/node/platforms/darwin-arm64/versions/22.23.4-6/bin/node --disable-warning=ExperimentalWarning /Users/user/Applications/WorkBuddy.app/Contents/Resources/app.asar.unpacked/main/preload/fork-preload.cjs';
    expect(identityFromCommand(13, wrappedWorkBuddy)).toMatchObject({
      name: 'WorkBuddy',
      id: 'app:/Users/user/Applications/WorkBuddy.app',
    });

    const wrappedAI = '/Users/user/.workbuddy-ai/binaries/node/versions/22.23.4-6/bin/node --max-semi-space-size=2 /Users/user/Applications/WorkBuddy AI.app/Contents/Resources/app.asar/main.js';
    expect(identityFromCommand(14, wrappedAI)).toMatchObject({
      name: 'WorkBuddy AI',
      id: 'app:/Users/user/Applications/WorkBuddy AI.app',
    });
  });

  it('record 同时累计总流量/出站/入站和各 App 数据，并按 total 排序', () => {
    const stats = new TrafficStats(tempFile());
    const a = { id: 'app:/Applications/A.app', name: 'A', pid: 1 };
    const b = { id: 'proc:curl', name: 'curl', pid: 2 };
    stats.record(a, 'outbound', 100);
    stats.record(a, 'inbound', 250);
    stats.record(b, 'inbound', 50);
    stats.record(null, 'outbound', 20);
    const snap = stats.snapshot();
    expect(snap.totals).toEqual({ outbound: 120, inbound: 300, total: 420 });
    expect(snap.apps[0]).toMatchObject({ id: 'app:/Applications/A.app', name: 'A', outbound: 100, inbound: 250, total: 350 });
    expect(snap.apps[1]).toMatchObject({ id: 'proc:curl', name: 'curl', total: 50 });
    expect(snap.apps.find((app) => app.id === 'unknown')).toMatchObject({ name: '未识别进程', outbound: 20 });
  });

  it('record 按程序名聚合同名进程，不同 identity id 不再拆成多行', () => {
    const stats = new TrafficStats(tempFile());
    const bad = { id: 'app:/Users/user/.workbuddy/binaries/node/versions/22.23.4-6/bin/node --flag /Users/user/Applications/WorkBuddy.app', name: 'WorkBuddy', pid: 2 };
    const canonical = { id: 'app:/Users/user/Applications/WorkBuddy.app', name: 'WorkBuddy', pid: 1 };
    stats.record(bad, 'outbound', 30);
    stats.record(canonical, 'outbound', 100);
    stats.record(bad, 'inbound', 20);
    const rows = stats.snapshot().apps.filter((app) => app.name === 'WorkBuddy');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: canonical.id, name: 'WorkBuddy', outbound: 130, inbound: 20, total: 150 });
  });

  it('加载旧统计时按程序名合并重复 id 的累计，并落盘为聚合后的结构', () => {
    const file = tempFile();
    writeFileSync(file, JSON.stringify({
      since: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      totals: { outbound: 130, inbound: 20 },
      apps: {
        'app:/Users/user/Applications/WorkBuddy.app': { name: 'WorkBuddy', outbound: 100, inbound: 20 },
        'app:/Users/user/.workbuddy/binaries/node/versions/22.23.4-6/bin/node --flag /Users/user/Applications/WorkBuddy.app': { name: 'WorkBuddy', outbound: 30, inbound: 0 },
      },
    }));
    const stats = new TrafficStats(file);
    const snap = stats.snapshot();
    expect(snap.totals).toEqual({ outbound: 130, inbound: 20, total: 150 });
    expect(snap.apps).toHaveLength(1);
    expect(snap.apps[0]).toMatchObject({ id: 'app:/Users/user/Applications/WorkBuddy.app', name: 'WorkBuddy', outbound: 130, inbound: 20, total: 150 });
    stats.flush();
    expect(new TrafficStats(file).snapshot().apps).toEqual(snap.apps);
  });

  it('flush 落盘 0600，重新加载后沿用累计；reset 清零', () => {
    const file = tempFile();
    const stats = new TrafficStats(file);
    stats.record({ id: 'app:/Applications/A.app', name: 'A', pid: 1 }, 'outbound', 1234);
    stats.flush();
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const again = new TrafficStats(file);
    expect(again.snapshot().totals).toMatchObject({ outbound: 1234, total: 1234 });
    const cleared = again.reset();
    expect(cleared.totals).toEqual({ outbound: 0, inbound: 0, total: 0 });
    expect(cleared.apps).toEqual([]);
    expect(new TrafficStats(file).snapshot().totals.total).toBe(0);
  });

  it('identifyLocalClient 用 lsof 反查到发起连接的子进程', async () => {
    if (process.platform !== 'darwin') return;
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as net.AddressInfo).port;
    const connection = once(server, 'connection');
    const child = spawn(process.execPath, ['-e', `require('node:net').connect(${port},'127.0.0.1')`], { stdio: 'ignore' });
    try {
      const [socket] = await connection as [net.Socket];
      const identity = await identifyLocalClient(socket.remotePort);
      expect(identity?.pid).toBe(child.pid);
      expect(identity?.name).toMatch(/node/);
      socket.destroy();
    } finally {
      child.kill();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
