# desktop — 走代理的 App（macOS Electron）

macOS Electron 桌面端。Electron main 启动时自动开启内置 local-proxy（`127.0.0.1:7890` HTTP CONNECT / `127.0.0.1:7891` SOCKS5），扫描本机 App，在「App 路由配置」列表里给每个 App 设置开关后点 **启动**。

不需要开终端，不需要管理员权限。  

> 打包后应用显示名与窗口标题为 **PoC Tool**（`package.json` 的 `productName`；窗口标题、macOS 菜单栏应用名、托盘 tooltip 均为 PoC Tool）。`userData` 仍固定为 `koyeb-proxy-desktop`（`main.ts` 里 `app.setPath`），避免改名导致已保存的配置/流量统计"看起来丢失"。  
设计依据见 [桌面端应用设计文档](../docs/桌面端应用设计文档.md)；local-proxy 实际行为见 [本机代理实现文档](../docs/本机代理实现文档.md)。

## 能做什么

- 扫描 `/Applications` 与 `~/Applications` 的 `.app`，显示名称、bundleId、路径、是否运行；所有 App 在一个「App 路由配置」列表里，每行三个开关（走本地代理 / 走 Koyeb 中继 / 套沙箱）+ 启动按钮。
- 路由开关存在 `~/Library/Application Support/koyeb-proxy-desktop/config.json`（0600）的 `appRouting`（App id → `{ proxy, relay, sandbox }`）；旧版 `configuredApps` 自动迁移为 `{ proxy: true, relay: false, sandbox: false }`；没有这个字段的旧路由默认 `sandbox: false`（「套沙箱」不选中）。
- **启动**：按当前开关组合决定——「走本地代理」开：注入代理环境变量，「套沙箱」默认不选中（只走代理，`buildProxyOnlyLaunchSpec`，不套 sandbox-exec），勾上才用 `/usr/bin/sandbox-exec -p <策略> <App 可执行文件>` 启动并限制出网；两个开关都关：普通启动（直接 spawn，不套 sandbox、不注入代理）；「走 Koyeb 中继」只影响 local-proxy 的转发行为，不改变 App 启动方式。
  - 给子进程注入 `HTTP_PROXY`/`HTTPS_PROXY`（大小写都设）、`ALL_PROXY=socks5h://127.0.0.1:7891`、`NO_PROXY`、`NODE_USE_ENV_PROXY=1`；
  - Chromium / Electron 类 App 追加 `--no-sandbox --proxy-server=http://127.0.0.1:7890 --proxy-bypass-list=localhost;127.0.0.1;::1`；
  - sandbox 策略 `(deny network-outbound)` 只放行 `localhost:*` 与系统 DNS 的 mDNSResponder unix socket；
  - App 已运行则直接退出旧实例并重启（不询问）；启动 600ms 后检查进程是否还在（`EXITED_EARLY`）。
- 状态条显示 `sandbox-exec` 是否可用、内置 local-proxy 7890/7891 是否监听中、relay 是否已配置。
- **内置 local-proxy**（Electron main 内，不需要单独进程）：
  - `localhost` / `*.local` / `127.*` / `::1` 直连；其它目标默认走「上游 HTTP CONNECT → TLS → Koyeb relay `/tunnel` → 目标」；
  - 未配置 relay 时，非本机请求返回 HTTP 502 `{"error":"RELAY_NOT_CONFIGURED"}`，不会偷偷直连；localhost 目标仍能直连；
  - 没有可配置的路由表/本地域名白名单（域名限制在 relay 端：未设 `RELAY_ALLOWED_HOSTS` 时默认允许所有合法域名）。
