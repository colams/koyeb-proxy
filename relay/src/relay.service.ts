import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { BeforeApplicationShutdown, Inject, Injectable, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

import { RELAY_CONFIG } from './config.js';
import type { RelayConfig } from './config.js';
import { createLogger } from './logger.js';
import type { AppLogger } from './logger.js';
import { createTunnelHub } from './tunnel-hub.js';
import type { TunnelHub } from './tunnel-hub.js';

/**
 * 把 TunnelHub 挂到 Nest 使用的 http.Server 的 'upgrade' 事件上。
 * HTTP 的 /healthz、/tunnel 普通请求等由 controller 处理，文档由 main.ts 安装。
 */
@Injectable()
export class RelayService implements OnApplicationBootstrap, BeforeApplicationShutdown, OnApplicationShutdown {
  private hub: TunnelHub | null = null;
  private server: Server | null = null;
  private forceTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly logger: AppLogger;

  private readonly onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
    this.hub?.handleUpgrade(req, socket, head);
  };

  constructor(
    @Inject(RELAY_CONFIG) private readonly config: RelayConfig,
    private readonly adapterHost: HttpAdapterHost,
  ) {
    this.logger = createLogger(config.logLevel);
  }

  onApplicationBootstrap(): void {
    const server = this.adapterHost.httpAdapter.getHttpServer() as Server;
    this.server = server;
    this.hub = createTunnelHub({ config: this.config, logger: this.logger });
    server.on('upgrade', this.onUpgrade);
  }

  /**
   * Nest 的顺序是 callDestroyHook → callBeforeShutdownHook → dispose → callShutdownHook，
   * 而 dispose() 的 httpAdapter.close() 会 await server.close()，后者要等已升级的 WebSocket 结束。
   * 因此必须在 dispose 之前（beforeApplicationShutdown）就摘掉 upgrade 监听并关闭全部隧道，
   * 否则 onApplicationShutdown 里的 closeConnections 永远来不及执行。
   */
  beforeApplicationShutdown(signal?: string): void {
    if (!this.hub) return;
    this.logger.info('shutdown', { signal: signal ?? 'app.close' });
    this.server?.off('upgrade', this.onUpgrade);
    this.hub.closeConnections();
    const server = this.server;
    // 客户端既不完成 close 握手也不关闭 TCP 时，最多 3 秒后强制断连接。
    const force = setTimeout(() => server?.closeAllConnections?.(), 3000);
    force.unref?.();
    this.forceTimer = force;
    this.hub = null;
    this.server = null;
  }

  onApplicationShutdown(): void {
    if (this.forceTimer) {
      clearTimeout(this.forceTimer);
      this.forceTimer = null;
    }
  }

  /** 供测试或诊断使用的活动隧道数。 */
  get activeTunnels(): number {
    return this.hub?.tunnels.size ?? 0;
  }
}
