import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, } from "node:fs";
import { join } from "node:path";
import { discoverEnvironments, } from "./discovery.js";
export class AckDeliveryError extends Error {
    status;
    terminal;
    constructor(status, terminal, message) {
        super(message);
        this.status = status;
        this.terminal = terminal;
        this.name = "AckDeliveryError";
    }
}
function normalizeOrigin(origin) {
    const u = new URL(origin);
    if (u.protocol !== "https:" &&
        !(u.protocol === "http:" && u.hostname === "127.0.0.1")) {
        throw new Error("AGENT_ORIGIN_INVALID");
    }
    return u.origin;
}
function safeEnvDirName(envId, hostId) {
    const raw = envId || hostId || "default";
    return raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 96);
}
function runtimeKey(envId, hostId, hostDir) {
    return envId || hostId || hostDir;
}
function readPersistedConfig(configPath) {
    if (!existsSync(configPath))
        return null;
    try {
        const parsed = JSON.parse(readFileSync(configPath, "utf8"));
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
            ? parsed
            : null;
    }
    catch {
        return null;
    }
}
function errorCodeFrom(err, fallback) {
    if (err && typeof err === "object" && "code" in err && typeof err.code === "string") {
        return (err.code).slice(0, 64);
    }
    if (err instanceof Error && err.message) {
        return err.message.slice(0, 64);
    }
    return fallback;
}
function formatUserFriendlyError(step, errCode, err) {
    if (errCode.startsWith("HOOK_") && err instanceof Error && err.message) {
        return err.message.slice(0, 220);
    }
    switch (errCode) {
        case "CODEX_EXECUTABLE_UNVERIFIED":
            return "未找到可验证版本的 Codex 可执行程序（不能使用未验证的 .cmd 脚本）。请在终端执行 nest-agent register-codex --codex-bin <codex.exe路径> 后重试，原有配置已保留。";
        case "STARTUP":
            return "宿主后台服务启动失败（常见原因：选中了无效脚本入口、程序无权限或本地组件冲突）。请确认已登记真正的 codex.exe 并重启 nest-agent 后重试，原有配置与运行状态已保留。";
        case "CONFIGURATION":
            return "本机接入参数校验未通过，原有配置与运行状态已保留；请先点击「重新扫描」确认环境状态后再重试。";
        case "HOST_BINDING_MISSING":
            return "未找到对应的本机客户端环境信息；请点击「重新扫描」刷新设备发现结果后再重试。";
        case "HOST_AUTH_HTTP_403":
        case "HOST_AUTH_HTTP_401":
            return "服务器未通过本次接入凭证核验（可能一次性凭证已过期或被撤销），原有有效配置与运行状态已保留；请重新点击接入。";
        case "HOST_WORLD_MISMATCH":
        case "HOST_REF_MISMATCH":
            return "接入目标实例与当前配对设备不一致，已中止切换并保留原有配置；请核对网页地址后重试。";
        default:
            if (errCode.startsWith("HOST_AUTH_")) {
                return "本机无法连回服务器完成接入核验（网络或网关暂时不可达），原有有效配置与运行状态已保留；请稍后重试。";
            }
            return `接入未完成（阶段：${step}，原因：${errCode}），已保留原有有效配置与运行状态；请先点击「重新扫描」确认客户端状态后再重试。`;
    }
}
export class DeviceAgent {
    #stateDir;
    #fetch;
    #discoveryOpts;
    #onReloadHost;
    #onPauseHost;
    #onRevokeHost;
    #onUnpair;
    #isHostRunning;
    #ackRetryDelays;
    #startedRuntimeKeys = new Set();
    constructor(options) {
        this.#stateDir = options.stateDir;
        this.#fetch = options.fetchImpl ?? fetch;
        this.#discoveryOpts = options.discoveryOptions;
        this.#onReloadHost = options.onReloadHost;
        this.#onPauseHost = options.onPauseHost;
        this.#onRevokeHost = options.onRevokeHost;
        this.#onUnpair = options.onUnpair;
        this.#isHostRunning = options.isHostRunning;
        this.#ackRetryDelays = options.ackRetryDelaysMs ?? [100, 300];
        mkdirSync(this.#stateDir, { recursive: true });
    }
    get stateFile() {
        return join(this.#stateDir, "agent.json");
    }
    get tokenFile() {
        return join(this.#stateDir, "device.token");
    }
    get pendingAcksFile() {
        return join(this.#stateDir, "pending-acks.json");
    }
    loadState() {
        if (!existsSync(this.stateFile) || !existsSync(this.tokenFile))
            return null;
        try {
            const state = JSON.parse(readFileSync(this.stateFile, "utf8"));
            const tok = readFileSync(this.tokenFile, "utf8").trim();
            if (!/^[0-9a-f]{64}$/.test(tok))
                return null;
            return state;
        }
        catch {
            return null;
        }
    }
    discover() {
        return discoverEnvironments({ stateDir: this.#stateDir, ...this.#discoveryOpts });
    }
    #loadPendingAcks() {
        if (!existsSync(this.pendingAcksFile))
            return [];
        try {
            const parsed = JSON.parse(readFileSync(this.pendingAcksFile, "utf8"));
            return Array.isArray(parsed) ? parsed : [];
        }
        catch {
            return [];
        }
    }
    #savePendingAcks(entries) {
        if (entries.length === 0) {
            rmSync(this.pendingAcksFile, { force: true });
            return;
        }
        writeFileSync(this.pendingAcksFile, JSON.stringify(entries, null, 2) + "\n", { mode: 0o600 });
    }
    #hasVerifiedEnvironment(discovery, platform, environmentId) {
        if (!platform || !environmentId)
            return false;
        const localBinding = discovery.localBindings.get(environmentId);
        const publicEnv = discovery.capabilities.environments.find((e) => e.environmentId === environmentId);
        if (!localBinding?.canonicalHome)
            return false;
        if (platform === "CODEX") {
            return localBinding.executables.some((e) => !!e.path && !!e.sha256);
        }
        if (platform === "ANTIGRAVITY") {
            return publicEnv?.status === "READY" && publicEnv.entrypoints.some((e) => e.verified);
        }
        return false;
    }
    async #verifyHostTokenWithCore(origin, worldRef, hostToken, expectedHostRef) {
        try {
            const verifyResp = await this.#fetch(`${origin}/internal/v2/host/bindings`, {
                method: "GET",
                redirect: "error",
                headers: {
                    Authorization: `Bearer ${hostToken}`,
                    Accept: "application/json",
                },
            });
            if (!verifyResp.ok) {
                return { ok: false, status: verifyResp.status, code: `HOST_AUTH_HTTP_${verifyResp.status}` };
            }
            const verifiedBody = (await verifyResp.json());
            if (verifiedBody.worldRef !== worldRef) {
                return { ok: false, status: 200, code: "HOST_WORLD_MISMATCH" };
            }
            if (expectedHostRef && verifiedBody.hostRef && verifiedBody.hostRef !== expectedHostRef) {
                return { ok: false, status: 200, code: "HOST_REF_MISMATCH" };
            }
            return { ok: true };
        }
        catch (err) {
            return {
                ok: false,
                status: null,
                code: err instanceof Error ? err.message.slice(0, 64) : "HOST_AUTH_NETWORK_ERROR",
            };
        }
    }
    /**
     * D01: Claims a short-lived single-use pairing code on Core and polls until the operator confirms in Web UI.
     * Works identically for same-machine (http://127.0.0.1:<port>) and cross-machine (https://<public-origin>).
     */
    async pair(input) {
        const origin = normalizeOrigin(input.origin);
        const discovery = this.discover();
        const claimResp = await this.#fetch(`${origin}/internal/v2/device/pair/claim`, {
            method: "POST",
            redirect: "error",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({
                code: input.code,
                deviceRef: discovery.deviceRef,
                displayName: discovery.displayName,
                platform: discovery.platform,
                agentVersion: discovery.agentVersion,
                capabilities: discovery.capabilities,
                claimedHostDigests: discovery.claimedHostDigests,
                claimedHosts: discovery.claimedHosts,
            }),
        });
        if (!claimResp.ok) {
            const text = await claimResp.text().catch(() => "");
            throw new Error(`PAIR_CLAIM_FAILED_${claimResp.status}:${text}`);
        }
        const deadline = Date.now() + (input.maxWaitMs ?? 10 * 60_000);
        const interval = input.pollIntervalMs ?? 1500;
        while (Date.now() < deadline) {
            const pollResp = await this.#fetch(`${origin}/internal/v2/device/pair/poll`, {
                method: "POST",
                redirect: "error",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify({ code: input.code }),
            });
            if (!pollResp.ok) {
                throw new Error(`PAIR_POLL_FAILED_${pollResp.status}`);
            }
            const data = (await pollResp.json());
            if (data.status === "CONFIRMED" && data.deviceId && data.deviceToken) {
                writeFileSync(this.tokenFile, data.deviceToken + "\n", { mode: 0o600 });
                const state = {
                    origin,
                    worldRef: data.worldRef,
                    deviceId: data.deviceId,
                    deviceRef: discovery.deviceRef,
                    displayName: discovery.displayName,
                    pairedAt: new Date().toISOString(),
                };
                writeFileSync(this.stateFile, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
                return state;
            }
            if (data.status === "EXPIRED" || data.status === "CANCELLED") {
                throw new Error(`PAIR_${data.status}`);
            }
            await new Promise((r) => setTimeout(r, interval));
        }
        throw new Error("PAIR_TIMEOUT");
    }
    /**
     * Sends one discovery heartbeat, flushes any pending command ACKs idempotently,
     * executes queued server commands, and reconciles/restores locally persisted active hosts
     * after agent restart (B4) without ever reviving paused or revoked hosts.
     */
    async heartbeatOnce() {
        const state = this.loadState();
        if (!state)
            throw new Error("AGENT_NOT_PAIRED");
        const deviceToken = readFileSync(this.tokenFile, "utf8").trim();
        // R3: Flush any previously unacknowledged terminal ACKs idempotently before polling new commands.
        await this.#flushPendingAcks(state.origin, deviceToken);
        const discovery = this.discover();
        const resp = await this.#fetch(`${state.origin}/internal/v2/device/heartbeat`, {
            method: "POST",
            redirect: "error",
            headers: {
                Authorization: `Bearer ${deviceToken}`,
                "Content-Type": "application/json",
                Accept: "application/json",
            },
            body: JSON.stringify({
                agentVersion: discovery.agentVersion,
                capabilities: discovery.capabilities,
                claimedHostDigests: discovery.claimedHostDigests,
                claimedHosts: discovery.claimedHosts,
            }),
        });
        if (resp.status === 403) {
            // R5: Device was explicitly unpaired/revoked on server — stop all local daemons and remove local device credentials.
            await this.#onUnpair?.().catch(() => { });
            this.#startedRuntimeKeys.clear();
            rmSync(this.tokenFile, { force: true });
            rmSync(this.stateFile, { force: true });
            rmSync(this.pendingAcksFile, { force: true });
            return { executed: 0, revoked: true };
        }
        if (!resp.ok) {
            throw new Error(`HEARTBEAT_FAILED_${resp.status}`);
        }
        const payload = (await resp.json());
        let executed = 0;
        let failed = 0;
        const touchedKeys = new Set();
        for (const cmd of payload.commands ?? []) {
            const dirName = safeEnvDirName(cmd.environmentId, cmd.hostId);
            const hostDir = join(this.#stateDir, "hosts", dirName);
            touchedKeys.add(runtimeKey(cmd.environmentId, cmd.hostId, hostDir));
            const ok = await this.#executeCommand(state, deviceToken, discovery, cmd);
            if (ok)
                executed++;
            else
                failed++;
        }
        // B4: Reconcile and restore active persisted hosts after restart (never revives paused/revoked hosts).
        const restored = await this.#reconcilePersistedHosts(state, discovery, Array.isArray(payload.hostStates) ? payload.hostStates : undefined, touchedKeys);
        const pendingCount = this.#loadPendingAcks().length;
        return {
            executed,
            ...(restored > 0 ? { restored } : {}),
            ...(failed > 0 ? { failed } : {}),
            ...(pendingCount > 0 ? { pendingAcks: pendingCount } : {}),
        };
    }
    /**
     * B4: Scans local persisted hosts on startup/heartbeat and restarts any enabled, non-revoked
     * host whose server authorization is confirmed live, while strictly refusing to revive
     * paused or revoked hosts.
     */
    async #reconcilePersistedHosts(state, discovery, serverHostStates, touchedKeys) {
        if (!this.#onReloadHost)
            return 0;
        const hostsRoot = join(this.#stateDir, "hosts");
        if (!existsSync(hostsRoot))
            return 0;
        let restored = 0;
        let entries;
        try {
            entries = readdirSync(hostsRoot);
        }
        catch {
            return 0;
        }
        for (const entry of entries) {
            const hostDir = join(hostsRoot, entry);
            const configPath = join(hostDir, "host-runtime.json");
            const tokenPath = join(hostDir, "host-token");
            const checkpointDir = join(hostDir, "checkpoints");
            const cfg = readPersistedConfig(configPath);
            if (!cfg)
                continue;
            // Never revive revoked or paused hosts
            if (cfg.revoked === true || cfg.enabled !== true)
                continue;
            if (cfg.worldRef && cfg.worldRef !== state.worldRef)
                continue;
            if (!existsSync(tokenPath))
                continue;
            const hostToken = readFileSync(tokenPath, "utf8").trim();
            if (!/^[0-9a-f]{64}$/.test(hostToken))
                continue;
            const key = runtimeKey(cfg.environmentId, cfg.hostId, hostDir);
            if (touchedKeys.has(key))
                continue;
            const alreadyRunning = this.#isHostRunning
                ? this.#isHostRunning(key)
                : this.#startedRuntimeKeys.has(key);
            if (alreadyRunning)
                continue;
            // Cross-check server host state summary when provided by Core
            if (serverHostStates) {
                const matched = serverHostStates.find((h) => (cfg.hostId && h.hostId === cfg.hostId) ||
                    (cfg.environmentId && h.environmentId === cfg.environmentId));
                if (matched) {
                    if (matched.revoked) {
                        await this.#onRevokeHost?.({
                            hostId: cfg.hostId,
                            environmentId: cfg.environmentId,
                            hostDir,
                        }).catch(() => { });
                        rmSync(tokenPath, { force: true });
                        cfg.enabled = false;
                        cfg.revoked = true;
                        cfg.revokedAt = new Date().toISOString();
                        writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
                        this.#startedRuntimeKeys.delete(key);
                        continue;
                    }
                    if (!matched.enabled) {
                        cfg.enabled = false;
                        cfg.updatedAt = new Date().toISOString();
                        writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
                        this.#startedRuntimeKeys.delete(key);
                        continue;
                    }
                }
            }
            if (!this.#hasVerifiedEnvironment(discovery, cfg.platform, cfg.environmentId)) {
                continue;
            }
            // Always confirm with Core that this host credential is still actively authorized before restoring
            const auth = await this.#verifyHostTokenWithCore(state.origin, state.worldRef, hostToken, cfg.hostRef);
            if (!auth.ok) {
                // 403/401 means server paused or revoked this host; never revive!
                // Transient network/5xx leaves local config intact for next heartbeat retry.
                continue;
            }
            try {
                const syntheticCmd = {
                    commandId: `restore-${key}`,
                    kind: "RESUME_HOST",
                    hostId: cfg.hostId,
                    hostRef: cfg.hostRef,
                    environmentId: cfg.environmentId,
                    platform: cfg.platform,
                };
                const reloadRes = (await this.#onReloadHost({
                    command: syntheticCmd,
                    hostDir,
                    tokenFile: tokenPath,
                    configFile: configPath,
                    checkpointDir,
                    origin: state.origin,
                    worldRef: state.worldRef,
                    discovery,
                }));
                this.#startedRuntimeKeys.add(key);
                cfg.daemonStarted = true;
                cfg.authVerified = true;
                if (reloadRes && typeof reloadRes.hookInstalled === "boolean") {
                    cfg.hookInstalled = reloadRes.hookInstalled;
                }
                cfg.updatedAt = new Date().toISOString();
                writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
                restored++;
            }
            catch {
                // Keep local files intact so a later heartbeat can retry if environment becomes ready
            }
        }
        return restored;
    }
    async #flushPendingAcks(origin, deviceToken) {
        const entries = this.#loadPendingAcks();
        if (entries.length === 0)
            return;
        const remaining = [];
        for (const entry of entries) {
            try {
                await this.#ack(origin, deviceToken, entry.commandId, entry.body);
                if (entry.backupConfigPath)
                    rmSync(entry.backupConfigPath, { force: true });
                if (entry.backupTokenPath)
                    rmSync(entry.backupTokenPath, { force: true });
            }
            catch (err) {
                if (err instanceof AckDeliveryError && err.terminal) {
                    // 404/409: server already closed/cancelled this command; do not retry forever
                    continue;
                }
                remaining.push(entry);
            }
        }
        this.#savePendingAcks(remaining);
    }
    /**
     * R3: Strictly verifies HTTP 2xx on ACK delivery, retrying transient 5xx/network errors
     * before throwing AckDeliveryError so the agent never silently ignores rejected ACKs.
     */
    async #ack(origin, deviceToken, commandId, body) {
        let lastError = null;
        for (let attempt = 0; attempt <= this.#ackRetryDelays.length; attempt++) {
            if (attempt > 0) {
                const delay = this.#ackRetryDelays[attempt - 1];
                if (delay > 0)
                    await new Promise((r) => setTimeout(r, delay));
            }
            try {
                const resp = await this.#fetch(`${origin}/internal/v2/device/commands/${commandId}/ack`, {
                    method: "POST",
                    redirect: "error",
                    headers: {
                        Authorization: `Bearer ${deviceToken}`,
                        "Content-Type": "application/json",
                        Accept: "application/json",
                    },
                    body: JSON.stringify(body),
                });
                if (resp.ok)
                    return;
                const terminal = resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429;
                lastError = new AckDeliveryError(resp.status, terminal, `ACK_HTTP_${resp.status}`);
                if (terminal)
                    throw lastError;
            }
            catch (err) {
                if (err instanceof AckDeliveryError) {
                    if (err.terminal)
                        throw err;
                    lastError = err;
                }
                else {
                    lastError = new AckDeliveryError(null, false, err instanceof Error ? err.message : "ACK_NETWORK_ERROR");
                }
            }
        }
        throw lastError ?? new AckDeliveryError(null, false, "ACK_FAILED");
    }
    async #tryAck(origin, deviceToken, commandId, body) {
        try {
            await this.#ack(origin, deviceToken, commandId, body);
            return true;
        }
        catch {
            return false;
        }
    }
    async #executeCommand(state, deviceToken, discovery, cmd) {
        const dirName = safeEnvDirName(cmd.environmentId, cmd.hostId);
        const hostDir = join(this.#stateDir, "hosts", dirName);
        const key = runtimeKey(cmd.environmentId, cmd.hostId, hostDir);
        const tokenPath = join(hostDir, "host-token");
        const configPath = join(hostDir, "host-runtime.json");
        const backupConfigPath = join(hostDir, "host-runtime.json.bak");
        const backupTokenPath = join(hostDir, "host-token.bak");
        const checkpointDir = join(hostDir, "checkpoints");
        if (cmd.kind === "REFRESH_DISCOVERY") {
            return this.#tryAck(state.origin, deviceToken, cmd.commandId, {
                state: "APPLIED",
                step: "DISCOVERED",
            });
        }
        if (cmd.kind === "PAUSE_HOST") {
            try {
                if (this.#onPauseHost) {
                    await this.#onPauseHost({
                        hostId: cmd.hostId,
                        environmentId: cmd.environmentId,
                        hostDir,
                    });
                }
                this.#startedRuntimeKeys.delete(key);
                if (existsSync(configPath)) {
                    const cfg = readPersistedConfig(configPath) ?? {};
                    cfg.enabled = false;
                    cfg.daemonStarted = false;
                    cfg.updatedAt = new Date().toISOString();
                    writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
                }
                return await this.#tryAck(state.origin, deviceToken, cmd.commandId, {
                    state: "APPLIED",
                    step: "PAUSED",
                });
            }
            catch (err) {
                await this.#tryAck(state.origin, deviceToken, cmd.commandId, {
                    state: "FAILED",
                    step: "PAUSING",
                    errorCode: "PAUSE_LOCAL_ERROR",
                    errorDetail: err instanceof Error ? err.message.slice(0, 200) : "LOCAL_ERROR",
                });
                return false;
            }
        }
        if (cmd.kind === "RESUME_HOST") {
            try {
                if (!this.#onReloadHost) {
                    await this.#tryAck(state.origin, deviceToken, cmd.commandId, {
                        state: "FAILED",
                        step: "LOADING_DAEMON",
                        errorCode: "HOST_RUNTIME_NOT_ATTACHED",
                        errorDetail: "当前设备代理未挂载运行管理器，无法启动宿主守护进程。",
                    });
                    return false;
                }
                const existingCfg = readPersistedConfig(configPath);
                if (!existsSync(tokenPath) || !existingCfg || existingCfg.revoked === true) {
                    await this.#tryAck(state.origin, deviceToken, cmd.commandId, {
                        state: "FAILED",
                        step: "LOADING_DAEMON",
                        errorCode: "HOST_CONFIG_MISSING",
                        errorDetail: "本机缺少有效宿主配置或凭证，请在网页重新点击接入。",
                    });
                    return false;
                }
                const tok = readFileSync(tokenPath, "utf8").trim();
                const auth = await this.#verifyHostTokenWithCore(state.origin, state.worldRef, tok, cmd.hostRef ?? existingCfg.hostRef);
                if (!auth.ok) {
                    throw new Error(auth.code);
                }
                const reloadRes = (await this.#onReloadHost({
                    command: cmd,
                    hostDir,
                    tokenFile: tokenPath,
                    configFile: configPath,
                    checkpointDir,
                    origin: state.origin,
                    worldRef: state.worldRef,
                    discovery,
                }));
                existingCfg.enabled = true;
                existingCfg.daemonStarted = true;
                existingCfg.authVerified = true;
                if (reloadRes && typeof reloadRes.hookInstalled === "boolean") {
                    existingCfg.hookInstalled = reloadRes.hookInstalled;
                }
                existingCfg.updatedAt = new Date().toISOString();
                writeFileSync(configPath, JSON.stringify(existingCfg, null, 2) + "\n", { mode: 0o600 });
                this.#startedRuntimeKeys.add(key);
                const resumeAck = reloadRes?.hookTrustWarning
                    ? {
                        state: "APPLIED",
                        step: "HOOK_TRUST_REQUIRED",
                        errorCode: "CODEX_HOOK_UNTRUSTED",
                        errorDetail: reloadRes.hookTrustWarning,
                    }
                    : {
                        state: "APPLIED",
                        step: "CONNECTED",
                    };
                return await this.#tryAck(state.origin, deviceToken, cmd.commandId, resumeAck);
            }
            catch (err) {
                const errCode = errorCodeFrom(err, "RESUME_ERROR");
                await this.#tryAck(state.origin, deviceToken, cmd.commandId, {
                    state: "FAILED",
                    step: errCode.startsWith("HOOK_") ? "INSTALLING_HOST_HOOK" : "LOADING_DAEMON",
                    errorCode: errCode,
                    errorDetail: err instanceof Error ? err.message.slice(0, 220) : "恢复宿主运行失败，请检查本机环境状态。",
                });
                return false;
            }
        }
        if (cmd.kind === "REVOKE_HOST") {
            try {
                if (this.#onRevokeHost) {
                    await this.#onRevokeHost({
                        hostId: cmd.hostId,
                        environmentId: cmd.environmentId,
                        hostDir,
                    });
                }
                this.#startedRuntimeKeys.delete(key);
                rmSync(tokenPath, { force: true });
                rmSync(backupTokenPath, { force: true });
                if (existsSync(configPath)) {
                    const cfg = readPersistedConfig(configPath) ?? {};
                    cfg.enabled = false;
                    cfg.revoked = true;
                    cfg.daemonStarted = false;
                    cfg.authVerified = false;
                    cfg.hookInstalled = false;
                    cfg.revokedAt = new Date().toISOString();
                    writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
                }
                return await this.#tryAck(state.origin, deviceToken, cmd.commandId, {
                    state: "APPLIED",
                    step: "REVOKED",
                });
            }
            catch (err) {
                await this.#tryAck(state.origin, deviceToken, cmd.commandId, {
                    state: "FAILED",
                    step: "REVOKING",
                    errorCode: "REVOKE_LOCAL_ERROR",
                    errorDetail: err instanceof Error ? err.message.slice(0, 200) : "LOCAL_ERROR",
                });
                return false;
            }
        }
        // PROVISION_HOST or ROTATE_HOST
        if (!cmd.hostToken || !/^[0-9a-f]{64}$/.test(cmd.hostToken)) {
            await this.#tryAck(state.origin, deviceToken, cmd.commandId, {
                state: "FAILED",
                step: "ISSUING",
                errorCode: "MISSING_HOST_TOKEN",
                errorDetail: "未收到有效宿主凭证，请在网页重试接入。",
            });
            return false;
        }
        // R1: Verify the target host environment actually exists with verified local entrypoints
        // BEFORE writing runtime config or claiming CONNECTED.
        const localBinding = cmd.environmentId
            ? discovery.localBindings.get(cmd.environmentId)
            : undefined;
        if (!localBinding?.canonicalHome || !this.#hasVerifiedEnvironment(discovery, cmd.platform, cmd.environmentId)) {
            await this.#tryAck(state.origin, deviceToken, cmd.commandId, {
                state: "FAILED",
                step: "CHECKING_ENVIRONMENT",
                errorCode: "HOST_ENVIRONMENT_NOT_READY",
                errorDetail: "本机未找到可核验的宿主入口或数据目录，无法启动接入；请先确认客户端安装与状态后重试。",
            });
            return false;
        }
        if (!this.#onReloadHost) {
            await this.#tryAck(state.origin, deviceToken, cmd.commandId, {
                state: "FAILED",
                step: "LOADING_DAEMON",
                errorCode: "HOST_RUNTIME_NOT_ATTACHED",
                errorDetail: "设备代理未挂载宿主运行管理器，未加载守护进程，不能标记为已连接。",
            });
            return false;
        }
        const previousCfg = readPersistedConfig(configPath);
        const hadPreviousActive = Boolean(previousCfg && previousCfg.enabled === true && previousCfg.revoked !== true) &&
            existsSync(tokenPath);
        const previousWasRunning = this.#isHostRunning
            ? this.#isHostRunning(key)
            : this.#startedRuntimeKeys.has(key);
        // Step 1: WRITING_CONFIG — R3: Verify DELIVERED ACK succeeds BEFORE mutating local state.
        let step = "WRITING_CONFIG";
        let mutatedLocal = false;
        let reloadCommitted = false;
        let authVerifiedByHook = false;
        try {
            await this.#ack(state.origin, deviceToken, cmd.commandId, {
                state: "DELIVERED",
                step,
            });
            mkdirSync(checkpointDir, { recursive: true });
            if (existsSync(configPath))
                copyFileSync(configPath, backupConfigPath);
            if (existsSync(tokenPath))
                copyFileSync(tokenPath, backupTokenPath);
            mutatedLocal = true;
            writeFileSync(tokenPath, cmd.hostToken + "\n", { mode: 0o600 });
            const runtimeConfig = {
                schemaVersion: 1,
                worldRef: state.worldRef,
                coreOrigin: state.origin,
                hostId: cmd.hostId,
                hostRef: cmd.hostRef,
                platform: cmd.platform,
                environmentId: cmd.environmentId,
                enabled: true,
                revoked: false,
                daemonStarted: false,
                authVerified: false,
                hookInstalled: false,
                tokenFile: tokenPath,
                checkpointDirectory: checkpointDir,
                canonicalHome: localBinding.canonicalHome,
                entrypoints: localBinding.executables,
                updatedAt: new Date().toISOString(),
            };
            writeFileSync(configPath, JSON.stringify(runtimeConfig, null, 2) + "\n", { mode: 0o600 });
            const verifyNewToken = async () => {
                step = "VERIFYING_AUTH";
                await this.#ack(state.origin, deviceToken, cmd.commandId, {
                    state: "DELIVERED",
                    step,
                });
                const auth = await this.#verifyHostTokenWithCore(state.origin, state.worldRef, cmd.hostToken, cmd.hostRef);
                if (!auth.ok) {
                    throw new Error(auth.code);
                }
                authVerifiedByHook = true;
            };
            // Step 2: LOADING_DAEMON + VERIFYING_AUTH (blue/green via verifyBeforeCommit) + INSTALLING_HOST_HOOK
            step = "LOADING_DAEMON";
            await this.#ack(state.origin, deviceToken, cmd.commandId, {
                state: "DELIVERED",
                step,
            });
            const reloadResult = (await this.#onReloadHost({
                command: cmd,
                hostDir,
                tokenFile: tokenPath,
                configFile: configPath,
                checkpointDir,
                origin: state.origin,
                worldRef: state.worldRef,
                discovery,
                verifyBeforeCommit: verifyNewToken,
            }));
            reloadCommitted = true;
            // Fallback auth verification for custom onReloadHost callbacks that don't invoke verifyBeforeCommit
            if (!authVerifiedByHook) {
                await verifyNewToken();
            }
            runtimeConfig.daemonStarted = true;
            runtimeConfig.authVerified = true;
            runtimeConfig.hookInstalled = Boolean(reloadResult?.hookInstalled);
            runtimeConfig.updatedAt = new Date().toISOString();
            writeFileSync(configPath, JSON.stringify(runtimeConfig, null, 2) + "\n", { mode: 0o600 });
            this.#startedRuntimeKeys.add(key);
            // Step 4: Final APPLIED ACK — R3: ONLY remove backups AFTER Core confirms 2xx!
            step = "CONFIRMING_CONNECTED";
            const finalAck = reloadResult?.hookTrustWarning
                ? {
                    state: "APPLIED",
                    step: "HOOK_TRUST_REQUIRED",
                    errorCode: "CODEX_HOOK_UNTRUSTED",
                    errorDetail: reloadResult.hookTrustWarning,
                }
                : {
                    state: "APPLIED",
                    step: "CONNECTED",
                };
            try {
                await this.#ack(state.origin, deviceToken, cmd.commandId, finalAck);
                rmSync(backupConfigPath, { force: true });
                rmSync(backupTokenPath, { force: true });
                return true;
            }
            catch (ackErr) {
                if (ackErr instanceof AckDeliveryError && ackErr.terminal) {
                    throw ackErr;
                }
                // Unknown final ACK outcome (503/network drop after local runtime & auth succeeded):
                // Keep backup files intact and enqueue idempotent retry on next heartbeat!
                const pending = this.#loadPendingAcks().filter((p) => p.commandId !== cmd.commandId);
                pending.push({
                    commandId: cmd.commandId,
                    body: finalAck,
                    backupConfigPath,
                    backupTokenPath,
                    createdAt: new Date().toISOString(),
                });
                this.#savePendingAcks(pending);
                return false;
            }
        }
        catch (err) {
            const errCode = errorCodeFrom(err, "PROVISION_ERROR");
            const effectiveStep = errCode.startsWith("HOOK_") ? "INSTALLING_HOST_HOOK" : step;
            if (mutatedLocal) {
                // Restore local config & token files FIRST so any live or restarted previous daemon reads the old token
                if (existsSync(backupConfigPath)) {
                    copyFileSync(backupConfigPath, configPath);
                    rmSync(backupConfigPath, { force: true });
                }
                else {
                    rmSync(configPath, { force: true });
                }
                if (existsSync(backupTokenPath)) {
                    copyFileSync(backupTokenPath, tokenPath);
                    rmSync(backupTokenPath, { force: true });
                }
                else {
                    rmSync(tokenPath, { force: true });
                }
                if (reloadCommitted) {
                    // New runtime had replaced the old one (or this was a first-time provision); stop it first.
                    await this.#onPauseHost?.({
                        hostId: cmd.hostId,
                        environmentId: cmd.environmentId,
                        hostDir,
                    }).catch(() => { });
                    this.#startedRuntimeKeys.delete(key);
                    // B3: If there was a previously active, non-revoked runtime AND its old token is STILL authorized
                    // on Core (not explicitly revoked!), restore the old running daemon and full hook wiring!
                    if (hadPreviousActive && existsSync(tokenPath) && existsSync(configPath)) {
                        const oldToken = readFileSync(tokenPath, "utf8").trim();
                        const restoredCfg = readPersistedConfig(configPath);
                        if (restoredCfg && restoredCfg.enabled === true && restoredCfg.revoked !== true) {
                            const oldAuth = await this.#verifyHostTokenWithCore(state.origin, state.worldRef, oldToken, restoredCfg.hostRef);
                            if (oldAuth.ok) {
                                try {
                                    await this.#onReloadHost({
                                        command: {
                                            commandId: `rollback-${cmd.commandId}`,
                                            kind: "RESUME_HOST",
                                            hostId: restoredCfg.hostId,
                                            hostRef: restoredCfg.hostRef,
                                            environmentId: restoredCfg.environmentId,
                                            platform: restoredCfg.platform,
                                        },
                                        hostDir,
                                        tokenFile: tokenPath,
                                        configFile: configPath,
                                        checkpointDir,
                                        origin: state.origin,
                                        worldRef: state.worldRef,
                                        discovery,
                                    });
                                    this.#startedRuntimeKeys.add(key);
                                }
                                catch {
                                    // Best-effort restore failed; leave restored files on disk
                                }
                            }
                        }
                    }
                }
                else if (!previousWasRunning) {
                    // Reload did not commit and there was no prior running instance — ensure nothing leaked
                    await this.#onPauseHost?.({
                        hostId: cmd.hostId,
                        environmentId: cmd.environmentId,
                        hostDir,
                    }).catch(() => { });
                    this.#startedRuntimeKeys.delete(key);
                }
                // Note: if !reloadCommitted && previousWasRunning, HostRuntimeManager kept oldHandle alive
                // throughout the failed blue/green attempt and we already restored tokenPath & configPath!
            }
            if (!(err instanceof AckDeliveryError)) {
                const detail = formatUserFriendlyError(effectiveStep, errCode, err);
                await this.#tryAck(state.origin, deviceToken, cmd.commandId, {
                    state: "FAILED",
                    step: effectiveStep,
                    errorCode: errCode,
                    errorDetail: detail,
                });
            }
            return false;
        }
    }
}
//# sourceMappingURL=agent.js.map