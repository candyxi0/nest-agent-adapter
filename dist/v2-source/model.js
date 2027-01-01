import { randomUUID } from "node:crypto";
import { digest, object, text } from "../v2-host-probe/types.js";
export { digest, object, text };
export const MAX_BYTES = 8 * 1024 * 1024;
export const MAX_UNITS = 4096;
export const RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export class Stop extends Error {
    code;
    constructor(code) {
        super(code);
        this.code = code;
    }
}
export const uuid = () => randomUUID();
export const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export function fields(v, names) {
    const o = object(v);
    if (Object.keys(o).length !== names.length || names.some((n) => !Object.hasOwn(o, n)))
        throw new Stop("INVALID_PROTOCOL");
    return o;
}
export function integer(v, min = 0) {
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min)
        throw new Stop("INVALID_PROTOCOL");
    return v;
}
export function next(v) {
    if (!Number.isSafeInteger(v + 1))
        throw new Stop("SAFE_INTEGER_EXHAUSTED");
    return v + 1;
}
export function id(v) {
    const s = text(v);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(s))
        throw new Stop("INVALID_PROTOCOL");
    return s;
}
export function timestamp(v) {
    const s = text(v);
    if (!/^(?:\d{4}|[+-]\d{6})-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d{1,9})?)?(?:Z|[+-]\d\d:\d\d)$/.test(s) ||
        !Number.isFinite(Date.parse(s)))
        throw new Stop("INVALID_PROTOCOL");
    return s; // Keep the server's original offset and microseconds.
}
export function scope(v) {
    const s = fields(v, ["worldRef", "sourceId", "sourceRef", "sourceVersion", "threadId"]);
    const result = {
        worldRef: text(s.worldRef),
        sourceId: id(s.sourceId),
        sourceRef: text(s.sourceRef),
        sourceVersion: text(s.sourceVersion),
        threadId: text(s.threadId),
    };
    if (!/^source:[0-9a-f-]{36}$/.test(result.sourceRef) ||
        result.sourceVersion.startsWith("revision:"))
        throw new Stop("SCOPE_MISMATCH");
    id(result.sourceRef.slice(7));
    if (Buffer.byteLength(result.worldRef) > 256 ||
        Buffer.byteLength(result.sourceRef) > 512 ||
        Buffer.byteLength(result.sourceVersion) > 128 ||
        !result.worldRef.trim() ||
        !result.sourceVersion.trim())
        throw new Stop("SCOPE_MISMATCH");
    return result;
}
export function boundary(v, version) {
    if (v === null)
        return null;
    const b = fields(v, ["sequence", "cursor", "sourceVersion"]);
    if (b.sourceVersion !== version)
        throw new Stop("SCOPE_MISMATCH");
    return { sequence: integer(b.sequence, 1), cursor: text(b.cursor), sourceVersion: version };
}
export function binding(v) {
    const b = fields(v, ["kind", "reference", "version", "expiresAt"]);
    if (b.kind !== "BOUNDED_SNAPSHOT")
        throw new Stop("INVALID_PROTOCOL");
    return {
        kind: b.kind,
        reference: text(b.reference),
        version: text(b.version),
        expiresAt: timestamp(b.expiresAt),
    };
}
export function fingerprint(m) {
    return digest(JSON.stringify([m.locator, digest(m.exactText), m.metadata]));
}
export function wireUnit(u, m) {
    return {
        sequence: u.sequence,
        cursor: u.cursor,
        locator: u.locator,
        exactText: m.exactText,
        metadata: u.metadata,
        obtainedAt: u.obtainedAt,
    };
}
export function body(p, materials) {
    return JSON.stringify({
        captureId: p.captureId,
        notificationSequence: p.notificationSequence,
        fromExclusive: p.fromExclusive === null
            ? null
            : { sequence: p.fromExclusive.sequence, cursor: p.fromExclusive.cursor },
        readBinding: {
            reference: p.readBinding.reference,
            version: p.readBinding.version,
            expiresAt: p.readBinding.expiresAt,
        },
        obtainedAt: p.obtainedAt,
        expiresAt: p.expiresAt,
        units: p.units.map((u, i) => wireUnit(u, materials[i])),
    });
}
export function fresh(s) {
    return {
        format: "nest.codex-source.v1",
        scope: s,
        notificationSequence: 0,
        acceptedThrough: null,
        lastReceipt: null,
        scan: {
            turnCursor: null,
            relocating: false,
            anchorPassed: false,
            anchor: null,
            active: null,
            observed: [],
        },
        prepared: null,
        recovery: null,
    };
}
//# sourceMappingURL=model.js.map