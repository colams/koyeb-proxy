# Koyeb 用户态代理方案

| 项目 | 内容 |
| --- | --- |
| 日期 | 2026-12-22 |
| 版本 | v2 · relay 已改用 NestJS 实现；local-proxy 待实现 |
| 运行环境 | macOS，无管理员权限 |
| 使用场景 | 在 QQ / 微信 / WorkBuddy 内配置代理，经 Koyeb 中继访问腾讯 / WorkBuddy 服务 |

> **实现状态**：Koyeb 端 [`relay/`](relay/README.md) 已改用 NestJS 实现，Swagger / Knife4j 文档与用法见 [中继使用文档](docs/中继使用文档.md)；本机 `local-proxy` 正改为 macOS Electron 桌面端：[desktop/ PoC](desktop/README.md) 已能选择 App 并经代理启动；Electron main 启动时会自动开启内置 local-proxy（HTTP CONNECT 7890 + SOCKS5 7891）。已有界面「Koyeb 中继设置」（中继地址、RELAY_TOKEN、可选上游代理）用 safeStorage 加密保存并自动生效；已加入按 App 的网络流量统计（总/出站/入站）；连接测试/白名单编辑仍待补。设计见 [桌面端应用设计文档](docs/桌面端应用设计文档.md)，网络规格见 [本机代理实现文档](docs/本机代理实现文档.md)。

## 1. 方案摘要

在 `127.0.0.1` 上运行一个用户态本地代理（HTTP CONNECT + SOCKS5）。三个 App 把它们的内置代理指向这个本地端口；本地代理通过当前的 `HTTPS_PROXY` 连到部署在 Koyeb 的常驻 Web Service，再用 WebSocket 承载原始 TCP 字节流，由 Koyeb 连接目标服务器。

```text
QQ / 微信 / WorkBuddy
  │  App 内置代理：HTTP 127.0.0.1:7890 （SOCKS5 可用 127.0.0.1:7891）
  ▼
local-proxy（只监听 127.0.0.1）
  │  域名路由 + 上游 CONNECT + WebSocket 隧道客户端
  ▼  经现有 HTTPS_PROXY 发 CONNECT 到 <service>.koyeb.app:443
Koyeb Web Service（长期运行）
  │  Token 校验 → 域名 / 端口 / 私网检查 → net.connect
  ▼
腾讯 / WorkBuddy 目标服务器
```

**核心特点**：

- 不安装 VPN、不建 TUN、不改系统代理，不需要管理员权限；
- 不做 TLS 中间人，不安装本地 CA：WebSocket 里只传原始 TCP 字节，TLS 仍然是 App 与目标服务器端到端；
- 不依赖应用外的透明拦截：只服务明确配置了代理的 App；
- 中继跑在 Koyeb 的长驻容器中，适合 QQ / 微信 / WorkBuddy 的长连接。

## 2. 目标、约束与非目标

### 2.1 目标

1. QQ、微信、WorkBuddy 在应用内设置本地 HTTP 代理后，能正常访问腾讯 / WorkBuddy 的服务端；
2. 走通「App → 本地代理 → 现有上游代理 → Koyeb → 目标」链路；
3. 不需要管理员权限，不改动系统网络设置；
4. 中继带鉴权，不是开放代理。

### 2.2 已确认的约束

1. 本机 macOS 当前用户没有管理员权限；
2. 三个 App 都能在自身设置里配置代理；
3. 当前机器只有 shell 中的带认证 `HTTPS_PROXY` 能出网；直连外部站点超时；
4. 使用 Koyeb 作为中继，不使用其他 PaaS。

### 2.3 非目标

- 不做系统级 VPN，不接管无视代理设置的程序；
- 不代理 UDP（QQ / 微信 / 腾讯会议的音视频通话等可能不工作）；
- 不做 HTTPS 解密、不读请求内容、不缓存数据；
- 不提供公开、多人共享的代理服务。

## 3. 本机网络实测（2026-12-22）

| 测试 | 结果 |
| --- | --- |
| 不经代理直连 www.qq.com | 约 8 秒超时 |
| 经现有 HTTPS_PROXY：www.qq.com | CONNECT 返回 501 |
| 经现有 HTTPS_PROXY：www.tencent.com | CONNECT 返回 403 |
| 经现有 HTTPS_PROXY：部分域名 | CONNECT 返回 200，随后 TLS 握手被断开 |
| app.koyeb.com | HTTP 200 |
| www.koyeb.com、www.koyeb.com/docs | HTTP 200 |
| https://app.koyeb.com/v1/apps（无 Token） | HTTP 401，属正常；说明 API 可达 |
| 真实 `*.koyeb.app` 服务域名（如 www.koyeb.app） | TLS 正常，HTTP 200 |

