import { existsSync, readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import { join, resolve } from "node:path";
import { discoverEnvironments } from "./discovery.js";
import { NEST_MANAGED_HOOK_TAG, probeCodexHooksTrust, } from "./runtime-manager.js";
import { getServiceStatus } from "./service.js";
function extractNestHookCommand(hooksFile) {
    const doc = readJsonSafe(hooksFile);
    if (!doc || typeof doc !== "object")
        return null;
    const hooksObj = doc.hooks;
    if (!hooksObj || typeof hooksObj !== "object" || Array.isArray(hooksObj))
        return null;
    for (const entries of Object.values(hooksObj)) {
        if (!Array.isArray(entries))
            continue;
        for (const entry of entries) {
            if (!entry || typeof entry !== "object")
                continue;
            const item = entry;
            if (item._nestTag === NEST_MANAGED_HOOK_TAG && typeof item.command === "string") {
                return item.command;
            }
            if (Array.isArray(item.hooks)) {
                for (const h of item.hooks) {
                    if (h &&
                        typeof h === "object" &&
                        h._nestTag === NEST_MANAGED_HOOK_TAG &&
                        typeof h.command === "string") {
                        return h.command;
                    }
                }
            }
        }
    }
    return null;
}
function readJsonSafe(filePath) {
    if (!existsSync(filePath))
        return null;
    try {
        return JSON.parse(readFileSync(filePath, "utf8"));
    }
    catch {
        return null;
    }
}
function loadSavedHosts(stateDir) {
    const hostsRoot = join(stateDir, "hosts");
    if (!existsSync(hostsRoot))
        return [];
    const results = [];
    for (const entry of readdirSync(hostsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory())
            continue;
        const dir = join(hostsRoot, entry.name);
        const runtime = readJsonSafe(join(dir, "host-runtime.json"));
        if (runtime)
            results.push({ dir, runtime });
    }
    return results;
}
function parseCodexNestReadBlock(configPath) {
    if (!existsSync(configPath))
        return { present: false, text: "" };
    const lines = readFileSync(configPath, "utf8").split(/\r?\n/);
    const block = [];
    let inside = false;
    for (const line of lines) {
        if (/^\s*\[mcp_servers\.nest_read(?:\.[^\]]+)?\]\s*(?:#.*)?$/.test(line)) {
            inside = true;
            block.push(line);
            continue;
        }
        if (inside && /^\s*\[+[^\]]+\]+\s*(?:#.*)?$/.test(line)) {
            break;
        }
        if (inside)
            block.push(line);
    }
    return { present: block.length > 0, text: block.join("\n") };
}
export async function runDoctor(options) {
    const stateDir = resolve(options.stateDir);
    const platform = options.platform ?? process.platform;
    const homeDir = options.homeDir ?? os.homedir();
    const env = options.env ?? process.env;
    const fetchImpl = options.fetchImpl ?? fetch;
    const serviceStatusImpl = options.serviceStatusImpl ?? getServiceStatus;
    const probeTrustImpl = options.probeTrustImpl ?? probeCodexHooksTrust;
    const checks = [];
    // 1. Pairing state (never read or output secret token content)
    const agentMeta = readJsonSafe(join(stateDir, "agent.json"));
    const deviceMeta = readJsonSafe(join(stateDir, "device.json"));
    const hasToken = existsSync(join(stateDir, "device.token"));
    const origin = typeof agentMeta?.origin === "string" && agentMeta.origin.trim() ? agentMeta.origin.trim() : null;
    if (origin && hasToken) {
        const displayName = agentMeta?.displayName ?? deviceMeta?.displayName ?? "本机";
        const deviceRef = agentMeta?.deviceRef ?? deviceMeta?.deviceRef ?? null;
        checks.push({
            id: "pairing",
            label: "设备配对状态",
            status: "OK",
            summary: `已配对到 ${origin}（世界：${agentMeta?.worldRef ?? "未知"}，设备：${displayName}）`,
            details: {
                origin,
                worldRef: agentMeta?.worldRef ?? null,
                deviceRef,
            },
        });
    }
    else {
        checks.push({
            id: "pairing",
            label: "设备配对状态",
            status: "FAIL",
            summary: "本机尚未完成配对（缺少 agent.json 或 device.token）",
            action: "请先在 Nest 网页控制台「接入与房间」生成配对码，然后执行：nest-agent pair --origin <Nest地址> --code <配对码> --install-service",
        });
    }
    // 2. Remote Core transport readiness
    if (origin) {
        try {
            const target = new URL("/nest/transport-ready", origin).toString();
            const resp = await fetchImpl(target, { method: "GET", signal: AbortSignal.timeout(8000) });
            if (resp.status === 204 || resp.ok) {
                checks.push({
                    id: "remote_reachability",
                    label: "远端 Nest 连通性",
                    status: "OK",
                    summary: `远端入口可达（${target} -> HTTP ${resp.status}）`,
                    details: { status: resp.status },
                });
            }
            else {
                checks.push({
                    id: "remote_reachability",
                    label: "远端 Nest 连通性",
                    status: "FAIL",
                    summary: `远端入口返回异常状态 HTTP ${resp.status}`,
                    action: "请确认 Nest 服务端正在运行，并检查公网/内网网关是否正常。",
                    details: { status: resp.status },
                });
            }
        }
        catch (err) {
            checks.push({
                id: "remote_reachability",
                label: "远端 Nest 连通性",
                status: "FAIL",
                summary: `无法连接远端 Nest：${err.message}`,
                action: "请检查网络、代理或 VPN/Tailscale 连接，确认能访问 Nest 控制台地址。",
            });
        }
    }
    else {
        checks.push({
            id: "remote_reachability",
            label: "远端 Nest 连通性",
            status: "SKIP",
            summary: "尚未配对，跳过远端连通性检查",
        });
    }
    // 3. Background daemon & autostart service
    const svc = serviceStatusImpl({ stateDir, platform, homeDir });
    if (svc.running && svc.installed) {
        checks.push({
            id: "background_service",
            label: "后台常驻与开机自启",
            status: "OK",
            summary: svc.detail,
            details: { installed: svc.installed, running: svc.running, pids: svc.pids },
        });
    }
    else if (svc.running && !svc.installed) {
        checks.push({
            id: "background_service",
            label: "后台常驻与开机自启",
            status: "WARN",
            summary: svc.detail,
            action: "建议执行 nest-agent service install 注册后台开机自启，避免关闭终端或重启电脑后掉线。",
            details: { installed: svc.installed, running: svc.running, pids: svc.pids },
        });
    }
    else {
        checks.push({
            id: "background_service",
            label: "后台常驻与开机自启",
            status: "FAIL",
            summary: svc.detail,
            action: "请执行 nest-agent service install（或 nest-agent service start）拉起后台常驻进程；否则 Codex/Antigravity 无法推送新消息。",
            details: { installed: svc.installed, running: svc.running, pids: svc.pids },
        });
    }
    // 4. Local host environments discovery & saved host runtimes
    const discovered = discoverEnvironments({ stateDir, platform, homeDir, env });
    const savedHosts = loadSavedHosts(stateDir);
    const envSummary = discovered.capabilities.environments.map((e) => ({
        platform: e.platform,
        environmentId: e.environmentId,
        displayName: e.displayName,
        status: e.status,
    }));
    const activeSaved = savedHosts.filter((h) => h.runtime.enabled && !h.runtime.revoked);
    if (discovered.capabilities.environments.length === 0 && activeSaved.length === 0) {
        checks.push({
            id: "hosts_discovery",
            label: "本机 AI 宿主探测",
            status: "WARN",
            summary: "未自动探测到 Codex 或 Antigravity 安装路径",
            action: "如已安装 Codex CLI/Desktop，可执行 nest-agent register-codex --codex-bin <完整路径> 手动登记。",
            details: { discovered: envSummary, configuredCount: activeSaved.length },
        });
    }
    else {
        const names = discovered.capabilities.environments.map((e) => `${e.platform}(${e.displayName})`).join("、") || "已登记宿主";
        const macMcpWarn = platform === "darwin";
        checks.push({
            id: "hosts_discovery",
            label: "本机 AI 宿主探测",
            status: macMcpWarn ? "WARN" : "OK",
            summary: macMcpWarn
                ? `探测到 ${names}，已启用 ${activeSaved.length} 个宿主配置（注：macOS 当前支持采集与常驻，但只读 MCP 通道 nest_read 目前仅支持 Windows）`
                : `探测到 ${names}，已启用 ${activeSaved.length} 个宿主配置`,
            details: { discovered: envSummary, configuredCount: activeSaved.length },
        });
    }
    // 5. Codex hooks trust & MCP config verification
    const codexSaved = activeSaved.find((h) => h.runtime.platform === "CODEX");
    const codexBinding = codexSaved?.runtime.environmentId
        ? discovered.localBindings.get(codexSaved.runtime.environmentId)
        : [...discovered.localBindings.values()].find((b) => b.platform === "CODEX");
    const codexHome = codexSaved?.runtime.canonicalHome ?? codexBinding?.canonicalHome ?? join(homeDir, ".codex");
    const hooksFile = join(codexHome, "hooks.json");
    const codexConfigFile = join(codexHome, "config.toml");
    if (codexSaved) {
        const hooksExist = existsSync(hooksFile);
        const hookCmd = (hooksExist ? extractNestHookCommand(hooksFile) : null) ??
            (platform === "win32" ? `& '${join(codexSaved.dir, "hook-client.cmd")}'` : undefined);
        const candidateExecutables = [
            ...(codexSaved.runtime.entrypoints ?? []),
            ...(codexBinding?.executables ?? []),
        ];
        const supportedExe = candidateExecutables.find((e) => e.supported && e.path && !/\.cmd$/i.test(e.path))?.path ??
            candidateExecutables.find((e) => e.path && !/\.cmd$/i.test(e.path))?.path;
        if (!hooksExist) {
            checks.push({
                id: "codex_hooks_trust",
                label: "Codex Hooks 注入与信任状态",
                status: "FAIL",
                summary: `缺少 ${hooksFile}`,
                action: "请在网页控制台「接入与房间」对 Codex 点一次「重新连接」。",
            });
        }
        else if (supportedExe && hookCmd) {
            let trust = { checked: false, total: 0, untrustedCount: 0, untrustedEvents: [] };
            try {
                trust = await probeTrustImpl({
                    executable: supportedExe,
                    codexHome,
                    hooksFile,
                    hookCommand: hookCmd,
                });
            }
            catch {
                // leave checked=false
            }
            if (!trust.checked) {
                checks.push({
                    id: "codex_hooks_trust",
                    label: "Codex Hooks 注入与信任状态",
                    status: "WARN",
                    summary: "已检测到 hooks.json，但未能通过 codex app-server 读取信任状态",
                    action: "请打开 Codex Desktop → 设置 → Hooks 确认 Nest 的 4 条全局 hook 均已处于 Trusted 状态。",
                });
            }
            else if (trust.untrustedCount > 0) {
                checks.push({
                    id: "codex_hooks_trust",
                    label: "Codex Hooks 注入与信任状态",
                    status: "FAIL",
                    summary: `Codex 仍有 ${trust.untrustedCount}/${trust.total} 条 Nest 全局 hook 未被信任（${trust.untrustedEvents.join(", ")}）`,
                    action: "请由本人在 Codex Desktop → 设置（Settings）→ Hooks 中，对来源为 ~/.codex/hooks.json 的 4 条 Nest hook 逐一点击「信任（Trust）」。注意：不要尝试手工伪造 config.toml 信任签名。",
                    details: { ...trust },
                });
            }
            else {
                checks.push({
                    id: "codex_hooks_trust",
                    label: "Codex Hooks 注入与信任状态",
                    status: "OK",
                    summary: `Codex 全部 ${trust.total} 条 Nest 全局 hook 均已受信任`,
                    details: { ...trust },
                });
            }
        }
        else {
            checks.push({
                id: "codex_hooks_trust",
                label: "Codex Hooks 注入与信任状态",
                status: "OK",
                summary: `已检测到 ${hooksFile}`,
            });
        }
        // Check [mcp_servers.nest_read] in config.toml
        const expectedMcpConfig = join(codexSaved.dir, "mcp-read-config.json");
        const mcpBlock = parseCodexNestReadBlock(codexConfigFile);
        const normalizedBlock = mcpBlock.text.replaceAll("\\\\", "\\").toLowerCase();
        const normalizedExpected = expectedMcpConfig.replaceAll("\\\\", "\\").toLowerCase();
        if (!mcpBlock.present) {
            checks.push({
                id: "codex_mcp_config",
                label: "Codex MCP 读通道配置",
                status: "WARN",
                summary: `${codexConfigFile} 中未找到 [mcp_servers.nest_read]`,
                action: "请在网页控制台「接入与房间」对 Codex 点一次「重新连接」以自动写入。",
            });
        }
        else if (!normalizedBlock.includes(normalizedExpected)) {
            checks.push({
                id: "codex_mcp_config",
                label: "Codex MCP 读通道配置",
                status: "WARN",
                summary: "[mcp_servers.nest_read] 指向的是旧路径，与当前宿主目录不一致",
                action: "请在网页控制台「接入与房间」对 Codex 点一次「重新连接」，或重启 nest-agent 自动刷新。",
            });
        }
        else {
            checks.push({
                id: "codex_mcp_config",
                label: "Codex MCP 读通道配置",
                status: "OK",
                summary: "[mcp_servers.nest_read] 已指向当前宿主配置",
            });
        }
    }
    else {
        checks.push({
            id: "codex_hooks_trust",
            label: "Codex Hooks 注入与信任状态",
            status: "SKIP",
            summary: "尚未在网页控制台连接 Codex，跳过 hooks 检查",
        });
    }
    const ok = checks.every((c) => c.status !== "FAIL");
    return {
        ok,
        platform,
        stateDir,
        checkedAt: new Date().toISOString(),
        checks,
    };
}
export function formatDoctorReport(report) {
    const lines = [
        `Nest 设备代理体检报告（${report.ok ? "正常" : "存在阻塞项"}）`,
        `平台: ${report.platform} | 状态目录: ${report.stateDir}`,
        "",
    ];
    for (const c of report.checks) {
        const tag = `[${c.status}]`.padEnd(6, " ");
        lines.push(`${tag} ${c.label}: ${c.summary}`);
        if (c.action) {
            lines.push(`       -> 建议: ${c.action}`);
        }
    }
    return lines.join("\n") + "\n";
}
//# sourceMappingURL=doctor.js.map