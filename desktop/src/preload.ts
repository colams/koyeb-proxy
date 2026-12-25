import { contextBridge, ipcRenderer } from 'electron';

// 只暴露这些窄 API；renderer 拿不到任意路径、child_process 或 Node。
contextBridge.exposeInMainWorld('desktopApi', {
  /** 主进程平台（darwin/win32/...）；renderer 据此显示平台相关文案。 */
  platform: process.platform,
  listApps: (refresh = false) => ipcRenderer.invoke('apps:list', { refresh }),
  setAppRouting: (id: string, routing: { proxy: boolean; relay: boolean; sandbox?: boolean }) =>
    ipcRenderer.invoke('apps:routing', {
      id,
      proxy: routing.proxy,
      relay: routing.relay,
      ...(routing.sandbox === undefined ? {} : { sandbox: routing.sandbox }),
    }),
  launchApp: (id: string) => ipcRenderer.invoke('apps:launch', { id }),
  status: () => ipcRenderer.invoke('desktop:status'),
  trafficSnapshot: () => ipcRenderer.invoke('traffic:snapshot'),
  resetTraffic: () => ipcRenderer.invoke('traffic:reset'),
  networkView: () => ipcRenderer.invoke('network:view'),
  testRelay: () => ipcRenderer.invoke('relay:test'),
  saveNetworkSettings: (settings: { relayWsUrl: string; relayToken: string; upstreamProxyUrl: string }) =>
    ipcRenderer.invoke('network:save', settings),
  onNotice: (callback: (notice: { message: string; kind?: string }) => void) => {
    ipcRenderer.on('app:notice', (_event, notice: { message: string; kind?: string }) => callback(notice));
  },
});