结论：

- 现有 `HTTPS_PROXY` 是这台机器唯一可用的出网路径，且它按域名选择性放行；
- **CONNECT 返回 200 不等于真的能通**：有的域名在后续 TLS 阶段被断。因此不能用「先试上游，失败再试中继」的探测法，要靠明确的域名规则；
- Koyeb 的控制台、API 和 `*.koyeb.app` 服务域名在当前上游代理下可达，因此不需要额外准备自定义域名。

> 以上为一次性实测，网络策略可能变化；开始实现前应再跑一遍前置验证。

## 4. 使用 Koyeb 的前提与限制

### 4.1 计划与费用

Koyeb 在 2026-02-17 加入 Mistral AI 后调整了计划：

- **新用户**：需要有效的支付方式，并从付费计划开始（Pro $29/月起 + 计算资源，$10 计算额度包含在内）；
- **已有的 Starter 组织**：继续保留免费的 1 个 Free Instance（512 MB 内存、0.1 vCPU、2 GB 磁盘）；
- 付费计划可选更多区域和实例规格；请以 Koyeb 控制台当时显示为准。

来源：https://www.koyeb.com/blog/koyeb-is-joining-mistral-ai-to-build-the-future-of-ai-infrastructure

### 4.2 免费 Starter 的限制

- 免费实例仅在 Frankfurt（FRA）或 Washington, D.C.（WAS）两个区域可选；
- 连续 **1 小时没有入站流量**会自动 scale-to-zero，且不能关闭；睡眠后首次请求有 cold start；
- 1 个组织只有 1 个免费 Web Service；
- 官方 FAQ 写明每月有 100 GB 出站流量免费（超出费用与后续政策以官方为准）；
- 免费实例没有自定义扩缩容配置。

付费时可以考虑延迟更低的区域（例如新加坡 SIN、东京 TYO）；选择前先实测。

### 4.3 条款提醒

