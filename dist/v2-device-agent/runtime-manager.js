import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadDaemonConfig, runDaemon } from "../v2-host-hook/daemon.js";
import { runAntigravity } from "../v2-antigravity/daemon.js";
import { loadMcpReadConfig } from "../v2-mcp-read/types.js";
export const NEST_MANAGED_HOOK_TAG = "nest-v2-managed-hook";
export const AG_MANAGED_HOOK_NAME = "nest-v2-native";
export class HookConfigError extends Error {
    code;
    constructor(code, message) {
        super(message);
        this.code = code;
        this.name = "HookConfigError";
    }
}
function sha256Hex(value) {
    return createHash("sha256").update(value, "utf8").digest("hex");
}
function isPlainObject(v) {
    return Boolean(v) && typeof v === "object" && !Array.isArray(v);
}
async function allocateFreeLoopbackPort() {
    return new Promise((yes, no) => {
        const s = createServer();
        s.once("error", no);
        s.listen(0, "127.0.0.1", () => {
            const addr = s.address();
            const port = addr && typeof addr !== "string" ? addr.port : 0;
            s.close((err) => (err ? no(err) : yes(port)));
        });
    });
}
/**
 * Starts a local loopback HTTP proxy that forwards requests to a remote HTTPS Core/gateway origin.
 * Allows runDaemon/runAntigravity to keep their strict http://127.0.0.1:<port>/ Core contract
 * seamlessly in cross-machine deployments without weakening local daemon origin validation.
 */
