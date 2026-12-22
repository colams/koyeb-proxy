# desktop — 走代理的 App（macOS Electron PoC）

这是 macOS 桌面端 PoC：Electron main 启动时自动在内部开启 local-proxy（127.0.0.1:7890/7891），扫描本机 App，选一个加入「走代理的 App」，然后点 **经代理启动**。
不用打开终端，不需要管理员权限。

设计说明见 [桌面端应用设计文档](../docs/桌面端应用设计文档.md)；local-proxy 核心的协议设计见 [本机代理实现文档](../docs/本机代理实现文档.md)。

## 当前 PoC 能做什么

- 扫描 `/Applications` 与 `~/Applications` 的 `.app`，显示名称、bundleId、路径和是否运行；
- 把选中的 App 存在 `~/Library/Application Support/koyeb-proxy-desktop/config.json`（0600）；
- 给「走代理的 App」显示 **经代理启动** 按钮：
  - 从 Electron main 用 `/usr/bin/sandbox-exec -p <策略> <App 可执行文件>` 启动，不打开 Terminal；
  - 给子进程注入 `HTTP_PROXY`/`HTTPS_PROXY`（大小写都设）、`ALL_PROXY=socks5h://127.0.0.1:7891`、`NO_PROXY`、`NODE_USE_ENV_PROXY=1`；
  - Chromium / Electron 类 App 追加 `--no-sandbox --proxy-server=http://127.0.0.1:7890 --proxy-bypass-list=localhost;127.0.0.1;::1`；
  - sandbox 策略禁止一切 `network-outbound`，只允许 `localhost:*` 和系统 DNS 的 mDNSResponder unix socket；
  - 如果 App 已经在运行，弹窗询问是否退出旧实例并重新启动；
  - 启动 600ms 后检查进程是否仍在，避免把“立即退出”误报成成功。
- 状态条显示 `sandbox-exec` 是否可用、`本地代理 7890 / 7891 ✓ 监听中` 还是启动失败。
- **Electron main 启动时自动开启内置 local-proxy**：
  - 127.0.0.1:7890 HTTP CONNECT，127.0.0.1:7891 SOCKS5（仅 CONNECT，ATYP=3）；退出应用时关闭；
  - `localhost` / `127.*` / `::1` / `*.local` 直连；其他目标默认走「上游 CONNECT → TLS → Koyeb relay /tunnel → 目标」；
  - 在界面「Koyeb 中继设置」填写 Koyeb 中继地址（`wss://.../tunnel`）、`RELAY_TOKEN`、可选上游代理 URL，点「保存并应用」后自动重启 local-proxy 并生效；
  - 也支持环境变量缺省：上游 `KOYEB_UPSTREAM_PROXY` 或 `HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` / `http_proxy`；中继 `RELAY_WS_URL` + `RELAY_TOKEN`。保存的 wsUrl/token 优先，缺的字段回退到环境变量；升级时还会发送 `X-Relay-Colams`，值为 `RELAY_COLAMS`（默认 `colams`）；
  - 未配置中继时，非本机请求返回 `502 {"error":"RELAY_NOT_CONFIGURED"}`，不会偷偷直连；本机 localhost 目标仍可直连（已测试）。
- **网络流量统计**：
  - 顶部卡片：总流量、↑ 出站、↓ 入站；下方「App / 进程」表格每行也有出站、入站、总量三列，每秒刷新；
  - 方向：出站 = App → 目标（上行），入站 = 目标 → App（下行）；
  - 只统计经本地代理成功建隧道后的 TCP 载荷字节，不含 CONNECT/SOCKS 握手和 WebSocket 控制帧，也不含绕过代理的流量；
  - 按连接来源识别：`lsof` 用客户端 localhost 端口反查 ESTABLISHED 连接，过滤 Electron 自己后，用 `ps` 的 `.app/Contents` 路径归并到 App（helper 也归同一个 App）；非 App 记进程名（如 curl），失败记「未识别进程」；
  - 累计值持久化到 `~/Library/Application Support/koyeb-proxy-desktop/traffic-stats.json`（0600，重启后续累计）；面板有「清零」按钮。