Koyeb 的 [Master Services Agreement](https://www.koyeb.com/docs/legal/msa) 在 Application 合规条款里把 `proxy anonymization services` 作为违规示例之一。带 Token、只允许特定域名的私人中继并不是公开的匿名代理，但仍有被判定为滥用的风险。不要公开发布中继地址、不要把中继做成开放代理。

### 4.4 Koyeb 能力

- Koyeb Web Service 支持 WebSocket；服务通过 HTTPS 域名访问；
- 应用必须监听 `0.0.0.0:$PORT`（Koyeb 会注入 `$PORT`）；
- 可用 HTTP 健康检查 `/healthz`；
- 另有可选的 TCP Proxy 能力（公开预览，面向付费计划），可直接暴露 TCP 端口；本方案优先用 443 端口上的 WebSocket，因为现有 `HTTPS_PROXY` 已确认可以 CONNECT 到 `*.koyeb.app:443`。

## 5. 总体架构

```text
                 App 内置代理
 QQ / 微信 / WorkBuddy ───────────────┐
                                      ▼
                        local-proxy @ 127.0.0.1:7890 (HTTP)
                        local-proxy @ 127.0.0.1:7891 (SOCKS5)
                                      │
                 ┌────────────────────┴────────────────────┐
                 │ 规则：腾讯 / WorkBuddy 域名 → Koyeb 中继   │
                 │ 规则：本机地址 / bypass → 直连            │
                 │ 规则：中继域名永远走上游，禁止再进中继      │
                 └────────────────────┬────────────────────┘
                                      │ 使用当前 HTTPS_PROXY
                                      │ CONNECT <service>.koyeb.app:443
                                      ▼
                        Koyeb Web Service（常驻 Node 22 进程）
                        /healthz   /tunnel (WebSocket Upgrade)
                                      │
                                      │ Bearer Token、host / port 白名单、私网检查
                                      ▼
                        net.connect(目标域名, 端口)
                                      ▼
                        腾讯 / WorkBuddy 目标（端到端 TLS）
```

关键边界：WebSocket 里承载的是**原始 TCP 字节**，不是 HTTP 请求内容。TLS 由 App 与目标服务器直接协商并终止，中继看不到明文，也不需要 App 信任任何本地证书。因此应用可能使用的 TLS 证书固定、专有协议、HTTP/2 或 WebSocket 都不会被破坏。

## 6. 组件设计

### 6.1 local-proxy（本机用户态进程）

- 语言/运行时：Node.js 22（本机已装有 v22.22.1）；只监听回环地址。
- 入口：
  - HTTP 代理 / CONNECT：`127.0.0.1:7890`；
  - SOCKS5：`127.0.0.1:7891`（App 支持时可用，支持域名交给代理解析的 `socks5h`）。
- 上游：从当前 shell 的 `HTTPS_PROXY` 读取带认证的上游代理地址。**只向该上游代理发送 `Proxy-Authorization`**，不泄露给目标站点。
- 承担的工作：
  1. 接受 App 发来的 HTTP CONNECT / SOCKS5 请求；
  2. 按第 7 节规则决定走 Koyeb 中继还是直连/bypass；
  3. 经现有 `HTTPS_PROXY` 对 `<relay-host>:443` 发起 CONNECT；
  4. 与 Koyeb 完成 TLS + WebSocket Upgrade（带 Bearer Token）；
  5. 把 App 的 TCP 字节和 WebSocket 二进制帧互转；
  6. 处理连接超时、关闭、背压、日志脱敏；
  7. 可选：定时请求 `/healthz`，避免免费实例休眠；
  8. 可选：用 `~/Library/LaunchAgents` 配置用户级开机自启（不需要管理员）。
- 启动时校验：只能 bind `127.0.0.1` / `::1`，拒绝 `0.0.0.0`；不得把本地代理地址暴露到局域网。
- 配置与秘密：`HTTPS_PROXY` 凭据不写日志；如写入文件，权限应为 0600。
- 一个目标 TCP 连接对应一条 Koyeb WebSocket 连接（v1），简单且各连接互不影响。

### 6.2 Koyeb 中继（Web Service）

- 一个 NestJS 12（Node.js 22）常驻进程，读取 `$PORT`，监听 `0.0.0.0:$PORT`。
- 路由：
  - `GET /healthz` → 200，无敏感信息（给 Koyeb 健康检查和 keepalive 用）；
  - `GET /tunnel` 且带 `Upgrade: websocket` → 进入 WebSocket 隧道；
  - 文档（默认开启，`RELAY_DOCS_ENABLED=false` 关闭）：`GET /api`（Swagger UI）、`GET /api-json`（OpenAPI JSON）、`GET /doc.html`（Knife4j）；
  - 其他请求：404 / 426。
   - **全局门禁**：除 `GET /healthz` 与 Swagger/Knife4j 文档入口及其静态资源外，所有 HTTP 请求与 WebSocket Upgrade 必须带 `X-Relay-Colams` 请求头（值为 `RELAY_COLAMS`，未设置时默认 `colams`）；缺失/错误会直接返回 `403 {"error":"colams_required"}`。
- 文档用 `@nestjs/swagger` + Knife4j；文档入口、Authorize 步骤与 WebSocket 调用示例见 [中继使用文档](docs/中继使用文档.md)。
- 环境变量（建议在 Koyeb Secrets 中设置）：

| 变量 | 说明 |
| --- | --- |
| `RELAY_TOKEN` | 可选；本地代理与中继共用，只通过 `Authorization: Bearer` 头发送。不设置则 `/tunnel` 只校验 `X-Relay-Colams`。建议高强度随机值 |
| `RELAY_COLAMS` | **唯一建议设置的变量**，默认 `colams`；全局 `X-Relay-Colams: <值>` 门禁。建议用 Koyeb Secret 设成随机值；`/healthz` 与文档入口豁免 |
| `RELAY_ALLOWED_HOSTS` | 可选，目标域名后缀白名单（第 7 节）；不设置时用内置初始清单 |
| `RELAY_ALLOWED_PORTS` | 目标端口白名单；初版 `443,80`，根据日志补充 |
| `RELAY_MAX_CONNS` | 可选，最大并发连接数 |
| `LOG_LEVEL` | 日志级别；日志只记 Host / 端口 / 结果，不记内容 |
| `RELAY_DOCS_ENABLED` | 可选，默认 `true`；设为 `false` 则不挂载 Swagger UI / `/api-json` / Knife4j |

- 部署：Koyeb GitHub 集成或 Koyeb CLI（官方语法：`koyeb deploy <path> <app>/<service>`）。服务类型选 Web Service。
- 区域：老的免费 Starter 只能选 FRA / WAS；付费可先试 SIN / TYO（先测延迟再定）。
- 默认域名是 Koyeb 分配的 `<service>.koyeb.app`，控制台显示为准；不需要购买域名。
- 部署前可用当前上游代理测试 `https://<service>.koyeb.app/healthz` 是否可达。

### 6.3 隧道协议 v1

```text
1. App → local-proxy：CONNECT www.qq.com:443
2. local-proxy → 现有 HTTPS_PROXY：CONNECT <relay-host>:443
3. 与 Koyeb 完成 TLS 连接，发起 WebSocket Upgrade /tunnel
   Header：X-Relay-Colams: <RELAY_COLAMS> 与 Authorization: Bearer <RELAY_TOKEN>
4. local-proxy → Koyeb（文本帧）：
   {"type":"connect","host":"www.qq.com","port":443}
5. Koyeb：校验 colams → 校验 Token → 校验 host/port → DNS → 拒绝私网 IP → net.connect
6. Koyeb → local-proxy（文本帧）：{"type":"connected"}
   失败则：{"type":"error","code":"...","message":"..."}
7. 双方用二进制帧传送原始 TCP 字节，建议每帧 16–32 KiB
8. 心跳：WebSocket ping/pong（例如 20–30 秒）；任一方向断开则清理两端
```

- `RELAY_TOKEN` 只能放在 Header，不能放在 URL 或日志里。
- `X-Relay-Colams` 也放在 Header，不能放 URL 或日志；`GET /healthz` 与 Swagger/Knife4j 文档入口是豁免。
- 未收到 `connected` 前不得发送目标数据；首条消息必须是 `connect`。
- 连接失败、DNS 失败、白名单拒绝、私网地址拒绝等，都应返回结构化错误并关闭。
- 处理背压：写入阻塞时暂停读取；设定连接超时（例如 10 秒）和最大帧长。
- v1 不做多路复用；每条 TCP 连接一条 WebSocket。以后并发多再考虑复用。

## 7. 域名路由

| 目标 | 路由 | 说明 |
| --- | --- | --- |
| Koyeb 中继域名 | 现有 HTTPS_PROXY 直通 | 不能送回中继，否则形成循环 |
| 腾讯 / WorkBuddy 域名 | Koyeb 中继 | 见下方初始域名后缀 |
| `localhost`、127.0.0.1、::1、`*.local` | 直连或 App 的 bypass 列表 | 不要送到中继 |
| 其他未匹配域名 | 默认 Koyeb 中继 | 上游策略不透明，不做自动回退；若中继白名单未允许则记录 Host 待补 |

初始域名后缀（**最终以实际日志中出现的 Host 为准**）：

```text
# QQ
qq.com  gtimg.com  gtimg.cn  qlogo.cn

# 微信
weixin.qq.com  weixin.com  wechat.com  qpic.cn

# 腾讯通用 / 腾讯云 / 内容
tencent.com  tencent-cloud.net  tencent-cloud.com  tencentcs.com
tencentcloudapi.com  myqcloud.com  qcloud.com
tencentmusic.com  tencentvideo.com

# WorkBuddy / CodeBuddy
workbuddy.cn  workbuddy.ai  codebuddy.cn  codebuddy.ai
```

注意：

- 不要靠「向上游探测」来决定路由：实测上游有时 CONNECT 200 后在 TLS 阶段断开；显式规则更可靠。
- 三个 App 的流量可能访问到没有列出的域名；首次运行时看只记录 Host 的日志，把实际用到的域名补进本地规则与 Koyeb 白名单。
- **日志脱敏**：只记时间、Host、端口、路由结果、错误码；不记 URL path、查询串、请求体、Cookie、Authorization、Proxy-Authorization。

## 8. 安全设计

- 本地代理只绑定 `127.0.0.1`；拒绝非回环监听配置。
- 设置 `RELAY_TOKEN` 时，Koyeb 中继校验 `Authorization: Bearer`；失败直接拒绝（401），并做恒定时间比较。不设置时只校验 `X-Relay-Colams`。
- 除 `GET /healthz` 与 Swagger/Knife4j 文档入口及其静态资源外，所有请求先校验 `X-Relay-Colams`（缺失/错误 403，恒定时间比较）；默认值 `colams` 只是过滤器，真正防未授权应通过 Koyeb Secret 设置随机 `RELAY_COLAMS`。
- 中继不是开放代理：域名后缀白名单 + 端口白名单，白名单外一律拒绝。
- 防 SSRF：对目标域名做 DNS 解析，拒绝 127/8、10/8、172.16/12、192.168/16、169.254/16、100.64/10、::1、fc00::/7、fe80::/10 等地址；校验全部解析结果；随后直接连接已校验的 IP，防 DNS rebinding。
- 不跟随 HTTP 重定向（这里只是 TCP 字节转发，不需要改写 HTTP）。
- 凭据：`RELAY_TOKEN` 放 Koyeb Secrets；`HTTPS_PROXY` 凭据仅存在本地环境变量或权限 0600 的文件中。
- 限制：最大并发、连接超时、最大帧长；出错时清理 socket 和 WebSocket。
- 不把中继地址分享给他人；不运行公开的代理服务。

## 9. 可靠性、容量与成本

- **长连接**：Koyeb 是常驻容器，没有短时函数执行的硬性连接时长；但 Koyeb 边缘的空闲超时未被验证。部署后做 30 分钟以上的长连接测试；可用 WS ping/pong 保持活跃。
- **免费实例休眠**：1 小时无入站流量会 scale-to-zero。本地代理可每 30 分钟 GET `/healthz` 以防止休眠（这也是入站流量）；冷启动延迟需实测。
- **资源**：免费实例 0.1 vCPU / 512 MB 内存；对个人使用通常够用，但要测试并发和吞吐。
- **流量**：每月 100 GB 免费出站（见官方 FAQ）。微信 / QQ 的图片、视频、文件如果直接经过中继会很耗流量；本方案只保证文字/API 类流量，媒体可能超出限制或体验不佳。
- **区域延迟**：老免费 Starter 只有 FRA / WAS；如延迟不可接受，付费时测试 SIN / TYO。
- **UDP 不支持**：通话、直播等 UDP 流量无法使用此隧道。
- **故障处理**：中继重启、部署或网络抖动会断开现有 WebSocket，App 应自动重连。

## 10. Koyeb 部署步骤（确认后执行）

1. 在 Koyeb 创建账号/登录；确认当前是已有 Starter 老组织还是需付费，并选择区域。
2. 创建服务：Web Service，关联 GitHub 仓库或使用 Koyeb CLI；把 NestJS 中继代码部署成常驻 Node 22 进程。
3. 在 Koyeb 环境变量只设置 `RELAY_COLAMS=<随机值>`（请求头 `X-Relay-Colams` 带同样的值）；`RELAY_TOKEN`、`RELAY_ALLOWED_HOSTS` 等都有默认值，可不设（详见表与 `relay/README.md`）。
4. 设置 Health Check：HTTP GET `/healthz`；确认服务 URL 为 `<service>.koyeb.app`（以控制台为准）。
5. 部署后验证：通过现有 `HTTPS_PROXY` 访问 `https://<service>.koyeb.app/healthz`，应返回 200。
6. 配置 Koyeb 实例数为 1（免费实例不支持自定义扩缩容）。
7. 本地代理启动后，如为免费实例可增加定时 keepalive。
8. 用 Koyeb 日志查看连接结果（不要打印 token）。

## 11. 实施阶段

### 阶段 0 — 前置验证

- 确认 Koyeb 账号方案与区域；确认是否接受条款灰色风险；
- 确认 `https://<service>.koyeb.app` 经当前上游代理可达；
- 准备本地 `RELAY_TOKEN`（高强度随机）与保存方式。

### 阶段 1 — Koyeb 中继

- 实现 `/healthz`、WebSocket `/tunnel`、Token 鉴权、host/port 白名单、私网检查、`net.connect`、二进制帧转发、心跳与超时。
- 部署后先用测试脚本请求 `www.qq.com:443`，确认能收到目标 TLS 响应（或 HTTP 请求成功）。

### 阶段 2 — 本地代理

- 读取现有 `HTTPS_PROXY`，实现上游 CONNECT（含 407）；
- 实现 HTTP CONNECT 入口（7890）和 SOCKS5 入口（7891）；
- 实现到 Koyeb 的 WebSocket 隧道客户端；实现路由、直连/bypass、日志与超时；
- 增加可选 keepalive 与用户级 LaunchAgent。

### 阶段 3 — 三个 App 接入与验收

- QQ、微信、WorkBuddy 的代理分别设为 `127.0.0.1:7890`（SOCKS5 则 7891）；
- bypass 设置 `localhost,127.0.0.1,::1`；
- 按第 12 节验收；按日志补全白名单。

### 阶段 4 — 加固与文档

- 令牌轮换、连接数限制、错误记录、日志脱敏；
- 记录最终域名白名单、实测延迟与边界；
- 整理本地启动脚本与操作说明。

## 12. 验收清单

- [ ] `curl -x http://127.0.0.1:7890 https://www.qq.com/` 经 Koyeb 中继返回 200（对照：现有上游直接访问 www.qq.com 是 501）；
- [ ] `curl -x socks5h://127.0.0.1:7891 https://www.qq.com/` 同样成功；
- [ ] 不安装本地 CA 时 TLS 校验通过，证书 issuer 是目标站原证书；
- [ ] 除 `GET /healthz` 与 Swagger/Knife4j 文档入口外，缺/错 `X-Relay-Colams` 的请求返回 403；带对的请求继续原路由；`/healthz` 与文档入口不带 Header 仍 200；
- [ ] 无 Token 或错误 Token 的 WebSocket 升级返回 401（需先带对 `X-Relay-Colams`）；
- [ ] 不在白名单的域名被拒；`169.254.169.254`、`127.0.0.1` 等私网地址被拒；
- [ ] 一条 WebSocket 连接持续 30 分钟仍可用（心跳正常）；
- [ ] 免费实例空闲 1 小时 scale-to-zero 后能被唤醒；keepalive 是否有效需实测；
- [ ] QQ、微信、WorkBuddy 能正常登录并完成基本操作，观察至少 10 分钟无异常断线；
- [ ] 日志中没有 URL、Cookie、Authorization、Proxy-Authorization；
- [ ] 观察流量与延迟，确认在 Koyeb 免费额度内且可接受。

## 13. 配置骨架（示意，最终格式待定）

```json
{
  "listen": { "http": "127.0.0.1:7890", "socks5": "127.0.0.1:7891" },
  "upstreamProxyEnv": "HTTPS_PROXY",
  "relay": {
    "wsUrl": "wss://<service>.koyeb.app/tunnel",
    "tokenEnv": "RELAY_TOKEN",
    "colamsEnv": "RELAY_COLAMS"
  },
  "routing": {
    "direct": ["localhost", "127.0.0.1", "::1", "*.local"],
    "relay": ["*.qq.com", "*.tencent.com", "*.weixin.com", "*.workbuddy.cn", "*.workbuddy.ai", "*.codebuddy.cn", "*.codebuddy.ai"],
    "default": "relay"
  },
  "keepalive": { "url": "https://<service>.koyeb.app/healthz", "intervalMinutes": 30 }
}
```

注意：JSON 不支持注释；`relay` 的最终域名列表须由实际 Host 日志补齐。SOCKS5 客户端请用 `socks5h`，域名交给代理解析，避免本机 DNS 泄露。

## 14. 待确认

1. 你的 Koyeb 是已有 Starter 老组织，还是需要订阅付费计划？
2. 选择哪个区域（免费仅 FRA / WAS；付费可考虑 SIN / TYO）？
3. 是否接受 Koyeb 条款层面的灰色风险，并仅限私人使用？
4. 只给 QQ / 微信 / WorkBuddy 使用，还是要把它当通用浏览器代理？

## 15. 参考来源

- Koyeb 加入 Mistral AI 公告（新用户计划说明）：https://www.koyeb.com/blog/koyeb-is-joining-mistral-ai-to-build-the-future-of-ai-infrastructure
- Koyeb Pricing FAQ：https://www.koyeb.com/docs/faqs/pricing
- Koyeb Instances：https://www.koyeb.com/docs/reference/instances
- Koyeb Scale-to-Zero：https://www.koyeb.com/docs/run-and-scale/scale-to-zero
- Koyeb TCP Proxy 公告：https://www.koyeb.com/blog/tcp-proxy-expose-tcp-ports-publicly
- Koyeb API 文档：https://www.koyeb.com/docs/reference/api
- Koyeb MSA：https://www.koyeb.com/docs/legal/msa