- **Koyeb 中继设置**界面：ws URL、`RELAY_TOKEN`（回显已保存值，默认 `koyeb-proxy-relay`）、上游代理 URL（可选）；保存并应用后自动重启 local-proxy。
- **测试连接**按钮：对当前保存的 relay 配置做端到端探测（上游 CONNECT → TLS → WS 升级 → connect 帧 → connected），成功显示「链路正常」，失败显示精确错误码（如 `RELAY_AUTH_FAILED`、`HOST_NOT_ALLOWED`）与使用的配置快照。
- **网络流量统计**：顶部总流量/↑ 出站/↓ 入站，下方按程序聚合看（同一 App 的多个进程/子进程合并为一行，不再按 identity id 分开）；只统计走本地代理的 TCP 载荷；持久化到 `traffic-stats.json`（0600）；有「清零」。
- **非阻塞失败提示**：连接失败（relay 503、token/colams 不符、域名被 relay 拒绝、超时等）只显示底部 toast；**同一错误码每次应用启动只 toast 一次**（完整错误仍写 `[tunnel]` stderr 日志），不弹模态框；`uncaughtException`/`unhandledRejection` 也只写 stderr + toast。
- **系统托盘（任务栏/菜单栏）图标**：客户端图标（`resources/icon/`，`scripts/build-icons.mjs` 生成 PNG / icns / ico）同时用作窗口图标与 macOS Dock 图标；托盘图标点击显示主窗口，右键菜单展示本地代理 / Koyeb 中继 / 总流量状态并支持退出，每 3 秒刷新一次状态。

## 当前限制

- 没有白名单编辑、清除已保存凭据的按钮、zshrc 编辑器、登录自启；打包未做代码签名/公证（ad-hoc 签名）。
- **界面里没有 X-Relay-Colams 字段**：`RELAY_COLAMS` 只从环境变量读取，默认 `colams`，必须与 relay 侧一致。
- **是否走 Koyeb 由客户端自己决定**：`resolveNetworkSettings()` 只要 wsUrl 非空就认为 relay 已配置。token 优先级为 已保存 > 环境变量 > 默认值 `koyeb-proxy-relay`；relay 侧设了其它 `RELAY_TOKEN` 时才需要在界面填相同值。
- 界面显示黄色提示「本地代理已自动启动，但还没配置 Koyeb 中继」时，表示 relay 未配置，**不是** local-proxy 没启动。
- `sandbox-exec` 是已被 Apple 弃用但仍存在的工具；`--no-sandbox` 会关掉 Chromium 内层 sandbox（勾了「套沙箱」时外层 Seatbelt 仍拒绝外部出网）。
- Apple App Sandbox 的系统 App（如 TextEdit、Calculator）直接执行会被系统 SIGKILL，扫描不包含 `/System/Applications`；第三方 App 也可能有兼容问题。不能自动绕过的 App 只能手动配置，UI 会提示早退错误。
- 没有 keepalive、没有逐连接 JSON 日志（目前只有 toast/stdout）；没有完成真实 Koyeb 端到端验收。

## 运行

需要 Node.js 22。在仓库根目录：

~~~bash
cd desktop
npm ci
npm start
~~~

`npm start` 会先 `npm run build`（TypeScript → `dist/` 并复制 renderer），再启动 Electron。

### 这台机器常见的两个环境注意

1. **Electron 二进制下载**：GitHub 被当前上游代理 403 时，用 npmmirror 镜像下一次：

   ~~~bash
   ELECTRON_MIRROR='https://cdn.npmmirror.com/binaries/electron/' \
   ELECTRON_CUSTOM_DIR="$(node -p "require('./node_modules/electron/package.json').version")" \
   node node_modules/electron/install.js
   ~~~

   `npm ci` 后第一次 `npm start` 也会触发 electron CLI 下载；已执行过就不用。
2. **`ELECTRON_RUN_AS_NODE=1`**：DSH/某些宿主环境会带这个变量，它让 Electron 以 Node 模式跑、看不到界面。用 `env -u ELECTRON_RUN_AS_NODE npm start`。`launch-plan` 也会删除传给子进程的这个变量。

### 测试 / 构建

~~~bash
npm run build       # tsc + 复制 renderer
npm run typecheck   # tsc --noEmit
npm test            # Vitest：5 个文件、35 项
~~~

