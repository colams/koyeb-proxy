# koyeb-proxy

给个人使用的 Koyeb 端 WebSocket 原始 TCP 中继（`relay/`）与内置 local-proxy 的 macOS Electron 桌面端（`desktop/`）。

## 文档索引

| 文档 | 内容 |
| --- | --- |
| [relay/README.md](relay/README.md) | Koyeb 端中继：接口、环境变量、隧道协议、错误码、部署、测试 |
| [docs/中继使用文档.md](docs/中继使用文档.md) | 在线文档入口、OpenAPI 契约、Swagger/Knife4j 用法、WebSocket 调用示例、排障 |
| [desktop/README.md](desktop/README.md) | 桌面端运行方式、当前功能、手动验收 |
| [docs/桌面端应用设计文档.md](docs/桌面端应用设计文档.md) | 桌面端决策、sandbox 强制分流、UI/设置、已实现与未做 |
| [docs/本机代理实现文档.md](docs/本机代理实现文档.md) | Electron main 内置 local-proxy 的实际行为：路由、上游 CONNECT、字节泵、SOCKS5 |
| [docs/relay-审计报告-2026-12-22.md](docs/relay-审计报告-2026-12-22.md) | relay 审计记录与 F1/F2 修复验证 |
| [docs/拆分前全方位审计报告-2026-12-26.md](docs/拆分前全方位审计报告-2026-12-26.md) | 拆分前功能/性能/安全/耦合度审计与整改清单 |

## 一句话架构

~~~text
QQ / 微信 / WorkBuddy（应用内置代理 → 127.0.0.1:7890 / 7891）
        ↓
desktop 内置 local-proxy（Electron main，只监听 127.0.0.1）
        ↓  经现有 HTTPS_PROXY 做 CONNECT → TLS
wss://colams.koyeb.app/tunnel   （Koyeb Web Service：relay/）
        ↓  X-Relay-Colams；设置了 RELAY_TOKEN 时再带 Authorization: Bearer
目标域名/端口校验 → DNS 全量校验 → 直连已校验 IP
        ↓
目标服务器（TLS 仍由 App 与目标端到端完成）
~~~

- 不安装 VPN/TUN、不改系统代理、不需要管理员权限。
- 不做 TLS 中间人、不装本地 CA：WebSocket 里只传原始 TCP 字节，中继看不到明文。
- 不代理 UDP，不支持普通 HTTP 的 absolute-URI 转发。

## 仓库结构

~~~text
README.md                 本文件（总览）
relay/                    Koyeb 端 NestJS 12 Web Service
  src/main.ts             读配置 → Nest → colams 门禁 → 文档 → 监听 0.0.0.0:$PORT
  src/tunnel-hub.ts       WebSocket 升级、鉴权、域名/端口校验、SSRF、隧道状态机
  src/colams-gate.ts      X-Relay-Colams 全局门禁与豁免路径
  src/docs.ts             Swagger + Knife4j 文档
  src/config.ts           环境变量解析与 LIMITS
  Dockerfile              多阶段构建（build → runtime）
  test/                   Vitest：5 个文件、46 项测试
desktop/                  macOS Electron PoC
  src/main.ts             Electron main、IPC、sandbox 启动、内置 local-proxy
  src/local-proxy/        HTTP CONNECT / SOCKS5 / 上游 CONNECT / relay 客户端
  src/launch-plan.ts      sandbox-exec 策略、Chromium 参数、代理环境变量
  src/renderer/           页面
  test/                   Vitest：6 个文件、43 项测试
docs/                     使用文档、实现文档、审计报告与复现脚本
~~~

## 1. 快速开始（本地起 relay）

~~~bash
cd relay
npm ci
npm run build
RELAY_COLAMS='local-colams' PORT=8000 npm run start:prod

# 另开终端
curl -sS http://127.0.0.1:8000/healthz            # {"ok":true}
curl -sS http://127.0.0.1:8000/api-json | jq '.info.title'
~~~