### 还没做 / 仍有限制

- 已有界面「Koyeb 中继设置」：中继地址、`RELAY_TOKEN`、可选上游代理 URL；
  凭据经 Electron `safeStorage`（macOS 上由 Keychain 支持）加密后以 base64 存入 `config.json` 的 `network` 字段，**界面不回显 token**；
  留空 token 保持原值；保存成功会重启内置 local-proxy；中继地址只接受 `wss://.../tunnel`。
- 还没有「测试连接」按钮、白名单编辑、清除已保存凭据的按钮。
- 如果中继未配置，界面会显示黄色提示「本地代理已自动启动，但还没配置 Koyeb 中继」。这不是 local-proxy 没启动。
- 没有做 zshrc 编辑器、托盘、登录自启、正式打包。
- `sandbox-exec` 是已弃用但仍存在的系统工具；`--no-sandbox` 会关掉 Chromium 内层 sandbox（外层 Seatbelt 仍拒绝外部出网）。
- Apple App Sandbox 的系统 App（如 TextEdit、Calculator）直接执行会被系统 SIGKILL，所以扫描范围**不含** `/System/Applications`；
  对第三方 App 也可能有兼容性问题。不能自动绕过的 App 只能手动配置，UI 会明确提示早退错误。

## 运行

需要 Node.js 22.12+（本机 22.22.1 可用）。在仓库根目录：

```bash
cd desktop
npm ci
npm start
```

`npm start` 会先 `npm run build`（TypeScript → `dist/` 并复制 renderer），再启动 Electron。

### 这台机器的两个环境注意事项

1. **Electron 二进制下载**：从 GitHub 下 Electron 会被当前上游代理 403；用 npmmirror 镜像下载一次：

   ```bash
   ELECTRON_MIRROR='https://cdn.npmmirror.com/binaries/electron/' \
   ELECTRON_CUSTOM_DIR="$(node -p "require('./node_modules/electron/package.json').version")" \
   node node_modules/electron/install.js
   ```

   `npm ci` 后第一次 `npm start` 时 electron CLI 会自动调用下载；若已按上面执行过就不用再下。
2. **`ELECTRON_RUN_AS_NODE=1`**：DSH/某些宿主环境里会带这个环境变量，它会让 Electron 以 Node 模式运行、看不到界面。
   在这种环境里用 `env -u ELECTRON_RUN_AS_NODE npm start`。普通终端一般不需要。
   我们的 `launch-plan` 也会将传给子进程的 `ELECTRON_RUN_AS_NODE` 删除，否则 Electron 类 App 会被当 Node 跑。

### 测试 / 构建

```bash
npm run build       # tsc + 复制 renderer 到 dist
npm run typecheck   # tsc --noEmit
npm test            # Vitest：18 个测试
```

18 个测试覆盖 sandbox profile、Chromium 参数、代理环境变量、Chromium 检测、配置读写（0600 原子写入）、进程匹配，
local-proxy 的 HTTP CONNECT / SOCKS5 / 直连 / 未配置 relay 的 502 / 带 Basic 认证的上游 CONNECT，
以及流量统计（出站/入站/总量、按 App 归因、持久化、清零、lsof 来源反查）。

## 手动验收（PoC）

1. `npm start` 打开窗口，应看到「走代理的 App」和「添加本地 App」两块；状态条显示 `sandbox-exec ✓ 可用`、`本地代理 7890 / 7891 ✓ 监听中`。
   同时可用 `lsof -nP -iTCP:7890 -sTCP:LISTEN` 确认是 Electron 进程在监听（不需要另开 local-proxy 进程）。