35 项覆盖：sandbox profile、Chromium 参数、代理环境变量、Chromium 检测、配置读写（0600 原子写入）、进程匹配、local-proxy 的 HTTP CONNECT / SOCKS5 / 直连 / 未配置 relay 的 502 / 带 Basic 认证的上游 CONNECT / 只设 wsUrl 即启用 relay 的设置读取 / `codebuddy.ai` 直连上游旁路（`isUpstreamDirectHost`）、流量统计（出站/入站/总量、按程序聚合归因、旧统计合并迁移、持久化、清零、lsof 反查），以及「relay 拒绝 WebSocket 升级时不产生未捕获 ws error」、token 保存/回读/清除的 store 持久化、`buildProxyOnlyLaunchSpec`（只走代理不套沙箱）、`normalizeConfig` 的 `sandbox` 默认值。「测试连接」按钮的端到端探测逻辑复用 `openRelayTunnel`，不新增测试文件。

## 打包与分发

`npm run package`（= `npm run build && electron-builder --mac`）会生成 arm64 的 dmg + zip 到 `desktop/release/`：

- `PoC Tool-0.1.0-arm64.dmg` — 挂载后把 `PoC Tool.app` 拖到 `Applications` 即可安装（DMG 里带 Applications 快捷方式）；
- `PoC Tool-0.1.0-arm64.zip` — 解压得到 `PoC Tool.app`；
- `release/mac-arm64/PoC Tool.app` — 未压缩的 app 目录；
- `*.blockmap` — 自动更新用的差分块映射（当前未接入自动更新）。

`npm run package:dir` 只生成 `release/mac-arm64/PoC Tool.app`（不压 dmg/zip，快）。

打包要点：`package.json` 的 `build` 字段配置了 `appId`（`com.koyeb.poc-tool`）、`productName`（`PoC Tool`）、图标（`resources/icon/kp-icon.icns`）、`files`（`dist/**/*` + `package.json`，自动带上 production 依赖 `ws`）与 `asar: true`。`productName` 同时决定窗口标题、macOS 菜单栏应用名与 `.app` 名。

**本机环境的坑**：GitHub 被当前代理 403 时，electron 二进制与 electron-builder 的 dmg 工具都下载不到，要加镜像环境变量：

~~~bash
cd desktop
ELECTRON_MIRROR="https://cdn.npmmirror.com/binaries/electron/" \
ELECTRON_BUILDER_BINARIES_MIRROR="https://npmmirror.com/mirrors/electron-builder-binaries/" \
npm run package
~~~

**签名**：当前没有 Developer ID 证书，electron-builder 会跳过签名（ad-hoc 签名）。本机/自用可以运行；分发到其他 Mac 会被 Gatekeeper 拦，需要在「系统设置 → 隐私与安全性」里允许，或后续配置 Developer ID + 公证。

**部署（本机安装）**：当前用户不在 admin 组、`/Applications` 不可写，所以用 `~/Applications`：

~~~bash
cp -R "desktop/release/mac-arm64/PoC Tool.app" ~/Applications/
# 或双击 DMG 后拖到 Applications
~~~

启动时注意 `ELECTRON_RUN_AS_NODE`：DSH 宿主环境会带这个变量，直接用命令行启动 Electron 会变成 Node 模式（无窗口）。用 `env -u ELECTRON_RUN_AS_NODE open ~/Applications/"PoC Tool.app"`，或从 Finder 双击。

## 手动验收

