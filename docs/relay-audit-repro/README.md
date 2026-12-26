# relay 缺陷复现脚本

以下是最小复现/回归脚本（不是自动化测试套件，不修改产品代码）。2026-12-26 已补齐 `X-Relay-Colams` 请求头以匹配当前门禁契约，并适配 F1/F2 修复后的预期行为。脚本里的仓库路径按当前机器调整：

~~~bash
cd relay && npm run build
cd ..
node docs/relay-audit-repro/f2-backpressure-heartbeat.mjs
node docs/relay-audit-repro/f1-sigterm-active-ws.mjs
node docs/relay-audit-repro/f1-shutdown-deadlock.mjs
node docs/relay-audit-repro/maxpayload.mjs
~~~

| 脚本 | 观测 |
| --- | --- |
| `f2-backpressure-heartbeat.mjs` | 目标 TCP 读端暂停 → client 发满触发背压 → pingInterval 缩短为 100ms → 修复后应看到 `hubWs.isPaused=false`、持续 ping、无 `heartbeat_timeout`，恢复目标读取后全部字节转发。 |
| `f1-sigterm-active-ws.mjs` | 打开未发 connect 的 WS 后发 SIGTERM；修复后应几毫秒内收到 close 1001 且进程退出码 0（原为等 10s HANDSHAKE_TIMEOUT）。 |
| `f1-shutdown-deadlock.mjs` | 注入本地 echo 目标建立 connected 隧道后 `app.close()`；修复后应立即 resolve 且 `activeTunnels=0`。 |
| `maxpayload.mjs` | 32768 字节能通过；32769 字节被 ws 以 1009 关闭（无 JSON error 帧）。 |

完整结论见 [relay-审计报告-2026-12-22.md](../relay-审计报告-2026-12-22.md)。