- 本地文档：<http://127.0.0.1:8000/api>（Swagger UI）、<http://127.0.0.1:8000/doc.html>（Knife4j）、<http://127.0.0.1:8000/api-json>（OpenAPI 3 JSON）
- 文档入口与 `/healthz` 不需要 `X-Relay-Colams`。`/tunnel` 的普通 HTTP 请求即使带了正确 Header 也只会得到 `426`，真正的调用必须走 WebSocket Upgrade。
- 只设 `RELAY_COLAMS` 就足以让 relay 启动：`RELAY_TOKEN` 可选；不设 `RELAY_ALLOWED_HOSTS` 时默认允许所有合法域名，也可设具体清单收紧（见 [relay/README.md](relay/README.md)）。

桌面端：

~~~bash
cd desktop
npm ci
npm start                # 先 build，再启动 Electron
~~~

更完整的环境变量与「这台 Mac 的 Electron 注意事项」见 [desktop/README.md](desktop/README.md)。

## 2. 部署到 Koyeb（GitHub 集成）

仓库根目录**没有** `Dockerfile`（它在 `relay/Dockerfile`），也没有根 `package.json`。所以 GitHub 集成的构建配置必须把 Work directory 指到 `relay`：

| Koyeb 配置项 | 应填 |
| --- | --- |
| Builder | `Dockerfile` |
| Work directory | `relay`（点 Override 后填） |
| Dockerfile path | `Dockerfile`（相对 Work directory） |
| Port / Protocol | `8000` / HTTP |
| Route | `/` → 8000 |
| Health check | HTTP `GET /healthz` |
| Instances | 1 |
| Environment variable | `RELAY_COLAMS=<随机值>`（建议用 Secret 引用） |

- 如果没设 Work directory：构建常常在 clone 完、`HEAD is now at ...` 之后立刻 `Build failed`，没有 Docker 构建日志。默认的 Buildpack 也会因为根目录没有 `package.json` 而失败。
- 环境变量 Name 必须写 `RELAY_COLAMS`，不能写 `x-relay-colams`（后者只是 HTTP 请求头的名字；Koyeb 对含 `-` 的 Name 会报 `must be a valid environment variable name`）。
- 当前实际服务地址：**https://colams.koyeb.app**（Koyeb 控制台上对应的 Service URL / Domains）。不要根据服务名自行拼域名，以控制台显示的地址为准。

~~~bash
export BASE='https://colams.koyeb.app'
curl -sS "$BASE/healthz"                 # 期望 {"ok":true}
curl -sS "$BASE/api-json" | jq '.info, (.paths | keys)'
# 浏览器：$BASE/api（Swagger UI）、$BASE/doc.html（Knife4j）
~~~

- 如果 `/healthz` 返回 `502`：说明实例未就绪或 Health Check 没通过。去看 Deployments 的日志，确认进程在 `0.0.0.0:8000` 监听、Health Check 是 HTTP GET `/healthz`。如果看到 `{"code":10,"message":"invalid request","timeStamp":...}` 这种 JSON，那不是 relay 的响应（relay 的错误是 `{"error":"colams_required"}` 这类形状）；通常表示域名/路由命中了某个旧服务或其他服务，先核对控制台当前部署的域名和路由。
- Koyeb 会注入 `$PORT`，`relay/src/main.ts` 固定监听 `0.0.0.0:$PORT`（默认 8000）。容器还需要能走完 `npm ci && npm run build`（多阶段 `node:22-alpine`）。

CLI 直接上传的部署方式（不需要 GitHub）见 [relay/README.md](relay/README.md) 的「部署到 Koyeb」一节。

## 3. 配置速查

relay 环境变量（完整语义见 [relay/README.md](relay/README.md)）：

| 变量 | 默认 | 作用 |
| --- | --- | --- |
| `PORT` | `8000` | 监听端口（`0.0.0.0:$PORT`） |
| `RELAY_COLAMS` | `colams` | **建议一定要设成随机值**；全局 `X-Relay-Colams` 门禁 |
| `RELAY_TOKEN` | 未设置 | 可选；设置后 `/tunnel` 还要 `Authorization: Bearer <值>` |
| `RELAY_ALLOWED_HOSTS` | 未设置 = 允许所有合法域名 | 逗号分隔的域名后缀白名单；不设置或设为 `*` 时允许所有合法域名（IP 字面量仍拒绝），设置具体清单时只允许清单内域名及其子域 |
| `RELAY_ALLOWED_PORTS` | `443,80` | 目标端口白名单 |
| `RELAY_MAX_CONNS` | `256` | 并发 WebSocket 隧道上限，超限新升级 503 |
| `LOG_LEVEL` | `info` | `debug` / `info` / `warn` / `error` / `silent` |
| `RELAY_DOCS_ENABLED` | `true` | 是否挂载 Swagger / `/api-json` / Knife4j |

