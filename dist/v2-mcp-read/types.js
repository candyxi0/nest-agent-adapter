import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { configFile, credential, port } from "../v2-host-hook/local.js";
import { HookError, record, text } from "../v2-host-hook/protocol.js";
export const MCP_READ_CONTRACT_VERSION = "nest.host-memory-read.v1";
export const HOST_ROOM_STATE_VERSION = "nest.host-room-state.v1";
export const MAX_MCP_CORE_RESPONSE_BYTES = 512 * 1024;
export const MAX_QUERY_CODEPOINTS = 256;
export const MAX_REF_LENGTH = 512;
export const MAX_CURSOR_LENGTH = 512;
export const DEFAULT_REQUEST_BUDGET_MS = 5000;
export class McpReadError extends Error {
    code;
    safeMessage;
    constructor(code, safeMessage) {
        super(code);
        this.code = code;
        this.safeMessage = safeMessage;
        this.name = "McpReadError";
    }
    toJSON() {
        return { code: this.code, message: this.safeMessage };
    }
}
export function sha256Hex(value) {
    return createHash("sha256").update(value, "utf8").digest("hex");
}
function positiveInt(value, min, max) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
        throw new HookError("CONFIGURATION");
    }
    return value;
}
export function validateMcpReadConfig(raw) {
    const v = record(raw);
    const enabled = v.enabled === true;
    if (v.enabled !== undefined && typeof v.enabled !== "boolean") {
        throw new HookError("CONFIGURATION");
    }
    const worldRef = text(v.worldRef, 128);
    if (!/^world:[a-z0-9-]{1,122}$/.test(worldRef))
        throw new HookError("CONFIGURATION");
    const hostPlatform = v.hostPlatform;
    if (hostPlatform !== "CODEX" && hostPlatform !== "ANTIGRAVITY") {
        throw new HookError("CONFIGURATION");
    }
    const expectedHostAppVersion = text(v.expectedHostAppVersion, 64);
    const clientInfoRaw = record(v.expectedClientInfo);
    const expectedClientInfo = Object.freeze({
        name: text(clientInfoRaw.name, 128),
        version: text(clientInfoRaw.version, 64),
    });
    const expectedLaunchProofSha256 = text(v.expectedLaunchProofSha256, 64);
    if (!/^[0-9a-f]{64}$/.test(expectedLaunchProofSha256)) {
        throw new HookError("CONFIGURATION");
    }
    const launchProofEnvVar = v.launchProofEnvVar === undefined ? "NEST_MCP_LAUNCH_PROOF" : text(v.launchProofEnvVar, 64);
    if (!/^[A-Z0-9_]{1,64}$/.test(launchProofEnvVar)) {
        throw new HookError("CONFIGURATION");
    }
    const launchSessionIdEnvVar = v.launchSessionIdEnvVar === undefined
        ? "NEST_MCP_LAUNCH_SESSION_ID"
        : text(v.launchSessionIdEnvVar, 64);
    if (!/^[A-Z0-9_]{1,64}$/.test(launchSessionIdEnvVar)) {
        throw new HookError("CONFIGURATION");
    }
    const bridgeRaw = record(v.hostBridge);
    const bridgeOrigin = text(bridgeRaw.origin, 128);
    port(bridgeOrigin);
    const bridgeTokenFile = text(bridgeRaw.tokenFile, 2048);
    if (!isAbsolute(bridgeTokenFile))
        throw new HookError("CONFIGURATION");
    const bridgePath = bridgeRaw.path === undefined
        ? hostPlatform === "CODEX"
            ? "/internal/v2/hook/room-state"
            : "/internal/v2/antigravity/room-state"
        : text(bridgeRaw.path, 128);
    if (!bridgePath.startsWith("/internal/v2/"))
        throw new HookError("CONFIGURATION");
    const bridgeTimeoutMs = positiveInt(bridgeRaw.timeoutMs ?? 2000, 50, 30000);
    const coreRaw = record(v.core);
    const coreOrigin = text(coreRaw.origin, 128);
    port(coreOrigin);
    if (bridgeOrigin === coreOrigin)
        throw new HookError("CONFIGURATION");
    const coreTokenFile = text(coreRaw.tokenFile, 2048);
    if (!isAbsolute(coreTokenFile))
        throw new HookError("CONFIGURATION");
    if (credential(bridgeTokenFile) === credential(coreTokenFile)) {
        throw new HookError("CONFIGURATION");
    }
    const coreTimeoutMs = positiveInt(coreRaw.timeoutMs ?? 5000, 50, 30000);
    const requestBudgetMs = positiveInt(v.requestBudgetMs ?? DEFAULT_REQUEST_BUDGET_MS, 50, 30000);
    let tools;
    if (!enabled) {
        tools = [];
    }
    else {
        const rawTools = v.tools === undefined ? ["search_memory", "read_memory", "read_evidence"] : v.tools;
        if (!Array.isArray(rawTools) || rawTools.length === 0 || rawTools.length > 3) {
            throw new HookError("CONFIGURATION");
        }
        const seen = new Set();
        const parsed = [];
        for (const item of rawTools) {
            if (item !== "search_memory" && item !== "read_memory" && item !== "read_evidence") {
                throw new HookError("CONFIGURATION");
            }
            if (seen.has(item))
                throw new HookError("CONFIGURATION");
            seen.add(item);
            parsed.push(item);
        }
        tools = Object.freeze(parsed);
    }
    return Object.freeze({
        enabled,
        worldRef,
        hostPlatform,
        expectedHostAppVersion,
        expectedClientInfo,
        expectedLaunchProofSha256,
        launchProofEnvVar,
        launchSessionIdEnvVar,
        hostBridge: Object.freeze({
            origin: bridgeOrigin,
            tokenFile: bridgeTokenFile,
            path: bridgePath,
            timeoutMs: bridgeTimeoutMs,
        }),
        core: Object.freeze({
            origin: coreOrigin,
            tokenFile: coreTokenFile,
            timeoutMs: coreTimeoutMs,
        }),
        requestBudgetMs,
        tools,
    });
}
export function loadMcpReadConfig(filename) {
    return validateMcpReadConfig(configFile(filename));
}
//# sourceMappingURL=types.js.map