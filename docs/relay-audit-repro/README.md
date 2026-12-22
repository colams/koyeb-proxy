# relay 审计复现脚本

这些是 2026-12-22 relay 审计用的最小复现脚本（不是自动化测试套件，不修改产品代码）。

```bash
cd /Users/user/wsp/koyeb-proxy/relay && npm run build
node ../docs/relay-audit-repro/f2-backpressure-heartbeat.mjs
node ../docs/relay-audit-repro/f1-sigterm-active-ws.mjs
node ../docs/relay-audit-repro/f1-shutdown-deadlock.mjs
node ../docs/relay-audit-repro/maxpayload.mjs
```

- `f2-backpressure-heartbeat.mjs`：目标 TCP 读端暂停 → client 发满触发 `ws.pause()` → pingInterval 缩短为 100ms → 观测到 `heartbeat_timeout` 与 close 1006（客户端收到并自动回了 ping）。
- `f1-sigterm-active-ws.mjs`：打开未发 connect 的 WS 后发 SIGTERM；观测到要等 10s HANDSHAKE_TIMEOUT 才打印 shutdown 并退出。
- `f1-shutdown-deadlock.mjs`：注入本地 echo 目标建立 connected 隧道后 `app.close()`；1.5s 仍未 resolve，手动 ws.close() 后才 resolve。
- `maxpayload.mjs`：32768 字节能通过；32769 字节被 ws 以 1009 关闭（无 JSON error 帧）。

完整结论见 [relay-审计报告-2026-12-22.md](../relay-审计报告-2026-12-22.md)。