# HideNest 设备代理（`nest-agent`）

`nest-agent` 是 HideNest V2 的本地薄适配程序，运行在你自己的电脑上，负责：

1. 自动发现本机已安装的 Codex / Antigravity 宿主环境；
2. 后台常驻并与远端 Nest 控制台保持心跳和指令同步；
3. 按你在网页控制台里的开关，安全写入宿主 hooks / 只读 MCP 配置并上报已绑定房间的对话材料。

> **隐私与边界**：`nest-agent` 只会读取你在 Nest 控制台里**明确绑定**的房间，未绑定会话不会被读取或上传。设备令牌与宿主令牌仅保存在本机状态目录中。

---

## 一、给人类用户的 3 步快速上手

### 前置要求
- **Node.js 20+**（终端运行 `node -v` 确认）
- 已经拿到管理员提供的 **Nest 控制台地址**（例如 `https://your-nest.example.com`）与登录账号

### 第 1 步：安装 `nest-agent`

如果你拿到的是压缩包（`.tgz`）：

```bash
npm install -g ./hide-nest-nest-agent-0.0.1.tgz
```

如果你拿到的是 Git 仓库（推荐）：

```bash
git clone https://github.com/candyxi0/nest-agent-adapter.git
cd nest-agent-adapter
npm install --omit=dev
npm install -g .
```

安装完成后检查命令是否可用：

```bash
nest-agent discover
```

### 第 2 步：配对并自动开启后台常驻 + 开机自启

1. 打开 Nest 网页控制台 → **接入与房间** → 点击 **添加设备 / 生成配对码**，复制一次性配对码。
2. 在本机终端执行（把 `<Nest地址>` 和 `<配对码>` 换成真实值）：

```bash
nest-agent pair --origin <Nest地址> --code <配对码>
```

这一条命令会**默认**自动完成：
- 与 Nest 完成设备配对；
- 注册开机自启（Windows 当前用户静默登录自启 `HKCU\...\Run` / macOS `LaunchAgent` / Linux `systemd --user`）；
- 立即在后台无窗口常驻运行，异常退出自动拉起（看到提示后即可关闭终端，重启电脑也会自动运行）。
- （仅排查调试需要前台看输出时，可附加 `--foreground`。）

### 第 3 步：在控制台连接宿主并确认信任

1. 回到 Nest 网页控制台 → **接入与房间** → 看到本机设备变为 **在线** 后，点 **连接 Codex** 或 **连接 Antigravity**。
2. **如果你使用 Codex（非常重要）**：
   - 首次连接写入 `~/.codex/hooks.json` 后，Codex 出于安全机制默认会将新全局 hook 标记为 `untrusted`（此时发消息不会触发采集）。
   - 请亲自打开 **Codex Desktop → 设置（Settings）→ Hooks**，找到来源为 `~/.codex/hooks.json` 的 4 条 Nest 全局 hook，逐一点击 **信任（Trust）**。
3. 最后运行一次体检确认全绿：

```bash
nest-agent doctor
```

4. 在网页控制台里绑定目标房间后，留意每个房间的 **整理模式** 开关：
   - 只有开启整理模式（或手动点 **立即摄取**），新同步进来的材料才会生成记忆卡；如果房间处于关闭状态，材料只会暂存在待整理区等待你手动确认。

---

## 二、常用命令速查

| 命令 | 用途 |
| --- | --- |
| `nest-agent discover` | 探测本机 Codex / Antigravity 宿主路径与版本 |
| `nest-agent pair --origin <URL> --code <CODE>` | 配对并默认注册后台常驻 + 开机自启（加 `--foreground` 可前台调试） |
| `nest-agent service status [--json]` | 查看后台常驻进程与开机自启状态 |
| `nest-agent service install [--json]` | 注册开机自启并立即在后台启动 |
| `nest-agent service start \| stop` | 手动启动或停止后台常驻进程 |
| `nest-agent service uninstall` | 停止后台进程并移除开机自启 |
| `nest-agent doctor [--json]` | 一键全链路体检（配对、连通性、后台常驻、宿主探测、Codex Hook 信任、MCP 配置） |
| `nest-agent register-codex --codex-bin <完整路径>` | 自动扫描未识别到 Codex 时手动登记真实可执行程序路径 |

---

## 三、给同事本地 AI 智能体的操作手册（AI Agent Playbook）

