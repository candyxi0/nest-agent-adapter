import { timingSafeEqual } from "node:crypto";
import { basename } from "node:path";
import { McpReadError, sha256Hex } from "./types.js";
function isPlainObject(value) {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}
/**
 * Structural deep equality independent of JSON key order.
 * Matches Account 3 FR-05-P review finding (reordered keys with identical values remain valid;
 * any missing, added, or modified key/value fails).
 */
export function deepStructEqual(a, b) {
    if (Object.is(a, b))
        return true;
    if (a === null || b === null || typeof a !== typeof b)
        return false;
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
            return false;
        for (let i = 0; i < a.length; i++) {
            if (!deepStructEqual(a[i], b[i]))
                return false;
        }
        return true;
    }
    if (isPlainObject(a) && isPlainObject(b)) {
        const keysA = Object.keys(a).sort();
        const keysB = Object.keys(b).sort();
        if (keysA.length !== keysB.length)
            return false;
        for (let i = 0; i < keysA.length; i++) {
            if (keysA[i] !== keysB[i])
                return false;
            if (!deepStructEqual(a[keysA[i]], b[keysB[i]]))
                return false;
        }
        return true;
    }
    return false;
}
function nonEmptyTrimmedId(value) {
    if (typeof value !== "string")
        return null;
    if (!value.length || value !== value.trim() || value.length > 512)
        return null;
    if (/[\u0000-\u001f\u007f]/.test(value))
        return null;
    return value;
}
/** Verify the private per-launch channel proof via constant-time digest comparison. */
export function verifyLaunchProof(config, offeredProof) {
    if (typeof offeredProof !== "string" || offeredProof.length < 32 || offeredProof.length > 256) {
        throw new McpReadError("UNAUTHORIZED", "Trusted channel proof is missing or invalid.");
    }
    const actualDigest = Buffer.from(sha256Hex(offeredProof), "ascii");
    const expectedDigest = Buffer.from(config.expectedLaunchProofSha256, "ascii");
    if (actualDigest.length !== expectedDigest.length || !timingSafeEqual(actualDigest, expectedDigest)) {
        throw new McpReadError("UNAUTHORIZED", "Trusted channel proof verification failed.");
    }
}
/** Exact match of MCP clientInfo.name and clientInfo.version (never prefix match). */
export function verifyHandshakeClientInfo(config, handshake) {
    if (!handshake || !handshake.clientInfo) {
        throw new McpReadError("UNAUTHORIZED", "MCP client handshake information is missing.");
    }
    const { name, version } = handshake.clientInfo;
    if (typeof name !== "string" ||
        typeof version !== "string" ||
        name !== config.expectedClientInfo.name ||
        version !== config.expectedClientInfo.version) {
        throw new McpReadError("UNAUTHORIZED", "Unsupported or unverified MCP client.");
    }
}
function parseCodexTurnMetadata(raw) {
    if (isPlainObject(raw))
        return raw;
    if (typeof raw === "string") {
        try {
            const parsed = JSON.parse(raw);
            return isPlainObject(parsed) ? parsed : null;
        }
        catch {
            return null;
        }
    }
    return null;
}
function extractCodexWindowThread(windowId) {
    const lastColon = windowId.lastIndexOf(":");
    if (lastColon <= 0 || lastColon === windowId.length - 1)
        return null;
    const suffix = windowId.slice(lastColon + 1);
    if (!/^(?:0|[1-9][0-9]*)$/.test(suffix))
        return null;
    return nonEmptyTrimmedId(windowId.slice(0, lastColon));
}
function verifyCodexMeta(config, meta) {
    const threadId = nonEmptyTrimmedId(meta.threadId);
    const sessionId = nonEmptyTrimmedId(meta.sessionId);
    const windowId = nonEmptyTrimmedId(meta.windowId);
    const turnMeta = parseCodexTurnMetadata(meta["x-codex-turn-metadata"]);
    if (!threadId || !sessionId || !windowId || !turnMeta) {
        throw new McpReadError("FORBIDDEN", "Incomplete Codex host room metadata.");
    }
    const windowThread = extractCodexWindowThread(windowId);
    const turnThreadId = nonEmptyTrimmedId(turnMeta.thread_id);
    const turnSessionId = nonEmptyTrimmedId(turnMeta.session_id);
    const codexVersion = nonEmptyTrimmedId(turnMeta.codex_version);
    // Application version is verified separately from MCP clientInfo.version.
    if (!codexVersion || codexVersion !== config.expectedHostAppVersion) {
        throw new McpReadError("FORBIDDEN", "Unverified Codex host application version.");
    }
    if (!windowThread ||
        !turnThreadId ||
        !turnSessionId ||
        threadId !== sessionId ||
        threadId !== windowThread ||
        threadId !== turnThreadId ||
        threadId !== turnSessionId) {
        throw new McpReadError("FORBIDDEN", "Conflicting Codex host room metadata.");
    }
    // Forked threads carry their own threadId; never substitute forked_from_thread_id.
    return Object.freeze({
        platform: "CODEX",
        externalRef: threadId,
        hostAppVersion: codexVersion,
    });
}
function isValidWorkspacePathList(value) {
    if (!Array.isArray(value))
        return false;
    for (const item of value) {
        if (!nonEmptyTrimmedId(item))
            return false;
    }
    return true;
}
function verifyAntigravityMeta(config, meta) {
    const conversationId = nonEmptyTrimmedId(meta["antigravity.google/conversation_id"]);
    const rootConversationId = nonEmptyTrimmedId(meta["antigravity.google/root_conversation_id"]);
    if (!conversationId || !rootConversationId) {
        throw new McpReadError("FORBIDDEN", "Incomplete Antigravity host room metadata.");
    }
    // Top-level room only: parent_conversation_id MUST be absent.
    if (Object.hasOwn(meta, "antigravity.google/parent_conversation_id")) {
        throw new McpReadError("FORBIDDEN", "Derived or subagent Antigravity room is not allowed.");
    }
    // Workspace metadata is validated for well-formedness when present, but NEVER used to
    // identify or authorize rooms. Room identity is strictly conversation_id on top-level rooms.
    if (Object.hasOwn(meta, "antigravity.google/workspace_paths") &&
        !isValidWorkspacePathList(meta["antigravity.google/workspace_paths"])) {
        throw new McpReadError("FORBIDDEN", "Invalid Antigravity workspace_paths metadata.");
    }
    if (Object.hasOwn(meta, "antigravity.google/root_workspace_paths") &&
        !isValidWorkspacePathList(meta["antigravity.google/root_workspace_paths"])) {
        throw new McpReadError("FORBIDDEN", "Invalid Antigravity root_workspace_paths metadata.");
    }
    if (conversationId !== rootConversationId) {
        throw new McpReadError("FORBIDDEN", "Conflicting Antigravity top-level room metadata.");
    }
    if (Object.hasOwn(meta, "antigravity.google/artifacts_dir")) {
        const artifactsDir = nonEmptyTrimmedId(meta["antigravity.google/artifacts_dir"]);
        if (!artifactsDir) {
            throw new McpReadError("FORBIDDEN", "Invalid Antigravity artifacts directory metadata.");
        }
        const normalized = artifactsDir.replace(/[/\\]+$/u, "");
        const tail = basename(normalized.replace(/\\/gu, "/"));
        if (tail !== conversationId) {
            throw new McpReadError("FORBIDDEN", "Antigravity artifacts directory does not match room.");
        }
    }
    return Object.freeze({
        platform: "ANTIGRAVITY",
        externalRef: conversationId,
        hostAppVersion: config.expectedHostAppVersion,
    });
}
/**
 * Per-call identity verification. Never caches "current room" across requests.
 * Requires wire-level params._meta and SDK extra._meta to be structurally identical.
 */
export function verifyCallRoomIdentity(config, handshake, offeredLaunchProof, wireMeta, sdkMeta) {
    verifyLaunchProof(config, offeredLaunchProof);
    verifyHandshakeClientInfo(config, handshake);
    if (!isPlainObject(wireMeta) || !isPlainObject(sdkMeta)) {
        throw new McpReadError("FORBIDDEN", "Host call metadata is missing.");
    }
    if (!deepStructEqual(wireMeta, sdkMeta)) {
        throw new McpReadError("FORBIDDEN", "Wire and SDK host metadata mismatch.");
    }
    return config.hostPlatform === "CODEX"
        ? verifyCodexMeta(config, sdkMeta)
        : verifyAntigravityMeta(config, sdkMeta);
}
//# sourceMappingURL=host-identity.js.map