async function startLoopbackForwarder(remoteOrigin, fetchImpl) {
    const base = remoteOrigin.replace(/\/+$/, "");
    const server = createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", async () => {
            try {
                const body = Buffer.concat(chunks);
                const headers = {};
                if (typeof req.headers.authorization === "string") {
                    headers.authorization = req.headers.authorization;
                }
                if (typeof req.headers["content-type"] === "string") {
                    headers["content-type"] = req.headers["content-type"];
                }
                if (typeof req.headers.accept === "string") {
                    headers.accept = req.headers.accept;
                }
                const upstream = await fetchImpl(`${base}${req.url ?? "/"}`, {
                    method: req.method ?? "GET",
                    headers,
                    redirect: "error",
                    ...(body.length > 0 && req.method !== "GET" && req.method !== "HEAD"
                        ? { body: new Uint8Array(body) }
                        : {}),
                });
                const respBuf = Buffer.from(await upstream.arrayBuffer());
                const ct = upstream.headers.get("content-type");
                res.writeHead(upstream.status, {
                    ...(ct ? { "Content-Type": ct } : {}),
                    "Content-Length": String(respBuf.length),
                });
                res.end(respBuf);
            }
            catch {
                if (!res.headersSent)
                    res.writeHead(502, { "Content-Type": "application/json" });
                res.end(JSON.stringify({ code: "UPSTREAM_UNAVAILABLE" }));
            }
        });
    });
    await new Promise((yes, no) => {
        server.once("error", no);
        server.listen(0, "127.0.0.1", () => yes());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
        server.close();
        throw new Error("FORWARDER_BIND_FAILED");
    }
    return {
        localOrigin: `http://127.0.0.1:${addr.port}/`,
        close: async () => {
            server.closeAllConnections();
            await new Promise((r) => server.close(() => r()));
        },
    };
}
function ensureDistinctToken(tokenPath, avoidToken) {
    if (existsSync(tokenPath)) {
        const cur = readFileSync(tokenPath, "utf8").trim();
        if (/^[0-9a-f]{64}$/.test(cur) && cur !== avoidToken)
            return cur;
    }
    let fresh = randomBytes(32).toString("hex");
    while (fresh === avoidToken)
        fresh = randomBytes(32).toString("hex");
    writeFileSync(tokenPath, fresh + "\n", { mode: 0o600 });
    return fresh;
}
function writeFileAtomically(targetPath, content, mode = 0o600) {
    const dir = dirname(targetPath);
    mkdirSync(dir, { recursive: true });
    const tmpPath = join(dir, `.nest-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
        writeFileSync(tmpPath, content, { mode });
        renameSync(tmpPath, targetPath);
    }
    catch (err) {
        rmSync(tmpPath, { force: true });
        throw err;
    }
}
function isNestManagedHookItem(item) {
    if (!isPlainObject(item))
        return false;
    if (item._nestTag === NEST_MANAGED_HOOK_TAG)
        return true;
    if (Array.isArray(item.hooks)) {
        return (item.hooks.length > 0 &&
            item.hooks.every((h) => isPlainObject(h) && h._nestTag === NEST_MANAGED_HOOK_TAG));
    }
    return false;
}
/**
 * B1 + B2: Safely updates a host hooks.json file with:
 * - Strict parse validation (NEVER overwrites unparseable or malformed existing files; keeps original bytes intact)
 * - Preservation of all non-Nest hooks and top-level properties
 * - Backup to backupDir before mutation
 * - Temporary file write + JSON parse verification + atomic rename
 */
export function safeUpdateHooksFile(options) {
    const { hooksFile, backupFile, mode, command, events } = options;
    let originalBytes = null;
    let doc = {};
    if (existsSync(hooksFile)) {
        try {
            originalBytes = readFileSync(hooksFile);
        }
        catch {
            throw new HookConfigError("HOOK_CONFIG_WRITE_FAILED", `无法读取现有 Hook 配置文件，已保持原文件未修改。`);
        }
        try {
            const parsed = JSON.parse(originalBytes.toString("utf8"));
            if (!isPlainObject(parsed)) {
                throw new Error("NOT_OBJECT");
            }
            if (parsed.hooks !== undefined && !isPlainObject(parsed.hooks)) {
                throw new Error("HOOKS_NOT_OBJECT");
            }
            doc = { ...parsed };
        }
        catch {
            // B2: Never overwrite unparseable existing hooks.json!
            throw new HookConfigError("HOOK_CONFIG_UNPARSEABLE", "检测到已有 hooks.json 无法解析为有效 JSON 对象，为保护现有配置已停止覆盖，请修复后重试。");
        }
    }
    else if (mode === "remove") {
        return { changed: false, backupCreated: false };
    }
    const hooksObj = isPlainObject(doc.hooks)
        ? { ...doc.hooks }
        : {};
    // Clean up any legacy flat Nest entries across both current and historical event sets
    const allEventNames = new Set([
        ...events.map((e) => e.eventName),
        ...Object.keys(hooksObj),
    ]);
    for (const eventName of allEventNames) {
        const existingList = hooksObj[eventName];
        if (!Array.isArray(existingList))
            continue;
        const filtered = existingList.filter((item) => !isNestManagedHookItem(item));
        if (filtered.length !== existingList.length) {
            if (filtered.length > 0)
                hooksObj[eventName] = filtered;
            else
                delete hooksObj[eventName];
        }
    }
    if (mode === "install") {
        for (const spec of events) {
            const existingList = Array.isArray(hooksObj[spec.eventName])
                ? [...hooksObj[spec.eventName]]
                : [];
            const definition = {
                type: "command",
                command,
                timeout: spec.timeoutSec,
                ...(spec.additionalContextLimit !== undefined
                    ? { additionalContextLimit: spec.additionalContextLimit }
                    : {}),
            };
            const entry = {
                _nestTag: NEST_MANAGED_HOOK_TAG,
                ...(spec.matcher ? { matcher: spec.matcher } : {}),
                hooks: [definition],
            };
            existingList.push(entry);
            hooksObj[spec.eventName] = existingList;
        }
    }
    doc.hooks = hooksObj;
    const serialized = JSON.stringify(doc, null, 2) + "\n";
    // Verify serialized payload parses cleanly before touching disk
    const verifiedParsed = JSON.parse(serialized);
    if (!isPlainObject(verifiedParsed) || !isPlainObject(verifiedParsed.hooks)) {
        throw new HookConfigError("HOOK_CONFIG_WRITE_FAILED", "生成的 Hook 配置校验未通过。");
    }
    let backupCreated = false;
    if (originalBytes !== null && backupFile) {
        try {
            mkdirSync(dirname(backupFile), { recursive: true });
            writeFileSync(backupFile, originalBytes, { mode: 0o600 });
            backupCreated = true;
        }
        catch {
            throw new HookConfigError("HOOK_CONFIG_WRITE_FAILED", "无法保存原有 hooks.json 备份，已中止修改以保护现有文件。");
        }
    }
    const targetDir = dirname(hooksFile);
    let tmpPath = "";
    try {
        mkdirSync(targetDir, { recursive: true });
        tmpPath = join(targetDir, `.hooks.json.nest-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
        writeFileSync(tmpPath, serialized, { mode: 0o600 });
        // Read back temporary file and verify JSON integrity before atomic rename
        const roundTrip = JSON.parse(readFileSync(tmpPath, "utf8"));
        if (!isPlainObject(roundTrip) || !isPlainObject(roundTrip.hooks)) {
            throw new Error("TMP_VERIFY_FAILED");
        }
        renameSync(tmpPath, hooksFile);
        return { changed: true, backupCreated };
    }
    catch {
        if (tmpPath)
            rmSync(tmpPath, { force: true });
        throw new HookConfigError("HOOK_CONFIG_WRITE_FAILED", "写入 hooks.json 失败（路径可能为只读或权限不足），原文件保持不变。");
    }
}
/**
 * Safely updates only the `[mcp_servers.nest_read]` section in `~/.codex/config.toml`
 * while preserving all other TOML tables, comments, and user MCP servers verbatim.
 */
