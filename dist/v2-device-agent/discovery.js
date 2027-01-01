import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync, } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
export const DEVICE_AGENT_VERSION = "0.2.2";
function sha256Hex(value) {
    return createHash("sha256").update(value).digest("hex");
}
function safeRealpath(p) {
    try {
        return realpathSync(p);
    }
    catch {
        return resolve(p);
    }
}
export function detectDevicePlatform(nodePlatform = process.platform, env = process.env) {
    if (nodePlatform === "win32")
        return "WINDOWS";
    if (nodePlatform === "darwin")
        return "MACOS";
    if (nodePlatform === "linux") {
        if (env.WSL_DISTRO_NAME || env.WSL_INTEROP)
            return "WSL";
        try {
            const release = readFileSync("/proc/version", "utf8");
            if (/microsoft/i.test(release))
                return "WSL";
        }
        catch {
            // Not WSL or unreadable /proc/version
        }
        return "LINUX";
    }
    return "OTHER";
}
export function loadOrCreateDeviceIdentity(stateDir, options) {
    mkdirSync(stateDir, { recursive: true });
    const file = join(stateDir, "device.json");
    const platform = options?.platform ?? detectDevicePlatform();
    const host = options?.hostname ?? os.hostname();
    const user = options?.username ?? os.userInfo().username;
    if (existsSync(file)) {
        try {
            const parsed = JSON.parse(readFileSync(file, "utf8"));
            if (parsed.deviceRef && /^dev:[a-z0-9._:-]{1,120}$/.test(parsed.deviceRef)) {
                return {
                    deviceRef: parsed.deviceRef,
                    displayName: parsed.displayName || `${host} · ${platform}`,
                    platform,
                };
            }
        }
        catch {
            // Fall through to regenerate deterministically
        }
    }
    const digest = sha256Hex(`${platform}|${host}|${user}|${safeRealpath(stateDir)}`).slice(0, 16);
    const deviceRef = `dev:${digest}`;
    const displayName = `${host} · ${platform}`;
    writeFileSync(file, JSON.stringify({ deviceRef, displayName, platform }, null, 2) + "\n", {
        mode: 0o600,
    });
    return { deviceRef, displayName, platform };
}
export function defaultCodexProbe(execPath) {
    try {
        if (!existsSync(execPath) || !lstatSync(execPath).isFile()) {
            return { sha256: null, version: null, supported: false };
        }
        const sha256 = sha256Hex(readFileSync(execPath));
        const run = spawnSync(execPath, ["--version"], {
            encoding: "utf8",
            timeout: 3000,
            windowsHide: true,
            shell: false,
        });
        if (run.status !== 0) {
            return { sha256, version: null, supported: false };
        }
        const out = `${run.stdout ?? ""} ${run.stderr ?? ""}`.trim();
        const match = /\bcodex(?:-cli)?\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)\b/i.exec(out);
        if (!match)
            return { sha256, version: null, supported: false };
        const version = match[1];
        // Minimum supported Codex CLI/Desktop engine version: >= 0.100.0
        const [major, minor] = version.split(".").map((n) => Number.parseInt(n, 10));
        const supported = Number.isFinite(major) && Number.isFinite(minor) && (major > 0 || minor >= 100);
        return { sha256, version, supported };
    }
    catch {
        return { sha256: null, version: null, supported: false };
    }
}
export function loadRegisteredEnvironments(stateDir) {
    const file = join(stateDir, "registered-environments.json");
    if (!existsSync(file))
        return [];
    try {
        const raw = JSON.parse(readFileSync(file, "utf8"));
        if (!Array.isArray(raw))
            return [];
        return raw.filter((item) => item &&
            typeof item === "object" &&
            (item.platform === "CODEX" || item.platform === "ANTIGRAVITY") &&
            typeof item.executablePath === "string" &&
            isAbsolute(item.executablePath));
    }
    catch {
        return [];
    }
}
export function saveRegisteredEnvironment(stateDir, entry) {
    mkdirSync(stateDir, { recursive: true });
    const existing = loadRegisteredEnvironments(stateDir);
    const normExec = safeRealpath(entry.executablePath);
    const normHome = entry.homeDir ? safeRealpath(entry.homeDir) : undefined;
    const filtered = existing.filter((item) => !(item.platform === entry.platform &&
        safeRealpath(item.executablePath) === normExec &&
        (item.homeDir ? safeRealpath(item.homeDir) : undefined) === normHome));
    filtered.push({
        platform: entry.platform,
        executablePath: normExec,
        ...(normHome ? { homeDir: normHome } : {}),
        ...(entry.label ? { label: entry.label } : {}),
    });
    writeFileSync(join(stateDir, "registered-environments.json"), JSON.stringify(filtered, null, 2) + "\n", { mode: 0o600 });
}
function isCodexDesktopBundledPath(filePath) {
    const norm = filePath.replace(/\\/g, "/").toLowerCase();
    return (norm.includes("/windowsapps/openai.codex_") ||
        norm.includes("/programs/codex/") ||
        norm.includes("/codex.app/contents/"));
}
function findWindowsCodexDesktopBinaries(env) {
    const found = [];
    const programFiles = env.ProgramFiles || "C:\\Program Files";
    const windowsApps = join(programFiles, "WindowsApps");
    try {
        for (const entry of readdirSync(windowsApps)) {
            if (/^OpenAI\.Codex_/i.test(entry)) {
                const candidate = join(windowsApps, entry, "app", "resources", "codex.exe");
                if (existsSync(candidate))
                    found.push(candidate);
            }
        }
    }
    catch {
        // WindowsApps may not be listable without permissions; ignore silently
    }
    const localAppData = env.LOCALAPPDATA;
    if (localAppData) {
        const direct = join(localAppData, "Programs", "Codex", "resources", "codex.exe");
        if (existsSync(direct))
            found.push(direct);
    }
    return found;
}
function findPathCodexCliBinaries(nodePlatform, env, homeDir) {
    const pathSep = nodePlatform === "win32" ? ";" : ":";
    const names = nodePlatform === "win32" ? ["codex.exe", "codex.cmd"] : ["codex"];
    const dirs = (env.PATH ?? "")
        .split(pathSep)
        .map((s) => s.trim())
        .filter(Boolean);
    // Also check standard user-local CLI install directories (handles PATH mismatch between shell and daemon!)
    if (nodePlatform === "win32") {
        if (env.APPDATA)
            dirs.push(join(env.APPDATA, "npm"));
        if (env.USERPROFILE) {
            dirs.push(join(env.USERPROFILE, ".cargo", "bin"));
            dirs.push(join(env.USERPROFILE, "scoop", "shims"));
        }
    }
    else {
        dirs.push(join(homeDir, ".local", "bin"), join(homeDir, ".cargo", "bin"), join(homeDir, ".npm-global", "bin"), "/opt/homebrew/bin", "/usr/local/bin");
    }
    const seen = new Set();
    const out = [];
    for (const dir of dirs) {
        for (const name of names) {
            const candidate = join(dir, name);
            if (isCodexDesktopBundledPath(candidate))
                continue;
            if (existsSync(candidate)) {
                const real = safeRealpath(candidate);
                if (!isCodexDesktopBundledPath(real) && !seen.has(real)) {
                    seen.add(real);
                    out.push(real);
                }
            }
        }
    }
    return out;
}
function collectExistingHostClaims(stateDir, env, devicePlatform, username, extraFiles = []) {
    const claimsByDigest = new Map();
    const recordTokenFile = (file, environmentId, platform) => {
        try {
            if (!existsSync(file) || !lstatSync(file).isFile() || lstatSync(file).isSymbolicLink())
                return;
            const raw = readFileSync(file, "latin1").trim();
            if (!/^[0-9a-f]{64}$/.test(raw))
                return;
            const digest = sha256Hex(Buffer.from(raw, "utf8"));
            const existing = claimsByDigest.get(digest);
            if (!existing || (!existing.environmentId && environmentId)) {
                claimsByDigest.set(digest, {
                    tokenDigestHex: digest,
                    environmentId: environmentId ?? existing?.environmentId ?? null,
                    platform: platform ?? existing?.platform ?? null,
                });
            }
        }
        catch {
            // ignore unreadable files
        }
    };
    for (const f of extraFiles) {
        if (f)
            recordTokenFile(f, null, null);
    }
    // Check managed agent host token files under stateDir/hosts/*/host-token
    const managedHostsDir = join(stateDir, "hosts");
    if (existsSync(managedHostsDir)) {
        try {
            for (const entry of readdirSync(managedHostsDir)) {
                const hostDir = join(managedHostsDir, entry);
                const tokenFile = join(hostDir, "host-token");
                const cfgFile = join(hostDir, "host-runtime.json");
                let envId = null;
                let plat = null;
                if (existsSync(cfgFile)) {
                    try {
                        const cfg = JSON.parse(readFileSync(cfgFile, "utf8"));
                        if (cfg.revoked === true)
                            continue;
                        if (typeof cfg.environmentId === "string" && cfg.environmentId.trim())
                            envId = cfg.environmentId.trim();
                        if (cfg.platform === "CODEX" || cfg.platform === "ANTIGRAVITY")
                            plat = cfg.platform;
                    }
                    catch {
                        // ignore malformed runtime config
                    }
                }
                recordTokenFile(tokenFile, envId, plat);
            }
        }
        catch {
            // ignore
        }
    }
    // Check existing NestV2 desktop release folders on Windows (%LOCALAPPDATA%\NestV2\*)
    if (env.LOCALAPPDATA) {
        const nestRoot = join(env.LOCALAPPDATA, "NestV2");
        if (existsSync(nestRoot)) {
            try {
                for (const releaseDir of readdirSync(nestRoot)) {
                    const base = join(nestRoot, releaseDir);
                    const candidateLegacyFiles = [
                        [join("desktop", "adapter.json"), "CODEX"],
                    ];
                    try {
                        for (const sub of readdirSync(base)) {
                            if (/^antigravity-/i.test(sub)) {
                                candidateLegacyFiles.push([join(sub, "live.json"), "ANTIGRAVITY"]);
                            }
                        }
                    }
                    catch {
                        // base might not be a directory
                    }
                    for (const [rel, plat] of candidateLegacyFiles) {
                        const cfgFile = join(base, rel);
                        if (!existsSync(cfgFile))
                            continue;
                        try {
                            const cfg = JSON.parse(readFileSync(cfgFile, "utf8"));
                            let envId = null;
                            if (plat === "CODEX" && cfg.history?.sqliteHome) {
                                const normHome = safeRealpath(cfg.history.sqliteHome);
                                envId = `env:codex:${sha256Hex(`${devicePlatform}|${username}|${normHome}`).slice(0, 16)}`;
                            }
                            else if (plat === "ANTIGRAVITY" && cfg.brainDirectory) {
                                const agRoot = safeRealpath(dirname(cfg.brainDirectory));
                                envId = `env:ag:${sha256Hex(`${devicePlatform}|${username}|${agRoot}`).slice(0, 16)}`;
                            }
                            if (cfg.core?.tokenFile && isAbsolute(cfg.core.tokenFile)) {
                                recordTokenFile(cfg.core.tokenFile, envId, plat);
                            }
                            if (cfg.hostTokenFile && isAbsolute(cfg.hostTokenFile)) {
                                recordTokenFile(cfg.hostTokenFile, envId, plat);
                            }
                        }
                        catch {
                            // ignore malformed legacy files
                        }
                    }
                }
            }
            catch {
                // ignore
            }
        }
    }
    const claimedHosts = [...claimsByDigest.values()];
    return {
        claimedHosts,
        claimedHostDigests: claimedHosts.map((c) => c.tokenDigestHex),
    };
}
function defaultPidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch {
        return false;
    }
}
function defaultInspectProcess(pid, nodePlatform) {
    if (!defaultPidAlive(pid))
        return { alive: false };
    try {
        if (nodePlatform === "win32") {
            // Query process name, full ExecutablePath, and CreationDate Unix ms so unrelated products
            // AND Electron child processes reusing stale hub PIDs (Antigravity.exe utility/renderer) cannot spoof a live hub.
            const ps = spawnSync("powershell.exe", [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}' -ErrorAction SilentlyContinue; if ($p) { $ms = if ($p.CreationDate) { [DateTimeOffset]::new($p.CreationDate).ToUnixTimeMilliseconds() } else { '' }; Write-Output ($p.Name + '|' + $p.ExecutablePath + '|' + $ms) }`,
            ], { encoding: "utf8", timeout: 2500, windowsHide: true, shell: false });
            const psLine = (ps.stdout ?? "").trim().split(/\r?\n/)[0] ?? "";
            const parts = psLine.split("|");
            if (parts.length >= 2 && parts[0].trim()) {
                const name = parts[0].trim();
                const executablePath = parts[1].trim();
                const createdNum = parts.length >= 3 ? Number(parts[2].trim()) : NaN;
                return {
                    alive: true,
                    name,
                    ...(executablePath ? { executablePath } : {}),
                    ...(Number.isFinite(createdNum) && createdNum > 0 ? { creationTimeMs: createdNum } : {}),
                };
            }
            const run = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { encoding: "utf8", timeout: 1500, windowsHide: true, shell: false });
            const line = (run.stdout ?? "").trim().split(/\r?\n/)[0] ?? "";
            const m = /^"([^"]+)"/.exec(line);
            if (m && m[1]) {
                return { alive: true, name: m[1] };
            }
            return { alive: true };
        }
        if (nodePlatform === "linux" && existsSync(`/proc/${pid}/comm`)) {
            const name = readFileSync(`/proc/${pid}/comm`, "utf8").trim();
            let executablePath;
            try {
                executablePath = realpathSync(`/proc/${pid}/exe`);
            }
            catch {
                // ignore
            }
            return { alive: true, name, ...(executablePath ? { executablePath } : {}) };
        }
        const run = spawnSync("ps", ["-p", String(pid), "-o", "comm="], {
            encoding: "utf8",
            timeout: 1500,
            windowsHide: true,
            shell: false,
        });
        const name = (run.stdout ?? "").trim();
        const argsRun = spawnSync("ps", ["-p", String(pid), "-o", "args="], {
            encoding: "utf8",
            timeout: 1500,
            windowsHide: true,
            shell: false,
        });
        const firstArg = (argsRun.stdout ?? "").trim().split(/\s+/)[0];
        return {
            alive: true,
            ...(name ? { name } : {}),
            ...(firstArg && isAbsolute(firstArg) ? { executablePath: firstArg } : {}),
        };
    }
    catch {
        return { alive: true };
    }
}
function isVerifiedAntigravityProcess(info, installRoots = [], hubFileMtimeMs) {
    if (!info.alive)
        return false;
    // If process was created significantly AFTER the hub file was last modified,
    // it is guaranteed to be a recycled PID from a stale historical hub_*.json file.
    if (hubFileMtimeMs !== undefined &&
        info.creationTimeMs !== undefined &&
        info.creationTimeMs > hubFileMtimeMs + 15_000) {
        return false;
    }
    const name = (info.name ?? "").toLowerCase();
    const exe = (info.executablePath ?? "").replace(/\\/g, "/").toLowerCase();
    const normalizedRoots = installRoots.map((r) => safeRealpath(r).replace(/\\/g, "/").toLowerCase().replace(/\/+$/, ""));
    // Real Antigravity hub files (daemon/hub_<port>.json) are ALWAYS owned by language_server(.exe),
    // NEVER by Electron window/utility/renderer processes (Antigravity.exe).
    const isLanguageServer = name === "language_server.exe" ||
        name === "language_server" ||
        exe.endsWith("/language_server.exe") ||
        exe.endsWith("/language_server");
    if (!isLanguageServer) {
        return false;
    }
    if (exe) {
        const insideKnownInstall = normalizedRoots.some((root) => root.length > 0 && (exe === root || exe.startsWith(root + "/")));
        const hasAntigravityPathSegment = /(^|\/)antigravity(\.app)?\//.test(exe);
        return insideKnownInstall || hasAntigravityPathSegment;
    }
    return false;
}
function homeLabel(canonicalHome, defaultHome, explicitLabel) {
    if (explicitLabel)
        return explicitLabel;
    if (canonicalHome === defaultHome)
        return "默认环境";
    return `独立环境 (${basename(canonicalHome) || "custom"})`;
}
/**
 * Pure metadata-only host environment discovery (D02).
 * Never enumerates conversations, rooms, SQLite transcripts, or chat contents.
 * Never exposes full local filesystem paths in publicCapabilities.
 */
