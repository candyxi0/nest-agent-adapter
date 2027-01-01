/** A0 synthetic facts only. No Core contracts, host acceptance or credential loading. */
import { createHash } from "node:crypto";
export function object(value) {
    if (!value || typeof value !== "object" || Array.isArray(value))
        throw new Error("OBJECT_REQUIRED");
    return value;
}
export function text(value) {
    if (typeof value !== "string" || !value.length || value.includes("\0"))
        throw new Error("TEXT_REQUIRED");
    // Buffer's replacement of lone UTF-16 surrogates must not silently change claimed bytes.
    if (Buffer.from(value, "utf8").toString("utf8") !== value)
        throw new Error("UTF8_REQUIRED");
    return value;
}
export const digest = (value) => createHash("sha256").update(value).digest("hex");
export function wireHookEvent(event) {
    if (event === "SessionStart")
        return "sessionStart";
    if (event === "UserPromptSubmit")
        return "userPromptSubmit";
    return null;
}
export const sameTarget = (a, b) => a.sessionId === b.sessionId && a.turnId === b.turnId && a.viewId === b.viewId;
export function target(value) {
    const v = object(value);
    const t = { sessionId: text(v.sessionId), turnId: text(v.turnId), viewId: text(v.viewId) };
    if (![t.sessionId, t.turnId, t.viewId].every((s) => /^synthetic-[a-z0-9-]{1,80}$/.test(s)))
        throw new Error("SYNTHETIC_TARGET_REQUIRED");
    return t;
}
export function manifest(value) {
    const v = object(value);
    if (v.format !== "nest.host-probe.a0.v1" ||
        !["DRAFT_UNAUTHORIZED", "OFFLINE_SYNTHETIC"].includes(String(v.mode)))
        throw new Error("MANIFEST_INVALID");
    if (typeof v.enabled !== "boolean" || !Array.isArray(v.targets) || !Array.isArray(v.events))
        throw new Error("MANIFEST_INVALID");
    const number = (key, max) => {
        const n = v[key];
        if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1 || n > max)
            throw new Error("MANIFEST_BOUND_INVALID");
        return n;
    };
    const result = {
        format: "nest.host-probe.a0.v1",
        mode: v.mode,
        enabled: v.enabled,
        targets: v.targets.map(target),
        events: v.events.map(text),
        maxInputBytes: number("maxInputBytes", 1_048_576),
        maxContextBytes: number("maxContextBytes", 65_536),
        timeoutMs: number("timeoutMs", 5000),
        maxRequests: number("maxRequests", 32),
    };
    if (result.targets.length > 16 ||
        result.events.some((e) => !["SessionStart", "UserPromptSubmit"].includes(e)))
        throw new Error("MANIFEST_SCOPE_INVALID");
    return result;
}
export function allowed(m, t, event) {
    return (m.enabled &&
        m.mode === "OFFLINE_SYNTHETIC" &&
        m.events.includes(event) &&
        m.targets.some((a) => sameTarget(a, t)));
}
export function parseJson(raw, maximum) {
    if (!raw.length || raw.length > maximum)
        throw new Error("INPUT_BYTES_INVALID");
    const decoded = raw.toString("utf8");
    if (!Buffer.from(decoded, "utf8").equals(raw))
        throw new Error("UTF8_REQUIRED");
    return JSON.parse(decoded);
}
//# sourceMappingURL=types.js.map