export function safeUpdateCodexMcpConfig(options) {
    const { configFile, backupFile, mode, nodePath, cliScript, mcpConfigFile } = options;
    const existed = existsSync(configFile);
    if (!existed && mode === "remove") {
        return { changed: false, backupCreated: false };
    }
    const originalText = existed ? readFileSync(configFile, "utf8") : "";
    const eol = originalText.includes("\r\n") ? "\r\n" : "\n";
    const lines = originalText.length > 0 ? originalText.split(/\r?\n/) : [];
    const isTargetHeader = (line) => /^\s*\[mcp_servers\.nest_read(?:\.[^\]]+)?\]\s*(?:#.*)?$/.test(line);
    const isAnySectionHeader = (line) => /^\s*\[+[^\]]+\]+\s*(?:#.*)?$/.test(line);
    const kept = [];
    let skipping = false;
    let removedAny = false;
    for (const line of lines) {
        if (isTargetHeader(line)) {
            skipping = true;
            removedAny = true;
            continue;
        }
        if (skipping && isAnySectionHeader(line)) {
            skipping = false;
        }
        if (!skipping) {
            kept.push(line);
        }
    }
    while (kept.length > 0 && kept[kept.length - 1].trim() === "") {
        kept.pop();
    }
    let nextText;
    if (mode === "install") {
        const block = [
            "[mcp_servers.nest_read]",
            `command = ${JSON.stringify(nodePath)}`,
            `args = [${JSON.stringify(cliScript)}, ${JSON.stringify(mcpConfigFile)}]`,
            "enabled = true",
            "required = false",
        ];
        const outLines = kept.length > 0 ? [...kept, "", ...block] : block;
        nextText = outLines.join(eol) + eol;
    }
    else {
        if (!removedAny)
            return { changed: false, backupCreated: false };
        nextText = kept.length > 0 ? kept.join(eol) + eol : "";
    }
    if (existed && nextText === originalText) {
        return { changed: false, backupCreated: false };
    }
    let backupCreated = false;
    if (existed && backupFile) {
        mkdirSync(dirname(backupFile), { recursive: true });
        writeFileSync(backupFile, originalText, { mode: 0o600 });
        backupCreated = true;
    }
    const targetDir = dirname(configFile);
    mkdirSync(targetDir, { recursive: true });
    const tmpPath = join(targetDir, `.config.toml.nest-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
    try {
        writeFileSync(tmpPath, nextText, { mode: 0o600 });
        renameSync(tmpPath, configFile);
        return { changed: true, backupCreated };
    }
    catch (err) {
        rmSync(tmpPath, { force: true });
        throw err;
    }
}
function normalizePathForCompare(p) {
    const resolved = resolve(p);
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}
/**
 * Queries Codex's own `app-server` (`hooks/list`) to detect whether newly installed Nest hooks
 * are currently marked `untrusted` by Codex (which silently skips execution until the user trusts them).
 */
export async function probeCodexHooksTrust(options) {
    const { executable, codexHome, hooksFile, hookCommand, timeoutMs = 8000 } = options;
    const targetSource = normalizePathForCompare(hooksFile);
    return new Promise((resolvePromise) => {
        let settled = false;
        let buf = "";
        let listSent = false;
        const finish = (res, child) => {
            if (settled)
                return;
            settled = true;
            clearTimeout(timer);
            if (child && !child.killed) {
                try {
                    child.kill();
                }
                catch {
                    // ignore
                }
            }
            resolvePromise(res);
        };
        let child;
        try {
            child = spawn(executable, ["app-server", "--listen", "stdio://"], {
                stdio: ["pipe", "pipe", "ignore"],
                windowsHide: true,
                env: { ...process.env, CODEX_HOME: codexHome },
            });
        }
        catch {
            resolvePromise({ checked: false, total: 0, untrustedCount: 0, untrustedEvents: [] });
            return;
        }
        const timer = setTimeout(() => finish({ checked: false, total: 0, untrustedCount: 0, untrustedEvents: [] }, child), timeoutMs);
        child.once("error", () => finish({ checked: false, total: 0, untrustedCount: 0, untrustedEvents: [] }, child));
        child.once("exit", () => finish({ checked: false, total: 0, untrustedCount: 0, untrustedEvents: [] }, child));
        child.stdout?.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            let nl;
            while ((nl = buf.indexOf("\n")) !== -1) {
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (!line)
                    continue;
                let msg;
                try {
                    msg = JSON.parse(line);
                }
                catch {
                    continue;
                }
                if (msg.id === 1 && !listSent) {
                    listSent = true;
                    try {
                        child.stdin?.write(JSON.stringify({
                            jsonrpc: "2.0",
                            id: 2,
                            method: "hooks/list",
                            params: { cwds: [] },
                        }) + "\n");
                    }
                    catch {
                        finish({ checked: false, total: 0, untrustedCount: 0, untrustedEvents: [] }, child);
                    }
                    continue;
                }
                if (msg.id === 2) {
                    if (msg.error || !isPlainObject(msg.result) || !Array.isArray(msg.result.data)) {
                        finish({ checked: false, total: 0, untrustedCount: 0, untrustedEvents: [] }, child);
                        return;
                    }
                    const matched = [];
                    for (const group of msg.result.data) {
                        if (!isPlainObject(group) || !Array.isArray(group.hooks))
                            continue;
                        for (const h of group.hooks) {
                            if (!isPlainObject(h))
                                continue;
                            const src = typeof h.sourcePath === "string" ? normalizePathForCompare(h.sourcePath) : "";
                            const cmd = typeof h.command === "string" ? h.command : "";
                            if (src === targetSource && cmd === hookCommand) {
                                matched.push({
                                    eventName: typeof h.eventName === "string" ? h.eventName : "unknown",
                                    trustStatus: typeof h.trustStatus === "string" ? h.trustStatus : "unknown",
                                });
                            }
                        }
                    }
                    const untrusted = matched.filter((h) => h.trustStatus === "untrusted");
                    finish({
                        checked: true,
                        total: matched.length,
                        untrustedCount: untrusted.length,
                        untrustedEvents: untrusted.map((h) => h.eventName),
                    }, child);
                    return;
                }
            }
        });
        try {
            child.stdin?.write(JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "initialize",
                params: { clientInfo: { name: "nest-device-agent-probe", version: "0.2.2" } },
            }) + "\n");
        }
        catch {
            finish({ checked: false, total: 0, untrustedCount: 0, untrustedEvents: [] }, child);
        }
    });
}
const CODEX_HOOK_EVENTS = [
    { eventName: "UserPromptSubmit", timeoutSec: 46, additionalContextLimit: 0 },
    { eventName: "SessionStart", matcher: "compact", timeoutSec: 46, additionalContextLimit: 0 },
    { eventName: "PreModelRequest", timeoutSec: 46, additionalContextLimit: 0 },
    { eventName: "PostModelRequest", timeoutSec: 46, additionalContextLimit: 0 },
];
const ANTIGRAVITY_HOOK_EVENTS = [
    { eventName: "SessionStart", timeoutSec: 95 },
    { eventName: "PreInvocation", timeoutSec: 95 },
    { eventName: "PostInvocation", timeoutSec: 95 },
    { eventName: "Stop", timeoutSec: 95 },
];
/**
 * Antigravity 2.x reads global lifecycle hooks from ~/.gemini/config/hooks.json
 * (sibling `config/` next to ~/.gemini/antigravity), using named top-level hook entries
 * with FLAT handler arrays for SessionStart/PreInvocation/PostInvocation/Stop,
 * executed via `cmd /c` on Windows and `sh -c` on Unix.
 */
export function resolveAntigravityGlobalHooksFile(canonicalHome) {
    return join(dirname(canonicalHome), "config", "hooks.json");
}
export function safeUpdateAntigravityHooksFile(options) {
    const { hooksFile, backupFile, mode, command, events } = options;
    const hookName = options.hookName ?? AG_MANAGED_HOOK_NAME;
    let originalBytes = null;
    let doc = {};
    if (existsSync(hooksFile)) {
        try {
            originalBytes = readFileSync(hooksFile);
        }
        catch {
            throw new HookConfigError("HOOK_CONFIG_WRITE_FAILED", "无法读取现有 Antigravity hooks.json，已保持原文件未修改。");
        }
        try {
            const parsed = JSON.parse(originalBytes.toString("utf8"));
            if (!isPlainObject(parsed)) {
                throw new Error("NOT_OBJECT");
            }
            doc = { ...parsed };
        }
        catch {
            throw new HookConfigError("HOOK_CONFIG_UNPARSEABLE", "检测到已有 Antigravity hooks.json 无法解析为有效 JSON 对象，为保护现有配置已停止覆盖，请修复后重试。");
        }
    }
    else if (mode === "remove") {
        return { changed: false, backupCreated: false };
    }
    if (mode === "remove") {
        if (!(hookName in doc))
            return { changed: false, backupCreated: false };
        delete doc[hookName];
    }
    else {
        const entry = {};
        for (const spec of events) {
            entry[spec.eventName] = [
                {
                    type: "command",
                    command,
                    timeout: spec.timeoutSec,
                },
            ];
        }
        doc[hookName] = entry;
    }
    const serialized = JSON.stringify(doc, null, 2) + "\n";
    const verifiedParsed = JSON.parse(serialized);
    if (!isPlainObject(verifiedParsed)) {
        throw new HookConfigError("HOOK_CONFIG_WRITE_FAILED", "生成的 Antigravity Hook 配置校验未通过。");
    }
    let backupCreated = false;
    if (originalBytes !== null && backupFile) {
        try {
            mkdirSync(dirname(backupFile), { recursive: true });
            writeFileSync(backupFile, originalBytes, { mode: 0o600 });
            backupCreated = true;
        }
        catch {
            throw new HookConfigError("HOOK_CONFIG_WRITE_FAILED", "无法保存原有 Antigravity hooks.json 备份，已中止修改以保护现有文件。");
        }
    }
    const targetDir = dirname(hooksFile);
    let tmpPath = "";
    try {
        mkdirSync(targetDir, { recursive: true });
        tmpPath = join(targetDir, `.hooks.json.nest-tmp-${process.pid}-${randomBytes(6).toString("hex")}`);
        writeFileSync(tmpPath, serialized, { mode: 0o600 });
        const roundTrip = JSON.parse(readFileSync(tmpPath, "utf8"));
        if (!isPlainObject(roundTrip)) {
            throw new Error("TMP_VERIFY_FAILED");
        }
        renameSync(tmpPath, hooksFile);
        return { changed: true, backupCreated };
    }
    catch {
        if (tmpPath)
            rmSync(tmpPath, { force: true });
        throw new HookConfigError("HOOK_CONFIG_WRITE_FAILED", "写入 Antigravity hooks.json 失败（路径可能为只读或权限不足），原文件保持不变。");
    }
}
function buildCodexHookCommand(hostDir, hookClientFile) {
    const cliScript = resolve(dirname(fileURLToPath(import.meta.url)), "..", "v2-host-hook", "cli.js");
    if (process.platform === "win32") {
        const wrapperFile = join(hostDir, "hook-client.cmd");
        if ([wrapperFile, process.execPath, cliScript].some((p) => /[\r\n%!]/.test(p)) ||
            wrapperFile.includes("'")) {
            throw new HookConfigError("HOOK_WRAPPER_PATH_UNSAFE", "本机路径包含不安全字符，无法生成 Windows Hook 启动器。");
        }
        // Matches v2-host-hook/templates.ts:51-73 protocol for Windows PowerShell command hooks
        const wrapperContent = `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${cliScript}" hook --config "%~dp0hook-client.json"\r\n`;
        return {
            command: `& '${wrapperFile}'`,
            wrapperFile,
            wrapperContent,
        };
    }
    return {
        command: `"${process.execPath}" "${cliScript}" hook --config "${hookClientFile}"`,
    };
}
function buildAntigravityHookCommand(hostDir, agSettingsFile) {
    const cliScript = resolve(dirname(fileURLToPath(import.meta.url)), "..", "v2-antigravity", "cli.js");
    if (process.platform === "win32") {
        const wrapperFile = join(hostDir, "ag-hook-client.cmd");
        if ([wrapperFile, process.execPath, cliScript].some((p) => /[\r\n%!"]/.test(p))) {
            throw new HookConfigError("HOOK_WRAPPER_PATH_UNSAFE", "本机路径包含不安全字符，无法生成 Antigravity Windows Hook 启动器。");
        }
        const wrapperContent = `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${cliScript}" hook "%~dp0ag-settings.json"\r\n`;
        // Antigravity runs Windows hooks via `cmd /c`, NOT PowerShell.
        // A quoted forward-slash path `"C:/.../ag-hook-client.cmd"` executes cleanly under `cmd /c`.
        const cmdSafePath = wrapperFile.replace(/\\/g, "/");
        return {
            command: `"${cmdSafePath}"`,
            wrapperFile,
            wrapperContent,
        };
    }
    return {
        command: `"${process.execPath}" "${cliScript}" hook "${agSettingsFile}"`,
    };
}
function snapshotFiles(paths) {
    const snap = new Map();
    for (const p of paths) {
        snap.set(p, existsSync(p) ? readFileSync(p) : null);
    }
    return snap;
}
function restoreFiles(snap) {
    for (const [p, bytes] of snap.entries()) {
        if (bytes === null) {
            rmSync(p, { force: true });
        }
        else {
            mkdirSync(dirname(p), { recursive: true });
            writeFileSync(p, bytes, { mode: 0o600 });
        }
    }
}
/**
 * Real production supervisor that bridges DeviceAgent commands to live Codex (runDaemon)
 * and Antigravity (runAntigravity) runtime processes, protocol-compliant hook registration,
 * MCP launch bridges, atomic config updates, and zero-downtime blue/green rollback.
 */
export class HostRuntimeManager {
    #handles = new Map();
    #opts;
    constructor(options) {
        this.#opts = options;
    }
    isRunning(key) {
        return this.#handles.has(key);
    }
    runningKeys() {
        return [...this.#handles.keys()];
    }
    getListenOrigin(key) {
        return this.#handles.get(key)?.listenOrigin ?? null;
    }
    async reloadHost(input) {
        const key = input.command.environmentId || input.command.hostId || input.hostDir;
        const oldHandle = this.#handles.get(key);
        const runtimeRoot = join(input.hostDir, "runtime");
        const backupsDir = join(input.hostDir, "backups");
        mkdirSync(runtimeRoot, { recursive: true });
        mkdirSync(input.checkpointDir, { recursive: true });
        const localBinding = input.command.environmentId
            ? input.discovery.localBindings.get(input.command.environmentId)
            : undefined;
        if (!localBinding || !localBinding.canonicalHome) {
            throw new Error("HOST_BINDING_MISSING");
        }
        const hostToken = readFileSync(input.tokenFile, "utf8").trim();
        const hookTokenFile = join(input.hostDir, "hook-token");
        const hookTokenValue = ensureDistinctToken(hookTokenFile, hostToken);
        const originUrl = new URL(input.origin);
        let localCoreOrigin = originUrl.protocol === "http:" && originUrl.hostname === "127.0.0.1"
            ? `${originUrl.origin}/`
            : "";
        let forwarder = null;
        if (!localCoreOrigin) {
            forwarder = await startLoopbackForwarder(input.origin, this.#opts.fetchImpl ?? fetch);
            localCoreOrigin = forwarder.localOrigin;
        }
        // B3: Allocate a fresh loopback port while keeping oldHandle alive until new runtime + auth + hooks succeed!
        const listenPort = await allocateFreeLoopbackPort();
        const listenOrigin = `http://127.0.0.1:${listenPort}/`;
        let newClose = null;
        let managedSnapshot = null;
        const stagingFiles = [];
        try {
            if (input.command.platform === "CODEX") {
                // Prefer verified + supported native binaries (never pick an unverified npm codex.cmd shim over codex.exe!)
                const verifiedCandidates = localBinding.executables.filter((e) => e.path && e.sha256);
                const primaryExec = verifiedCandidates.find((e) => e.supported && e.version && !/\.cmd$/i.test(e.path)) ??
                    verifiedCandidates.find((e) => e.supported && e.version) ??
                    verifiedCandidates.find((e) => e.version && !/\.cmd$/i.test(e.path)) ??
                    verifiedCandidates.find((e) => !/\.cmd$/i.test(e.path)) ??
                    verifiedCandidates[0];
                if (!primaryExec || !primaryExec.sha256) {
                    throw new Error("CODEX_EXECUTABLE_UNVERIFIED");
                }
                const daemonConfigFile = join(input.hostDir, "daemon-config.json");
                const daemonStagingFile = join(input.hostDir, `daemon-config.staging-${process.pid}.json`);
                const hookClientFile = join(input.hostDir, "hook-client.json");
                const hookWrapperFile = join(input.hostDir, "hook-client.cmd");
                const mcpReadConfigFile = join(input.hostDir, "mcp-read-config.json");
                stagingFiles.push(daemonStagingFile);
                managedSnapshot = snapshotFiles([
                    daemonConfigFile,
                    hookClientFile,
                    hookWrapperFile,
                    mcpReadConfigFile,
                ]);
                const codexVersion = primaryExec.version || "0.179.0";
                const mcpReadConfig = {
                    enabled: true,
                    worldRef: input.worldRef,
                    hostPlatform: "CODEX",
                    expectedHostAppVersion: codexVersion,
                    expectedClientInfo: { name: "codex-mcp-client", version: codexVersion },
                    expectedLaunchProofSha256: sha256Hex(hookTokenValue),
                    hostBridge: {
                        origin: listenOrigin,
                        tokenFile: hookTokenFile,
                        path: "/internal/v2/hook/room-state",
                        timeoutMs: 2000,
                    },
                    core: {
                        origin: localCoreOrigin,
                        tokenFile: input.tokenFile,
                        timeoutMs: 5000,
                    },
                    requestBudgetMs: 5000,
                    tools: ["search_memory", "read_memory", "read_evidence"],
                };
                const mcpReadJson = JSON.stringify(mcpReadConfig, null, 2) + "\n";
                const rawDaemonConfig = {
                    enabled: true,
                    remoteRecovery: true,
                    retryModelReceipts: true,
                    emissions: { enabled: true },
                    listenOrigin,
                    hookTokenFile,
                    rooms: [],
                    hookTimeoutMs: 60000,
                    exitReserveMs: 500,
                    modelObservationMs: 120000,
                    core: {
                        origin: localCoreOrigin,
                        tokenFile: input.tokenFile,
                        timeoutMs: 30000,
                    },
                    history: {
                        executable: primaryExec.path,
                        executableSha256: primaryExec.sha256,
                        sqliteHome: localBinding.canonicalHome,
                        runtimeParent: runtimeRoot,
                        requestTimeoutMs: 10000,
                    },
                    roomDiscovery: {
                        worldRef: input.worldRef,
                        checkpointDirectory: input.checkpointDir,
                        intervalMs: 10000,
                        ioTimeoutMs: 30000,
                        resolveTimeoutMs: 5000,
                    },
                    ...(primaryExec.version ? { hostAppVersion: primaryExec.version } : {}),
                    mcpLaunch: {
                        config: mcpReadConfigFile,
                        worldRef: input.worldRef,
                    },
                };
                const daemonJson = JSON.stringify(rawDaemonConfig, null, 2) + "\n";
                writeFileSync(daemonStagingFile, daemonJson, { mode: 0o600 });
                const daemonConfig = loadDaemonConfig(daemonStagingFile);
                const daemon = await runDaemon(daemonConfig, this.#opts.injectedCodexRpc ? this.#opts.injectedCodexRpc() : undefined);
                newClose = async () => {
                    await daemon.close().catch(() => { });
                    await forwarder?.close().catch(() => { });
                };
                // B3: Run Core auth verification BEFORE mutating live hook-client.json / hooks.json or closing oldHandle!
                if (input.verifyBeforeCommit) {
                    await input.verifyBeforeCommit();
                }
                // B1: Write protocol-compliant hook-client.json (with enabled: true + bridgeOrigin!) and MCP config
                writeFileAtomically(mcpReadConfigFile, mcpReadJson, 0o600);
                loadMcpReadConfig(mcpReadConfigFile);
                writeFileAtomically(daemonConfigFile, daemonJson, 0o600);
                rmSync(daemonStagingFile, { force: true });
                const hookClientJson = JSON.stringify({
                    enabled: true,
                    bridgeOrigin: listenOrigin,
                    listenOrigin,
                    hookTokenFile,
                    hookTimeoutMs: 60000,
                }, null, 2) + "\n";
                writeFileAtomically(hookClientFile, hookClientJson, 0o600);
                const hookCmd = buildCodexHookCommand(input.hostDir, hookClientFile);
                if (hookCmd.wrapperFile && hookCmd.wrapperContent) {
                    writeFileAtomically(hookCmd.wrapperFile, hookCmd.wrapperContent, 0o600);
                }
                let hookInstalled = false;
                let hookTrustWarning;
                if (this.#opts.writeCodexHooks !== false) {
                    // B2: Do NOT swallow hook config errors! Unparseable or read-only hooks.json must fail cleanly
                    // while preserving original bytes and keeping oldHandle running.
                    const codexHooksFile = join(localBinding.canonicalHome, "hooks.json");
                    safeUpdateHooksFile({
                        hooksFile: codexHooksFile,
                        backupFile: join(backupsDir, "codex-hooks.json.bak"),
                        mode: "install",
                        command: hookCmd.command,
                        events: CODEX_HOOK_EVENTS,
                    });
                    hookInstalled = true;
                    // Keep Codex's [mcp_servers.nest_read] pointing at the current adapter & config file
                    try {
                        const mcpCliScript = resolve(dirname(fileURLToPath(import.meta.url)), "..", "v2-mcp-read", "cli.js");
                        safeUpdateCodexMcpConfig({
                            configFile: join(localBinding.canonicalHome, "config.toml"),
                            backupFile: join(backupsDir, "codex-config.toml.bak"),
                            mode: "install",
                            nodePath: process.execPath,
                            cliScript: mcpCliScript,
                            mcpConfigFile: mcpReadConfigFile,
                        });
                    }
                    catch {
                        // Non-fatal: hooks & daemon still operate even if config.toml is read-only
                    }
                    // Inspect Codex hook trust status so untrusted hooks are surfaced clearly instead of showing green CONNECTED
                    const trustChecker = this.#opts.checkCodexHooksTrust ?? probeCodexHooksTrust;
                    const trust = await trustChecker({
                        executable: primaryExec.path,
                        codexHome: localBinding.canonicalHome,
                        hooksFile: codexHooksFile,
                        hookCommand: hookCmd.command,
                    }).catch(() => ({
                        checked: false,
                        total: 0,
                        untrustedCount: 0,
                        untrustedEvents: [],
                    }));
                    if (trust.checked && trust.untrustedCount > 0) {
                        hookTrustWarning = `已写入 Codex 钩子，但 Codex 尚未信任（${trust.untrustedCount} 条未信任）。请在 Codex 设置中批准信任 Nest 钩子后点击「重新连接」确认。`;
                    }
                }
                else if (this.#opts.checkCodexHooksTrust) {
                    const trust = await this.#opts
                        .checkCodexHooksTrust({
                        executable: primaryExec.path,
                        codexHome: localBinding.canonicalHome,
                        hooksFile: join(localBinding.canonicalHome, "hooks.json"),
                        hookCommand: hookCmd.command,
                    })
                        .catch(() => ({
                        checked: false,
                        total: 0,
                        untrustedCount: 0,
                        untrustedEvents: [],
                    }));
                    if (trust.checked && trust.untrustedCount > 0) {
                        hookTrustWarning = `已写入 Codex 钩子，但 Codex 尚未信任（${trust.untrustedCount} 条未信任）。请在 Codex 设置中批准信任 Nest 钩子后点击「重新连接」确认。`;
                    }
                }
                const handle = {
                    key,
                    platform: "CODEX",
                    hostDir: input.hostDir,
                    listenOrigin,
                    hookClientFile,
                    close: newClose,
                };
                this.#handles.set(key, handle);
                newClose = null;
                // Now that new daemon + auth + hooks are live, gracefully close previous instance.
                if (oldHandle) {
                    await oldHandle.close().catch(() => { });
                }
                return { listenOrigin, daemonConfigFile, hookInstalled, hookTrustWarning };
            }
            if (input.command.platform === "ANTIGRAVITY") {
                const brainDir = join(localBinding.canonicalHome, "brain");
                const discoveryDir = join(localBinding.canonicalHome, "daemon");
                mkdirSync(brainDir, { recursive: true });
                mkdirSync(discoveryDir, { recursive: true });
                const agSettingsFile = join(input.hostDir, "ag-settings.json");
                const agWrapperFile = join(input.hostDir, "ag-hook-client.cmd");
                const agMcpReadConfigFile = join(input.hostDir, "ag-mcp-read-config.json");
                managedSnapshot = snapshotFiles([agSettingsFile, agWrapperFile, agMcpReadConfigFile]);
                const primaryInstall = localBinding.executables.find((e) => e.path)?.path;
                const agMcpConfig = {
                    enabled: true,
                    worldRef: input.worldRef,
                    hostPlatform: "ANTIGRAVITY",
                    expectedHostAppVersion: "2.43.1",
                    expectedClientInfo: { name: "antigravity-client", version: "2.43.1" },
                    expectedLaunchProofSha256: sha256Hex(hookTokenValue),
                    hostBridge: {
                        origin: listenOrigin,
                        tokenFile: hookTokenFile,
                        path: "/internal/v2/antigravity/room-state",
                        timeoutMs: 2000,
                    },
                    core: {
                        origin: localCoreOrigin,
                        tokenFile: input.tokenFile,
                        timeoutMs: 5000,
                    },
                    requestBudgetMs: 5000,
                    tools: ["search_memory", "read_memory", "read_evidence"],
                };
                const agMcpJson = JSON.stringify(agMcpConfig, null, 2) + "\n";
                const agSettings = {
                    port: listenPort,
                    bridgeTokenFile: hookTokenFile,
                    coreOrigin: localCoreOrigin,
                    hostTokenFile: input.tokenFile,
                    stateDirectory: runtimeRoot,
                    brainDirectory: brainDir,
                    discoveryDirectory: discoveryDir,
                    worldRef: input.worldRef,
                    ...(primaryInstall
                        ? { mcpLaunch: { installation: primaryInstall, config: agMcpReadConfigFile } }
                        : {}),
                };
                // B1: Pass isolatedLaunch (mcpLaunch) into runAntigravity when installation directory is present
                const agRuntime = await runAntigravity(agSettings, agSettings.mcpLaunch);
                newClose = async () => {
                    await agRuntime.close().catch(() => { });
                    await forwarder?.close().catch(() => { });
                };
                if (input.verifyBeforeCommit) {
                    await input.verifyBeforeCommit();
                }
                writeFileAtomically(agMcpReadConfigFile, agMcpJson, 0o600);
                loadMcpReadConfig(agMcpReadConfigFile);
                writeFileAtomically(agSettingsFile, JSON.stringify(agSettings, null, 2) + "\n", 0o600);
                const agHookCmd = buildAntigravityHookCommand(input.hostDir, agSettingsFile);
                if (agHookCmd.wrapperFile && agHookCmd.wrapperContent) {
                    writeFileAtomically(agHookCmd.wrapperFile, agHookCmd.wrapperContent, 0o600);
                }
                let hookInstalled = false;
                if (this.#opts.writeAntigravityHooks !== false) {
                    const agHooksFile = resolveAntigravityGlobalHooksFile(localBinding.canonicalHome);
                    safeUpdateAntigravityHooksFile({
                        hooksFile: agHooksFile,
                        backupFile: join(backupsDir, "ag-hooks.json.bak"),
                        mode: "install",
                        command: agHookCmd.command,
                        events: ANTIGRAVITY_HOOK_EVENTS,
                    });
                    hookInstalled = true;
                }
                const handle = {
                    key,
                    platform: "ANTIGRAVITY",
                    hostDir: input.hostDir,
                    listenOrigin,
                    hookClientFile: agSettingsFile,
                    close: newClose,
                };
                this.#handles.set(key, handle);
                newClose = null;
                if (oldHandle) {
                    await oldHandle.close().catch(() => { });
                }
                return { listenOrigin, daemonConfigFile: agSettingsFile, hookInstalled };
            }
            throw new Error("UNSUPPORTED_HOST_PLATFORM");
        }
        catch (err) {
            for (const f of stagingFiles)
                rmSync(f, { force: true });
            if (newClose) {
                await newClose().catch(() => { });
            }
            else {
                await forwarder?.close().catch(() => { });
            }
            if (managedSnapshot) {
                restoreFiles(managedSnapshot);
            }
            throw err;
        }
    }
    async pauseHost(input) {
        const key = input.environmentId || input.hostId || input.hostDir;
        const handle = this.#handles.get(key);
        if (handle) {
            this.#handles.delete(key);
            await handle.close();
        }
    }
    async revokeHost(input) {
        const key = input.environmentId || input.hostId || input.hostDir;
        const handle = this.#handles.get(key);
        if (handle) {
            this.#handles.delete(key);
            await handle.close();
        }
        const cfgFile = join(input.hostDir, "host-runtime.json");
        if (existsSync(cfgFile)) {
            try {
                const cfg = JSON.parse(readFileSync(cfgFile, "utf8"));
                if (cfg.platform === "CODEX" && cfg.canonicalHome && this.#opts.writeCodexHooks !== false) {
                    try {
                        safeUpdateHooksFile({
                            hooksFile: join(cfg.canonicalHome, "hooks.json"),
                            mode: "remove",
                            command: "",
                            events: CODEX_HOOK_EVENTS,
                        });
                    }
                    catch {
                        // Never corrupt an unparseable or read-only hooks.json during revoke cleanup
                    }
                    try {
                        safeUpdateCodexMcpConfig({
                            configFile: join(cfg.canonicalHome, "config.toml"),
                            mode: "remove",
                            nodePath: "",
                            cliScript: "",
                            mcpConfigFile: "",
                        });
                    }
                    catch {
                        // Never corrupt config.toml during revoke cleanup
                    }
                }
                if (cfg.platform === "ANTIGRAVITY" &&
                    cfg.canonicalHome &&
                    this.#opts.writeAntigravityHooks !== false) {
                    try {
                        safeUpdateAntigravityHooksFile({
                            hooksFile: resolveAntigravityGlobalHooksFile(cfg.canonicalHome),
                            mode: "remove",
                            command: "",
                            events: ANTIGRAVITY_HOOK_EVENTS,
                        });
                    }
                    catch {
                        // Never corrupt an unparseable or read-only hooks.json during revoke cleanup
                    }
                }
            }
            catch {
                // ignore cleanup parse error
            }
        }
        rmSync(join(input.hostDir, "hook-token"), { force: true });
        rmSync(join(input.hostDir, "daemon-config.json"), { force: true });
        rmSync(join(input.hostDir, "hook-client.json"), { force: true });
        rmSync(join(input.hostDir, "hook-client.cmd"), { force: true });
        rmSync(join(input.hostDir, "mcp-read-config.json"), { force: true });
        rmSync(join(input.hostDir, "ag-settings.json"), { force: true });
        rmSync(join(input.hostDir, "ag-hook-client.cmd"), { force: true });
        rmSync(join(input.hostDir, "ag-mcp-read-config.json"), { force: true });
    }
    async stopAll() {
        const handles = [...this.#handles.values()];
        this.#handles.clear();
        await Promise.allSettled(handles.map((h) => h.close()));
    }
}
//# sourceMappingURL=runtime-manager.js.map