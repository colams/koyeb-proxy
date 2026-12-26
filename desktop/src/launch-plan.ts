import * as fs from 'node:fs';
import * as path from 'node:path';

import type { AppKind, ProxySettings, ScannedApp } from './types';

export const SANDBOX_EXECUTABLE = '/usr/bin/sandbox-exec';
export const DEFAULT_PROXY: ProxySettings = { httpPort: 7890, socks5Port: 7891 };

/**
 * 无管理员权限的“选中 App 强制分流”策略：禁止一切外部出网，只允许 localhost。
 * mDNSResponder 的 unix socket 是 macOS 系统 DNS 解析通道（getaddrinfo 不是 UDP 53）。
 * 这是 Seatbelt 的 allow 规则顺序：deny network-outbound 后更具体的 localhost allow 才能放行。
 */
export function buildSandboxProfile(homeDir: string = process.env.HOME ?? ''): string {
  const rules = [
    '(version 1)',
    '(allow default)',
    '(deny network-outbound)',
    '(allow network-outbound (remote ip "localhost:*"))',
    '(allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))',
    // 本机 App 自己的 unix socket IPC 也要放行：WorkBuddy 的 PAC RPC、editor_sdk、
    // sandbox-center 等都在用；不放行会 connect EPERM。unix socket 只在本机，
    // 不涉及外网直连（外部 TCP 仍被上面的 deny 拦住）。
    '(allow network-outbound (remote unix-socket (path-regex #"^/private/(tmp|var/folders)/")))',
  ];
  if (homeDir) {
    const escapedHome = homeDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    rules.push(`(allow network-outbound (remote unix-socket (path-regex #"^${escapedHome}/\\.workbuddy(-ai)?/")))`);
  }
  return rules.join('\n');
}

export interface LaunchSpec {
  command: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export function proxyEnvironment(proxy: ProxySettings, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const httpProxy = `http://127.0.0.1:${proxy.httpPort}`;
  const socksProxy = `socks5h://127.0.0.1:${proxy.socks5Port}`;
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    HTTP_PROXY: httpProxy,
    HTTPS_PROXY: httpProxy,
    http_proxy: httpProxy,
    https_proxy: httpProxy,
    ALL_PROXY: socksProxy,
    all_proxy: socksProxy,
    NO_PROXY: 'localhost,127.0.0.1,::1',
    no_proxy: 'localhost,127.0.0.1,::1',
    NODE_USE_ENV_PROXY: '1',
  };
  // 如果宿主环境有 ELECTRON_RUN_AS_NODE=1，Electron 类 App 会被当成普通 Node 进程跑不了界面。
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/**
 * 生成完整的 sandbox-exec 启动参数。
 * Chromium/Electron 还会拿到 --proxy-server；其它 App 至少得到环境变量 + 沙箱限制。
 */
export function buildLaunchSpec(
  app: Pick<ScannedApp, 'executablePath' | 'kind'>,
  proxy: ProxySettings = DEFAULT_PROXY,
  baseEnv: NodeJS.ProcessEnv = process.env,
): LaunchSpec {
  const args = ['-p', buildSandboxProfile(), app.executablePath];
  if (app.kind === 'chromium') {
    // macOS 禁止嵌套 Seatbelt：Chromium 自己的 sandbox 在我们的外层沙箱里会初始化失败。
    // --no-sandbox 只关掉 Chromium 内层 sandbox；外层的 network-outbound 拒绝仍然生效。
    args.push(
      '--no-sandbox',
      `--proxy-server=http://127.0.0.1:${proxy.httpPort}`,
      '--proxy-bypass-list=localhost;127.0.0.1;::1',
    );
  }
  return {
    command: SANDBOX_EXECUTABLE,
    args,
    env: proxyEnvironment(proxy, baseEnv),
  };
}

/**
 * 「走本地代理」但不套 sandbox-exec：只注入代理环境变量（Chromium 类仍加 --proxy-server），
 * 与 buildLaunchSpec 的区别只是不用 sandbox-exec 包住。
 */
export function buildProxyOnlyLaunchSpec(
  app: Pick<ScannedApp, 'executablePath' | 'kind'>,
  proxy: ProxySettings = DEFAULT_PROXY,
  baseEnv: NodeJS.ProcessEnv = process.env,
): LaunchSpec {
  const args: string[] = [];
  if (app.kind === 'chromium') {
    args.push(
      '--no-sandbox',
      `--proxy-server=http://127.0.0.1:${proxy.httpPort}`,
      '--proxy-bypass-list=localhost;127.0.0.1;::1',
    );
  }
  return { command: app.executablePath, args, env: proxyEnvironment(proxy, baseEnv) };
}

/**
 * 两个开关都关时的普通启动：直接 spawn App 可执行文件，不套 sandbox-exec、不注入代理。
 * 仍删除 ELECTRON_RUN_AS_NODE，避免 Electron 类 App 被当成普通 Node 进程。
 */
export function buildPlainLaunchSpec(
  app: Pick<ScannedApp, 'executablePath'>,
  baseEnv: NodeJS.ProcessEnv = process.env,
): LaunchSpec {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.ELECTRON_RUN_AS_NODE;
  return { command: app.executablePath, args: [], env };
}

/** Windows 上 Chromium 系可执行文件名（这些认 --proxy-server 参数）。 */
const CHROMIUM_EXE_RE = /^(chrome|msedge|brave|opera|vivaldi|chromium|electron)\.exe$/i;

export function isChromiumKind(appPath: string, bundleId: string): boolean {
  if (
    /^(com\.google\.Chrome|org\.chromium|com\.google\.Chrome\.canary)$/i.test(bundleId) ||
    /^com\.microsoft\.edgemac(\.|$)/i.test(bundleId)
  ) return true;
  // Windows exe 没有 Contents/Frameworks 与 bundleId，按可执行文件名判断。
  // 不按 process.platform 分支：Windows 扫描结果在 macOS 上做单测时也应一致。
  if (CHROMIUM_EXE_RE.test(path.basename(appPath))) return true;
  const frameworks = `${appPath}/Contents/Frameworks`;
  try {
    const entries = fs.readdirSync(frameworks) as string[];
    return entries.some((name) =>
      /electron framework\.framework$/i.test(name) ||
      /chrome framework\.framework$/i.test(name) ||
      /chromium embedded framework\.framework$/i.test(name) ||
      /microsoft edge framework\.framework$/i.test(name),
    );
  } catch {
    return false;
  }
}

export function isAppKind(kind: unknown): kind is AppKind {
  return kind === 'chromium' || kind === 'native';
}
