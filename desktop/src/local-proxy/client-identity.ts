import { execFile } from 'node:child_process';
import * as path from 'node:path';

export interface ClientIdentity {
  id: string;
  name: string;
  pid: number | null;
}

function run(file: string, args: string[], timeout = 1000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
}

function appIdentity(pid: number, command: string): ClientIdentity {
  const match = /(?:^|[\s='"])(\S.*?\.app)\/Contents\//.exec(command.trim());
  if (match) {
    const appRoot = match[1].trim().replace(/^['"]|['"]$/g, '');
    return { id: `app:${appRoot}`, name: path.basename(appRoot, '.app'), pid };
  }
  const firstToken = command.trim().split(/\s+/)[0] ?? '';
  const label = path.basename(firstToken) || '未知进程';
  return { id: `proc:${label}`, name: label, pid };
}

/** 给 lsof 的输出和 ps 的 command 提取软件身份（纯函数，便于测）。 */
export function identityFromCommand(pid: number, command: string): ClientIdentity {
  return appIdentity(pid, command);
}

/**
 * 根据本地代理接受到的客户端 socket 的 remotePort 反查发起连接的进程。
 * lsof 会同时给出连接两端（App 与 Electron 自己）；过滤 process.pid 选另一端的 App。
 * 失败返回 null，调用方把流量记到「未识别进程」。
 */
export async function identifyLocalClient(remotePort: number): Promise<ClientIdentity | null> {
  if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) return null;
  let output: string;
  try {
    output = await run('/usr/sbin/lsof', ['-nP', `-iTCP:${remotePort}`, '-sTCP:ESTABLISHED', '-Fpc'], 800);
  } catch {
    return null;
  }

  interface Entry { pid: number; command: string }
  const entries: Entry[] = [];
  let current: Entry | null = null;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) {
      if (current) entries.push(current);
      current = { pid: Number(line.slice(1)), command: '' };
    } else if (line.startsWith('c') && current) {
      current.command = line.slice(1);
    }
  }
  if (current) entries.push(current);

  // 连接一端是 local-proxy 自己（process.pid），另一端才是发起连接的本地软件。
  const chosen = entries.find((entry) => entry.pid !== process.pid) ?? null;
  if (!chosen || !Number.isFinite(chosen.pid)) return null;

  let command = chosen.command;
  try {
    const ps = await run('/bin/ps', ['-p', String(chosen.pid), '-o', 'command='], 500);
    if (ps.trim()) command = ps.trim();
  } catch { /* ps 失败时退回 lsof 的 c 字段（进程名） */ }
  return appIdentity(chosen.pid, command);
}