1. `npm start` 打开窗口，应看到「走代理的 App」和「添加本地 App」；状态条显示 `sandbox-exec ✓ 可用`、`本地代理 7890 / 7891 ✓ 监听中`。可用 `lsof -nP -iTCP:7890 -sTCP:LISTEN` 确认是 Electron 进程在监听。
2. 在「App 路由配置」列表里给目标 App 打开「走本地代理」或「走 Koyeb 中继」开关；「套沙箱」默认不选中（只走代理不限制出网），需要限制出网时再勾上（需 sandbox-exec）。
3. 点该行的「启动」；若已在运行会直接退出旧实例并重启。成功显示 PID，列表变为正在运行。
4. 可看到命令含 `--no-sandbox --proxy-server=http://127.0.0.1:7890`。外部目标还需要配置 relay（见下）；否则得到 502 `RELAY_NOT_CONFIGURED`。
5. 流量统计：启动一个本机 HTTP 服务，用 `curl -x http://127.0.0.1:7890 --proxytunnel --noproxy '' http://127.0.0.1:<端口>/` 走一次，约 1 秒后「网络流量」出现 `curl` 行。
6. sandbox 基本效果（不依赖 Electron）：

   ~~~bash
   PROFILE='(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*")) (allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))'
   sandbox-exec -p "$PROFILE" /usr/bin/curl -sS --noproxy '*' -m 2 http://1.1.1.1/   # 应连接失败
   ~~~

## 配置 Koyeb 中继

界面「Koyeb 中继设置」三个字段：

- **Koyeb 中继地址**：`wss://colams.koyeb.app/tunnel`（域名从 Koyeb 控制台的 Service URL/Domains 复制，不要手拼）
- **RELAY_TOKEN**：输入框**回显已保存的 token**（方便确认已保存）；非空 = 保存/替换，清空并保存 = 清除（清除后自动使用默认值 `koyeb-proxy-relay`）。只有 relay 侧设置了其它 `RELAY_TOKEN` 时才需要填相同值。
- **上游代理 URL（可选）**：`http://user:pass@host:port`；留空保持已有 / 环境变量值。

`RELAY_COLAMS` 不在表单里，只读环境变量；默认 `colams`。点「保存并应用」后凭据用 Electron `safeStorage` 加密保存到 `config.json` 的 `network`，并自动 stop/start 内置 local-proxy。`config.json` 里没有明文 token。

用环境变量配置时的缺省：

~~~bash
cd desktop
RELAY_WS_URL='wss://colams.koyeb.app/tunnel' \
RELAY_TOKEN='<RELAY_TOKEN，relay 没设可省略>' \
RELAY_COLAMS='<RELAY_COLAMS，relay 没设可省略>' \
env -u ELECTRON_RUN_AS_NODE npm start
~~~

- 上游：`KOYEB_UPSTREAM_PROXY` 优先，否则 `HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` / `http_proxy`。
- 中继：`KOYEB_RELAY_WS_URL` / `RELAY_WS_URL` 非空即被视为已配置；`RELAY_TOKEN` 有默认值 `koyeb-proxy-relay`（已保存 > 环境变量 > 默认值），relay 侧设了其它 token 时才需要同步填。
- 保存的 wsUrl/token 优先于环境变量；缺的字段回退环境变量。`RELAY_COLAMS` 只读环境变量，默认 `colams`，与 relay 侧必须一致。
- `RELAY_CONNECTED_TIMEOUT_MS`（可选，1–120000ms，默认 15000）：等待 relay `connected` 帧的独立预算，与共享预算（上游 CONNECT + TLS + WS 握手）分开计算；relay 侧对目标 DNS+TCP 建连默认允许 10s，跨境场景调大可避免客户端先超时。
- 这些值只在 Electron main 内存里使用，不发给 renderer。

## 下一步

1. 中继白名单管理；
2. 清除已保存凭据 / 凭据轮换提示；
3. zshrc helper 模式（`proxy-on`、`proxy-off`、`proxy-status`、`proxy-run`）；
4. 登录自启、Developer ID 签名与公证；
5. 真实 App 兼容性和 Koyeb 端到端验收。

## 相关文档

- [docs/桌面端应用设计文档.md](../docs/桌面端应用设计文档.md) — 决策、sandbox、设置界面、未做项
- [docs/本机代理实现文档.md](../docs/本机代理实现文档.md) — local-proxy 的当前实现细节
- [docs/中继使用文档.md](../docs/中继使用文档.md) — 契约、Swagger/Knife4j
- [relay/README.md](../relay/README.md) — relay 部署与环境变量