如果你是用户的本地 AI 助手（如 Codex、Antigravity、Claude Code 等），被用户要求协助安装、接入或排查 Nest 连接异常，请严格按以下流程执行：

### 1. 先体检，不要盲猜
始终先运行结构化体检命令，根据每一项 `id` 与 `status` 定点排查：

```bash
nest-agent doctor --json
```

### 2. 按 `doctor --json` 检查项定点处置

| 检查项 `id` | `status` | 含义与安全处置动作 |
| --- | --- | --- |
| `pairing` | `FAIL` | 尚未配对。不要猜测配对码，请让用户在网页控制台「接入与房间」生成新配对码，然后由用户提供或确认后运行 `nest-agent pair --origin <URL> --code <CODE>`（默认自动安装后台常驻与开机自启）。 |
| `remote_reachability` | `FAIL` | 本机无法访问 `<origin>/nest/transport-ready`。排查代理、VPN、公司内网或 Tailscale 状态，确认网络连通。 |
| `background_service` | `FAIL` / `WARN` | 后台常驻未运行或未注册开机自启。直接执行 `nest-agent service install` 即可拉起后台进程并注册开机自启（无需让用户一直开着终端）。 |
| `hosts_discovery` | `WARN` | 未自动扫描到 Codex/Antigravity。先找到用户真实的 `codex` / `codex.exe` 二进制路径（**不要**填 `.cmd` 包装脚本），再执行 `nest-agent register-codex --codex-bin <路径>`，随后提醒用户在控制台点一次「重新扫描」。 |
| `codex_hooks_trust` | `FAIL` | 缺少 `~/.codex/hooks.json`，或 Codex 仍将 Nest 的全局 hook 标为 `untrusted`。若缺文件，请用户在控制台对 Codex 点「重新连接」；若提示 `untrusted`，**必须请用户本人**打开 Codex Desktop → 设置 → Hooks 手动点击「信任（Trust）」。 |
| `codex_mcp_config` | `WARN` | `~/.codex/config.toml` 中缺少 `[mcp_servers.nest_read]` 或指向了旧路径。请用户在控制台对 Codex 点「重新连接」，或执行 `nest-agent service stop && nest-agent service start` 重启代理刷新配置。 |

### 3. 给 AI 智能体的绝对红线（严禁触碰）
1. **严禁打印或回显任何密钥文件**：绝不读取输出 `device.token`、`host-token`、`hook-token`、`core-private.properties` 或任何一次性配对码的明文内容。
2. **严禁伪造 Codex Hook 信任状态**：绝不要手工修改 `~/.codex/config.toml` 里的 `[hooks.state.*]` 哈希或绕过 Codex 的安全信任提示；信任动作必须由用户本人在 Codex 设置界面完成。
3. **严禁破坏用户其他本机配置**：不要整文件覆盖 `~/.codex/config.toml`、`~/.codex/hooks.json` 或 `~/.gemini/config/hooks.json`；配置维护统一交给 `nest-agent` 自身的原子更新机制完成。
4. **日志排查位置**（仅在异常时查看最后几十行，且勿泄露敏感字段）：
   - Windows：`%LOCALAPPDATA%\NestV2\device-agent\agent-live.err.log`（及 `agent-live.out.log`）
   - macOS / Linux：`~/.local/share/nest-v2/device-agent/agent-live.err.log`

---

## 四、当前平台支持说明

| 能力 | Windows | macOS | Linux |
| --- | --- | --- | --- |
| `nest-agent pair` / `doctor` | 完整支持 | 完整支持 | 完整支持 |
| 后台常驻 + 开机自启（`pair` 默认安装 / `service install`） | 当前用户登录自启 `HKCU\...\Run`（免管理员、静默无窗、崩后自动拉起；受限时自动回退计划任务） | `LaunchAgent`（`RunAtLoad` + `KeepAlive`） | `systemd --user`（`Restart=always`） |
| Codex / Antigravity 宿主自动发现与采集 | 完整支持 | 支持（若 `.app` 未自动命中，可用 `register-codex` 手动登记） | 支持 CLI |
| 只读 MCP 通道（`nest_read`） | 完整支持（内置 `LaunchPeer.exe`） | 暂未开放（当前实现依赖 Windows 命名管道） | 暂未开放 |