2. 在添加列表里选一个第三方 App（如本机已有的 `AionUi`），点「配置走代理」→ 它出现在上方清单，出现「经代理启动」按钮。
3. 点「经代理启动」/ 若已在运行会问是否退出并重启。成功会显示 `已通过 sandbox 启动「…」 · PID …`，列表变为正在运行。
4. 可在终端用 `ps -axww -o pid=,command= | grep AionUi` 看到启动命令里有 `--no-sandbox --proxy-server=http://127.0.0.1:7890`。
   local-proxy 已在本进程内监听；外部目标还需要配置 `RELAY_WS_URL` + `RELAY_TOKEN`（见上），否则会收到 502 `RELAY_NOT_CONFIGURED`。
5. 流量统计：启动一个本机 HTTP 服务，用 `curl -x http://127.0.0.1:7890 --proxytunnel --noproxy '' http://127.0.0.1:<端口>/` 走一次本地代理，约 1 秒后「网络流量」会出现 `curl` 行，卡片显示总/出站/入站。
6. 退出 App 后，在某个 shell 里测试 sandbox 基本效果（不依赖 Electron）：

   ```bash
   PROFILE='(version 1) (allow default) (deny network-outbound) (allow network-outbound (remote ip "localhost:*")) (allow network-outbound (remote unix-socket (path-literal "/private/var/run/mDNSResponder")))'
   sandbox-exec -p "$PROFILE" /usr/bin/curl -sS --noproxy '*' -m 2 http://1.1.1.1/   # 应连接失败
   ```

## 通过界面配置 Koyeb 中继

界面里的「Koyeb 中继设置」有三个字段：

- **Koyeb 中继地址**：`wss://<service>.koyeb.app/tunnel`；
- **RELAY_TOKEN**：只写输入框，不回显；留空表示保留已有 token；
- **上游代理 URL（可选）**：`http://user:pass@host:port`；留空表示保留已有 / 环境变量值。
- **X-Relay-Colams** 不在表单里：读 `RELAY_COLAMS` 环境变量，未设置默认 `colams`（relay 侧同默认值）。

点「保存并应用」后：凭据用 Electron `safeStorage` 加密保存到 `config.network`，并自动 stop/start 内置 local-proxy。
`config.json` 里不会出现明文 token。当前还没有「从环境变量导入」按钮（环境变量本身仍可作为缺省）。

## 用环境变量配置中继 / 上游

```bash
cd desktop
RELAY_WS_URL='wss://<service>.koyeb.app/tunnel' \
RELAY_TOKEN='<RELAY_TOKEN>' \
RELAY_COLAMS='<RELAY_COLAMS>' \
env -u ELECTRON_RUN_AS_NODE npm start
```

上游代理优先读 `KOYEB_UPSTREAM_PROXY`，否则用 `HTTPS_PROXY` / `https_proxy` / `HTTP_PROXY` / `http_proxy`。
`RELAY_COLAMS` 不设置时默认 `colams`，与 relay 的 `RELAY_COLAMS` 必须一致，否则 WebSocket Upgrade 得到 403。
这些值只在 Electron main 内存里使用，不发给 renderer。

## 下一步

1. 连接测试 + 中继白名单管理；
2. 清除已保存凭据的按钮 / 凭据轮换提示；
3. zshrc helper 模式（`proxy-on`、`proxy-off`、`proxy-status`、`proxy-run`）；
4. 托盘、登录自启、正式打包签名。

## 源码结构

```text
desktop/
  src/main.ts          Electron main：窗口、IPC、sandbox 启动、自动 start/stop 内置 local-proxy
  src/preload.ts       contextBridge 窄 API
  src/apps.ts          App 扫描（plutil -convert json）与 ps 进程匹配
  src/launch-plan.ts   sandbox 策略、Chromium 参数、代理环境变量
  src/local-proxy/     内置 local-proxy：HTTP CONNECT / SOCKS5 / 上游 CONNECT / relay 客户端 / 配置
  src/local-proxy/client-identity.ts  lsof + ps 把连接归到 App/进程
  src/traffic-stats.ts 流量总量/分 App 统计、累计 JSON 持久化、清零
  src/store.ts         config.json 读写（0600 原子写）
  src/renderer/        index.html / app.js / styles.css
  test/                Vitest
  scripts/             copy-renderer.mjs
```