export function discoverEnvironments(options) {
    const env = options.env ?? process.env;
    const nodePlatform = options.platform ?? process.platform;
    const homeDir = options.homeDir ?? os.homedir();
    const username = options.username ?? os.userInfo().username;
    const devicePlatform = detectDevicePlatform(nodePlatform, env);
    const identity = loadOrCreateDeviceIdentity(options.stateDir, {
        hostname: options.hostname,
        username,
        platform: devicePlatform,
    });
    const probe = options.probeBinary ?? defaultCodexProbe;
    const inspectProc = options.inspectProcess
        ? options.inspectProcess
        : options.isPidAlive
            ? (pid) => {
                if (!options.isPidAlive(pid))
                    return { alive: false };
                if (pid === process.pid)
                    return defaultInspectProcess(pid, nodePlatform);
                return {
                    alive: true,
                    name: "language_server",
                    executablePath: "/opt/antigravity/resources/bin/language_server",
                };
            }
            : (pid) => defaultInspectProcess(pid, nodePlatform);
    const existingClaims = collectExistingHostClaims(options.stateDir, env, devicePlatform, username, options.existingTokenFiles);
    const registered = [
        ...loadRegisteredEnvironments(options.stateDir),
        ...(options.registeredEnvironments ?? []),
    ];
    const defaultCodexHome = safeRealpath(env.CODEX_HOME?.trim() || join(homeDir, ".codex"));
    const codexGroups = new Map();
    const addCodexCandidate = (execPath, kind, codexHome, label, note) => {
        const canonHome = safeRealpath(codexHome);
        const canonExec = safeRealpath(execPath);
        const envId = `env:codex:${sha256Hex(`${devicePlatform}|${username}|${canonHome}`).slice(0, 16)}`;
        let group = codexGroups.get(envId);
        if (!group) {
            group = { canonicalHome: canonHome, label, entrypoints: [] };
            codexGroups.set(envId, group);
        }
        else if (label && !group.label) {
            group.label = label;
        }
        if (group.entrypoints.some((e) => e.path === canonExec && e.kind === kind))
            return;
        const probed = probe(canonExec);
        group.entrypoints.push({
            kind,
            path: canonExec,
            sha256: probed.sha256,
            version: probed.version,
            supported: probed.supported,
            note,
        });
    };
    // 1. Codex Desktop (bundled binary NEVER impersonates standalone CLI)
    if (nodePlatform === "win32") {
        for (const desktopBin of findWindowsCodexDesktopBinaries(env)) {
            addCodexCandidate(desktopBin, "desktop-builtin", defaultCodexHome, undefined, "Codex Desktop 内置引擎");
        }
    }
    // 2. Standalone Codex CLI (works even when all terminals are closed!)
    for (const cliBin of findPathCodexCliBinaries(nodePlatform, env, homeDir)) {
        addCodexCandidate(cliBin, "standalone-cli", defaultCodexHome, undefined, "独立 Codex CLI");
    }
    // 3. Explicitly registered Codex environments (handles PATH mismatch, portable installs, multiple CODEX_HOME)
    for (const reg of registered) {
        if (reg.platform !== "CODEX")
            continue;
        const kind = isCodexDesktopBundledPath(reg.executablePath)
            ? "desktop-builtin"
            : "standalone-cli";
        addCodexCandidate(reg.executablePath, kind, reg.homeDir || defaultCodexHome, reg.label, "用户显式注册");
    }
    const publicEnvs = [];
    const localBindings = new Map();
    for (const [envId, group] of codexGroups.entries()) {
        const hasDesktop = group.entrypoints.some((e) => e.kind === "desktop-builtin");
        const hasCli = group.entrypoints.some((e) => e.kind === "standalone-cli");
        const sharedHome = hasDesktop && hasCli;
        const anySupported = group.entrypoints.some((e) => e.supported);
        const anyVersion = group.entrypoints.some((e) => e.version !== null);
        const tag = homeLabel(group.canonicalHome, defaultCodexHome, group.label);
        const displayName = sharedHome
            ? `Codex（Desktop + CLI · ${tag}）`
            : hasDesktop
                ? `Codex Desktop（${tag}）`
                : `Codex CLI（${tag}）`;
        const status = anySupported
            ? "READY"
            : anyVersion
                ? "UNSUPPORTED_VERSION"
                : "NEEDS_SETUP";
        const diagnostics = status === "UNSUPPORTED_VERSION"
            ? "检测到 Codex 版本低于最低支持要求，请升级后重试。"
            : status === "NEEDS_SETUP"
                ? "已发现入口但未能验证可执行版本，请在终端运行 nest-agent register-codex 校验。"
                : undefined;
        publicEnvs.push({
            environmentId: envId,
            platform: "CODEX",
            displayName,
            status,
            sharedHome,
            homeTag: tag,
            ...(diagnostics ? { diagnostics } : {}),
            entrypoints: group.entrypoints.map((e) => ({
                kind: e.kind,
                label: e.kind === "desktop-builtin"
                    ? `Codex Desktop${e.version ? " " + e.version : ""}`
                    : `Codex CLI${e.version ? " " + e.version : ""}`,
                version: e.version,
                versionSupported: e.supported,
                verified: e.sha256 !== null && e.version !== null,
                ...(e.note ? { note: e.note } : {}),
            })),
        });
        localBindings.set(envId, {
            environmentId: envId,
            platform: "CODEX",
            canonicalHome: group.canonicalHome,
            executables: group.entrypoints.map((e) => ({
                kind: e.kind,
                path: e.path,
                sha256: e.sha256,
                version: e.version,
                supported: e.supported,
            })),
        });
    }
    // 4. Antigravity Discovery (R4: verifies real Antigravity process identity & csrfToken,
    // deduplicates multi-file same-PID hubs, never treats recycled non-host PIDs as verified!)
    const agRoot = safeRealpath(join(homeDir, ".gemini", "antigravity"));
    const agDiscoveryDir = join(agRoot, "daemon");
    const agInstallCandidates = [];
    if (nodePlatform === "win32" && env.LOCALAPPDATA) {
        const winAg = join(env.LOCALAPPDATA, "Programs", "antigravity");
        if (existsSync(join(winAg, "Antigravity.exe")) || existsSync(join(winAg, "resources", "bin", "language_server.exe"))) {
            agInstallCandidates.push(winAg);
        }
    }
    for (const reg of registered) {
        if (reg.platform === "ANTIGRAVITY" && existsSync(reg.executablePath)) {
            agInstallCandidates.push(dirname(reg.executablePath));
        }
    }
    const verifiedHubsByPid = new Map();
    let unverifiedHubCount = 0;
    if (existsSync(agDiscoveryDir)) {
        try {
            for (const f of readdirSync(agDiscoveryDir)) {
                if (!/^hub_\d+\.json$/.test(f))
                    continue;
                try {
                    const hubPath = join(agDiscoveryDir, f);
                    const hubStat = lstatSync(hubPath);
                    const h = JSON.parse(readFileSync(hubPath, "utf8"));
                    if (!Number.isInteger(h.pid) ||
                        h.pid <= 0 ||
                        !Number.isInteger(h.httpPort) ||
                        h.httpPort <= 0 ||
                        h.httpPort > 65535) {
                        continue;
                    }
                    const proc = inspectProc(h.pid);
                    if (!proc.alive)
                        continue;
                    const hasCsrf = typeof h.csrfToken === "string" && h.csrfToken.trim().length > 0;
                    if (hasCsrf && isVerifiedAntigravityProcess(proc, agInstallCandidates, hubStat.mtimeMs)) {
                        if (!verifiedHubsByPid.has(h.pid)) {
                            verifiedHubsByPid.set(h.pid, { file: f, pid: h.pid, port: h.httpPort });
                        }
                    }
                    else {
                        unverifiedHubCount++;
                    }
                }
                catch {
                    // ignore malformed stale hub file
                }
            }
        }
        catch {
            // ignore
        }
    }
    const liveHubs = [...verifiedHubsByPid.values()];
    if (existsSync(agRoot) || agInstallCandidates.length > 0 || liveHubs.length > 0 || unverifiedHubCount > 0) {
        const agEnvId = `env:ag:${sha256Hex(`${devicePlatform}|${username}|${agRoot}`).slice(0, 16)}`;
        const ambiguous = liveHubs.length > 1;
        const verified = liveHubs.length === 1;
        const status = ambiguous
            ? "AMBIGUOUS"
            : verified
                ? "READY"
                : "NEEDS_SETUP";
        const diagnostics = ambiguous
            ? `检测到 ${liveHubs.length} 个同时运行的 Antigravity 实例，请关闭多余窗口后点击「重新扫描」，系统不会任意挑选实例。`
            : !verified && unverifiedHubCount > 0
                ? "发现 hub 候选记录，但对应进程未能核实归属 Antigravity 安装目录（候选待核实：可能为其他产品同名进程、过期记录、缺少令牌或 PID 复用），请启动 Antigravity 后重新扫描。"
                : !verified && agInstallCandidates.length > 0
                    ? "已发现 Antigravity 安装目录，当前未检测到运行中的有效宿主进程；启动 Antigravity 后即可一键接入。"
                    : !verified
                        ? "仅发现 Antigravity 数据目录，未检测到有效的运行中宿主进程，请启动 Antigravity 后重新扫描。"
                        : undefined;
        publicEnvs.push({
            environmentId: agEnvId,
            platform: "ANTIGRAVITY",
            displayName: "Antigravity（本机桌面端）",
            status,
            sharedHome: false,
            homeTag: "默认环境",
            ...(diagnostics ? { diagnostics } : {}),
            entrypoints: [
                {
                    kind: "antigravity-app",
                    label: liveHubs.length === 1
                        ? "Antigravity（运行中 · 已核验）"
                        : liveHubs.length > 1
                            ? `Antigravity（${liveHubs.length} 个活跃实例待确认）`
                            : unverifiedHubCount > 0
                                ? "Antigravity（候选记录未核验）"
                                : "Antigravity（未运行）",
                    version: null,
                    versionSupported: true,
                    verified,
                },
            ],
        });
        localBindings.set(agEnvId, {
            environmentId: agEnvId,
            platform: "ANTIGRAVITY",
            canonicalHome: agRoot,
            executables: agInstallCandidates.map((p) => ({
                kind: "antigravity-app",
                path: p,
                sha256: null,
                version: null,
            })),
        });
    }
    return {
        deviceRef: identity.deviceRef,
        displayName: identity.displayName,
        platform: identity.platform,
        agentVersion: DEVICE_AGENT_VERSION,
        capabilities: {
            schemaVersion: 1,
            platform: identity.platform,
            osRelease: os.release(),
            environments: publicEnvs,
            pathHintAvailable: true,
        },
        localBindings,
        claimedHostDigests: existingClaims.claimedHostDigests,
        claimedHosts: existingClaims.claimedHosts,
    };
}
//# sourceMappingURL=discovery.js.map