桌面端是否走 Koyeb 由客户端自己决定：`RELAY_WS_URL` 非空即启用；`RELAY_TOKEN` 有默认值 `koyeb-proxy-relay`（已保存 > 环境变量 > 默认值），relay 侧设了其它 token 时才需要同步填。详见 [desktop/README.md](desktop/README.md)。

## 4. 安全边界

- 本地监听只绑 `127.0.0.1`（HTTP CONNECT 7890、SOCKS5 7891，可在桌面端 config 里改）。
- 所有 HTTP 请求（除 `/healthz` 与 Swagger/Knife4j 文档入口、静态资源外）先过 `X-Relay-Colams` 恒定时间比较；缺失/错误 `403 {"error":"colams_required"}`。
- 设置了 `RELAY_TOKEN` 时，WebSocket Upgrade 再校验 `Authorization: Bearer <RELAY_TOKEN>`（401，并带 `WWW-Authenticate: Bearer`）；token 不得放 URL。
- 目标校验：`RELAY_ALLOWED_HOSTS` 未设置或为 `*` 时允许所有合法域名；设置具体清单时按域名后缀匹配。IP 字面量一律拒绝。端口白名单默认 `443,80`。DNS 的全部解析结果只要有一个不是公网单播地址就拒绝，并连接已校验的 IP（防 DNS rebinding）。
- 本地代理只向上游代理发送 `Proxy-Authorization`，只向 relay 发送 `X-Relay-Colams` 与可选的 `Authorization`；不写日志/URL。
- 不要公开分享中继域名或 token。Koyeb MSA 的滥用条款示例包含 proxy anonymization services，请只在私人范围使用，具体风险自担。

## 5. 验证状态

- `relay/`: `npm test` → 5 个文件、46 项测试通过；`npm run typecheck` 通过。
- `desktop/`: `npm test` → 6 个文件、43 项测试通过；`npm run typecheck` 通过。
- relay 覆盖：`/healthz`、`X-Relay-Colams` 门禁与文档豁免、可选 token 401、`/tunnel` 普通 HTTP 426、域名白名单与默认全放行、全部 DNS 结果私网检查、错误码/close code、超时、并发限制、32 KiB 分帧、心跳、Swagger/Knife4j e2e。
- desktop 覆盖：sandbox 策略与启动参数、HTTP CONNECT/SOCKS5/直连、带 Basic 认证的上游 CONNECT、流量统计、未配置 relay 的 502、relay 拒绝升级时无未捕获 ws error、codebuddy.ai 上游旁路、只走代理不套沙箱。
- 未验证：真实 Koyeb 端到端链路、QQ/微信/WorkBuddy 实机、30 分钟长连接、免费实例 1 小时 scale-to-zero 与唤醒。

## 6. Koyeb 约束

- Koyeb Web Service 支持 WebSocket；应用需要监听 `0.0.0.0:$PORT`。
- 老免费 Starter 只有 FRA / WAS 区域与 1 个免费实例（0.1 vCPU / 512 MB），1 小时无入站流量会 scale-to-zero；新用户可能需付费计划。以 [Koyeb pricing](https://www.koyeb.com/docs/faqs/pricing) 为准。
- [Koyeb MSA](https://www.koyeb.com/docs/legal/msa) 对匿名代理类用途有条款风险，私人、带鉴权的中继也请自评。

## 参考

- [Koyeb Monorepos / Work directory](https://www.koyeb.com/docs/build-and-deploy/monorepo)
- [Koyeb Apps / domains](https://www.koyeb.com/docs/reference/apps)
- [Koyeb Edge Network 域名格式](https://www.koyeb.com/docs/reference/edge-network)
- [Koyeb Pricing FAQ](https://www.koyeb.com/docs/faqs/pricing)
- [Koyeb MSA](https://www.koyeb.com/docs/legal/msa)
