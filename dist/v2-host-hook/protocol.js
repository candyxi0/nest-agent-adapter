import { createHash } from "node:crypto";
import { strictJson } from "../v2-source/codex-history/protocol.js";
export const LOCAL_VERSION = "nest.host-hook.local.v1";
export const MAX_LOCAL_BYTES = 524288;
export const MAX_CONTEXT_BYTES = 8192;
export class HookError extends Error {
    code;
    constructor(code) {
        super("NEST_HOOK_" + code);
        this.code = code;
        this.name = "HookError";
    }
    toJSON() {
        return { code: this.code };
    }
}
export const bad = () => {
    throw new HookError("INVALID");
};
export function record(v) {
    if (!v || typeof v !== "object" || Array.isArray(v))
        return bad();
    return v;
}
export function text(v, max) {
    if (typeof v !== "string" ||
        !v.length ||
        v.includes("\0") ||
        Buffer.from(v).toString("utf8") !== v ||
        [...v].length > max)
        return bad();
    return v;
}
export const sha = (v) => "sha256:" + createHash("sha256").update(v).digest("hex");
export const reference = (prefix, ...values) => prefix + ":" + sha(JSON.stringify(values)).slice(7);
export const turnReference = (thread, turn) => reference("turn", thread, turn);
export function decode(bytes) {
    if (!bytes.length || bytes.length > MAX_LOCAL_BYTES)
        return bad();
    try {
        return strictJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
    }
    catch {
        return bad();
    }
}
const identityFields = [
    "model",
    "model_provider",
    "caller",
    "agent_id",
    "agent_type",
    "is_subagent",
    "parent_thread_id",
];
/** Preserve only paired public observations. Unknown caller shapes cannot witness the main model. */
export function modelIdentity(value) {
    if (value === undefined)
        return {};
    if (!value || typeof value !== "object" || Array.isArray(value))
        return null;
    const raw = value, copy = {};
    if (Object.keys(raw).some((key) => !identityFields.includes(key)))
        return null;
    try {
        for (const field of identityFields)
            if (Object.hasOwn(raw, field)) {
                const entry = raw[field];
                if (entry === null)
                    copy[field] = null;
                else if (field === "is_subagent") {
                    if (typeof entry !== "boolean")
                        return null;
                    copy[field] = entry;
                }
                else
                    copy[field] = text(entry, 160);
            }
    }
    catch {
        return null;
    }
    if (copy.is_subagent === true || copy.agent_id != null || copy.parent_thread_id != null)
        return null;
    if (copy.caller != null && copy.caller !== "main")
        return null;
    if (copy.agent_type != null && copy.agent_type !== "main")
        return null;
    return copy;
}
function nativeIdentity(value) {
    const fields = {};
    for (const field of identityFields)
        if (Object.hasOwn(value, field))
            fields[field] = value[field];
    return modelIdentity(fields);
}
/** Native request references are optional facts. They are never generated or reused across attempts. */
export function modelRequestIdentity(value) {
    if (value === undefined)
        return {};
    if (!value || typeof value !== "object" || Array.isArray(value))
        return null;
    const raw = value, copy = {};
    if (Object.keys(raw).some((key) => key !== "request_id" && key !== "model_request_id"))
        return null;
    try {
        for (const field of ["request_id", "model_request_id"])
            if (Object.hasOwn(raw, field))
                copy[field] = text(raw[field], 160);
    }
    catch {
        return null;
    }
    return copy;
}
function nativeRequestIdentity(value) {
    const fields = {};
    for (const field of ["request_id", "model_request_id"])
        if (Object.hasOwn(value, field))
            fields[field] = value[field];
    return modelRequestIdentity(fields);
}
function nativeOutcome(value) {
    if (!Object.hasOwn(value, "error"))
        return "unknown";
    if (value.status === "completed" && value.error === null)
        return "completed";
    if (value.status === "failed") {
        // error is a nullable diagnostic. An explicit failed status does not need a nonempty message.
        if (value.error === null)
            return "failed";
        try {
            if (typeof value.error === "string" &&
                value.error.length <= 4096 &&
                Buffer.from(value.error).toString("utf8") === value.error &&
                !value.error.includes("\0"))
                return "failed";
        }
        catch {
            /* Unknown error shape cannot end a retryable attempt. */
        }
        return "unknown";
    }
    return value.status === "cancelled" ? "cancelled" : "unknown";
}
/** Keep paired model/caller observations and classify status/error without forwarding error text. */
export function nativeEvent(value) {
    const v = record(value), threadId = text(v.session_id, 160);
    if (v.hook_event_name === "SessionStart") {
        if (v.source !== "compact")
            return bad();
        return { kind: "SessionStart", threadId, compact: true };
    }
    const turnId = text(v.turn_id, 160);
    if (v.hook_event_name === "UserPromptSubmit")
        return {
            kind: v.hook_event_name,
            threadId,
            turnId,
            prompt: text(v.prompt, 65536),
            ...(v.truncated ||
                v.prompt_truncated ||
                (Array.isArray(v.truncated_fields) && v.truncated_fields.includes("prompt"))
                ? { truncated: true }
                : {}),
        };
    if (v.hook_event_name === "PreModelRequest") {
        if (Object.hasOwn(v, "kind") && v.kind !== "sampling")
            return bad();
        return {
            kind: v.hook_event_name,
            threadId,
            turnId,
            identity: nativeIdentity(v),
            requestIdentity: nativeRequestIdentity(v),
        };
    }
    if (v.hook_event_name === "PostModelRequest") {
        if (Object.hasOwn(v, "kind") && v.kind !== "sampling")
            return bad();
        const outcome = nativeOutcome(v);
        return {
            kind: v.hook_event_name,
            threadId,
            turnId,
            completed: outcome === "completed",
            outcome,
            identity: nativeIdentity(v),
            requestIdentity: nativeRequestIdentity(v),
        };
    }
    return bad();
}
export function localRequest(value) {
    const v = record(value);
    if (v.version !== LOCAL_VERSION ||
        typeof v.deadlineAt !== "number" ||
        !Number.isSafeInteger(v.deadlineAt))
        return bad();
    const callRef = text(v.callRef, 64);
    if (!/^[0-9a-f-]{36}$/.test(callRef))
        return bad();
    if (v.kind === "EVENT") {
        const e = record(v.event), kind = e.kind, threadId = text(e.threadId, 160);
        if (kind === "SessionStart" && e.compact === true)
            return {
                version: LOCAL_VERSION,
                kind: "EVENT",
                callRef,
                deadlineAt: v.deadlineAt,
                event: { kind, threadId, compact: true },
            };
        const turnId = text(e.turnId, 160);
        if (kind === "UserPromptSubmit")
            return {
                version: LOCAL_VERSION,
                kind: "EVENT",
                callRef,
                deadlineAt: v.deadlineAt,
                event: {
                    kind,
                    threadId,
                    turnId,
                    prompt: text(e.prompt, 65536),
                    ...(e.truncated ? { truncated: true } : {}),
                },
            };
        if (kind === "PreModelRequest")
            return {
                version: LOCAL_VERSION,
                kind: "EVENT",
                callRef,
                deadlineAt: v.deadlineAt,
                event: {
                    kind,
                    threadId,
                    turnId,
                    identity: modelIdentity(e.identity),
                    requestIdentity: modelRequestIdentity(e.requestIdentity),
                },
            };
        if (kind === "PostModelRequest" && typeof e.completed === "boolean") {
            // Old false did not record why generation ended. It must never become a retry permission.
            let outcome = e.completed ? "completed" : "unknown";
            if (Object.hasOwn(e, "outcome"))
                outcome =
                    ["completed", "failed", "cancelled", "unknown"].includes(String(e.outcome)) &&
                        e.completed === (e.outcome === "completed")
                        ? e.outcome
                        : "unknown";
            return {
                version: LOCAL_VERSION,
                kind: "EVENT",
                callRef,
                deadlineAt: v.deadlineAt,
                event: {
                    kind,
                    threadId,
                    turnId,
                    completed: outcome === "completed",
                    outcome,
                    identity: modelIdentity(e.identity),
                    requestIdentity: modelRequestIdentity(e.requestIdentity),
                },
            };
        }
        return bad();
    }
    if ((v.kind !== "WRITE_ACK" && v.kind !== "WRITE_BEGIN") ||
        !Number.isSafeInteger(v.byteLength) ||
        v.byteLength < 1 ||
        v.byteLength > MAX_CONTEXT_BYTES)
        return bad();
    return {
        version: LOCAL_VERSION,
        kind: v.kind,
        callRef,
        deadlineAt: v.deadlineAt,
        handoffRef: text(v.handoffRef, 64),
        threadId: text(v.threadId, 160),
        turnId: text(v.turnId, 160),
        viewRef: text(v.viewRef, 64),
        digest: text(v.digest, 80),
        byteLength: v.byteLength,
    };
}
export const emptyReply = (callRef) => ({
    version: LOCAL_VERSION,
    callRef,
    status: "EMPTY",
});
//# sourceMappingURL=protocol.js.map