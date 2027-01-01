import { createHash } from "node:crypto";
import { strictJson } from "../v2-source/codex-history/protocol.js";
import { HostClientError } from "./errors.js";
import { HOST_VERSION, MAX_WIRE_BYTES, SOURCE_EXCLUSION_VERSION } from "./types.js";
function fail() {
    throw new Error("INVALID_WIRE");
}
const requireValue = (v) => {
    if (!v)
        fail();
};
const object = (v) => {
    if (v === null || typeof v !== "object" || Array.isArray(v))
        fail();
    return v;
};
const text = (v) => {
    requireValue(typeof v === "string");
};
const bool = (v) => {
    requireValue(typeof v === "boolean");
};
const integer = (v) => {
    requireValue(Number.isSafeInteger(v));
};
const positive = (v) => {
    integer(v);
    requireValue(v > 0);
};
const uuid = (v) => {
    text(v);
    requireValue(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v));
};
const digest = (v) => {
    text(v);
    requireValue(/^sha256:[0-9a-f]{64}$/.test(v));
};
const ref = (prefix) => (v) => {
    text(v);
    uuid(v.slice(prefix.length + 1));
    requireValue(v.startsWith(prefix + ":"));
};
const enumeration = (...values) => (v) => {
    requireValue(typeof v === "string" && values.includes(v));
};
const nullable = (check) => (v) => {
    if (v !== null)
        check(v);
};
const list = (check, max = 128) => (v) => {
    requireValue(Array.isArray(v) && v.length <= max);
    for (const item of v)
        check(item);
};
const shape = (fields) => (v) => {
    const record = object(v);
    requireValue(Object.keys(record).length === Object.keys(fields).length);
    for (const [key, check] of Object.entries(fields)) {
        requireValue(Object.hasOwn(record, key));
        check(record[key]);
    }
};
const timestamp = (v) => {
    text(v);
    requireValue(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/.test(v));
};
const coverage = enumeration("NO_KNOWN_GAP", "KNOWN_GAP", "SEARCH_INCOMPLETE", "DELIVERY_INSUFFICIENT", "NOT_EVALUATED");
const presentation = enumeration("FULL", "EXCERPT", "REFERENCE_ONLY", "NEEDS");
const bodyCoverage = enumeration("FULL", "LIGHT", "HEAVY", "NONE");
const receipt = shape({
    bundleRef: ref("bundle"),
    key: shape({ worldRef: text, sessionRef: text, targetTurnRef: text, inputVersion: digest }),
    requestDigest: digest,
    manifestDigest: digest,
    dependencyDigest: digest,
    createdAt: timestamp,
    expiresAt: timestamp,
});
const scope = { ownerRef: uuid, sessionHandleRef: uuid };
const boundedText = (bytes) => (v) => {
    text(v);
    const value = v;
    requireValue(value.length > 0 &&
        value.trim() === value &&
        !value.includes("\0") &&
        Buffer.byteLength(value, "utf8") <= bytes);
};
const sourceCursor = (v) => {
    boundedText(512)(v);
    requireValue(v !== "BEGIN");
};
const sourceExclusion = shape({
    sourceRef: text,
    sourceVersion: text,
    startCursor: nullable(sourceCursor),
    endCursor: sourceCursor,
});
const commandShapes = {
    REGISTER: shape({ clientEpochRef: uuid }),
    OPEN_SESSION: shape({ ownerRef: uuid, sessionRef: text }),
    RESET_SESSION: shape(scope),
    OBSERVE: shape({
        ...scope,
        sequence: integer,
        kind: enumeration("KNOWN", "TURN", "COMPACTING", "UNKNOWN", "CLOSED"),
        viewRef: nullable(uuid),
        turnRef: nullable(text),
    }),
    RETRIEVE: shape({
        ...scope,
        viewRef: uuid,
        turnRef: text,
        deadlineAt: text,
        remainingMs: integer,
        currentUserTurn: shape({ materialRef: text, text, truncated: bool }),
        contextPages: list(shape({
            pageRef: text,
            kind: enumeration("INITIAL", "DEFERRED"),
            messages: list(shape({
                materialRef: text,
                turnRef: text,
                role: enumeration("USER", "ASSISTANT"),
                text,
                truncated: bool,
                completed: bool,
            }), MAX_WIRE_BYTES),
            coverageBefore: enumeration("COMPLETE", "MORE_AVAILABLE", "UNKNOWN"),
        }), MAX_WIRE_BYTES),
        sourceExclusion: list(sourceExclusion, MAX_WIRE_BYTES),
        deliveredContributions: list(shape({
            revisionRef: text,
            bundleRef: text,
            itemRef: text,
            visibleProjection: text,
            projectionDigest: text,
            carryForwardProofRef: text,
        }), MAX_WIRE_BYTES),
    }),
    CANCEL_RETRIEVAL: shape({ ...scope, retrievalRequestRef: uuid }),
    MODEL: shape({
        ...scope,
        viewRef: uuid,
        observingTurnRef: text,
        hostEventRef: text,
        hostModelRequestRef: text,
        receipt,
        visibleDigest: digest,
    }),
    CARRY: shape({
        ...scope,
        viewRef: uuid,
        observingTurnRef: text,
        hostEventRef: text,
        retained: list(shape({ modelProofRef: text, itemRef: text, projectionDigest: text })),
    }),
    RECENT_TOPICS: shape(scope),
    CLOSE_OWNER: shape({ ownerRef: uuid }),
};
/** Reject coercion, accessors, toJSON, sparse arrays and non-JSON values before serialization. */
function copyJson(v, seen = new Set(), depth = 0) {
    if (depth > 64)
        fail();
    if (v === null || typeof v === "boolean")
        return v;
    if (typeof v === "string") {
        requireValue(Buffer.from(v, "utf8").toString("utf8") === v);
        return v;
    }
    if (typeof v === "number") {
        integer(v);
        return v;
    }
    if (typeof v !== "object" || !v || seen.has(v))
        fail();
    requireValue(Array.isArray(v) || [Object.prototype, null].includes(Object.getPrototypeOf(v)));
    seen.add(v);
    const array = Array.isArray(v);
    const result = array ? [] : Object.create(null);
    const keys = Reflect.ownKeys(v);
    if (array)
        requireValue(keys.length === v.length + 1);
    for (const key of keys) {
        if (array && key === "length")
            continue;
        requireValue(typeof key === "string");
        const d = Object.getOwnPropertyDescriptor(v, key);
        requireValue("value" in d && d.enumerable === true);
        if (array)
            requireValue(/^(0|[1-9]\d*)$/.test(key) && Number(key) < v.length);
        Object.defineProperty(result, key, {
            value: copyJson(d.value, seen, depth + 1),
            enumerable: true,
            writable: true,
            configurable: true,
        });
    }
    seen.delete(v);
    return result;
}
export function freezeSourceExclusion(input) {
    const value = object(copyJson(input));
    shape({
        contractVersion: enumeration(SOURCE_EXCLUSION_VERSION),
        ...scope,
        viewRef: uuid,
        turnRef: boundedText(128),
        sourceRef: ref("source"),
        sourceVersion: boundedText(128),
        firstLocator: boundedText(256),
        lastLocator: boundedText(256),
        firstTextDigest: digest,
        lastTextDigest: digest,
        ...(Object.hasOwn(value, "additionalWindows")
            ? {
                additionalWindows: list(shape({
                    firstLocator: boundedText(256),
                    firstTextDigest: digest,
                    lastLocator: boundedText(256),
                    lastTextDigest: digest,
                }), 7),
            }
            : {}),
        deadlineAt: timestamp,
    })(value);
    const bytes = Buffer.from(JSON.stringify(value), "utf8");
    if (bytes.length > 8192)
        throw new HostClientError("BODY_TOO_LARGE", "NOT_SENT");
    return {
        bytes,
        sourceRef: value.sourceRef,
        sourceVersion: value.sourceVersion,
        deadlineAt: value.deadlineAt,
    };
}
export function decodeSourceExclusion(bytes, httpStatus, expected) {
    requireValue(httpStatus === 200 && bytes.length <= 128 * 1024);
    const parsed = object(copyJson(strictJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes))));
    shape({
        contractVersion: enumeration(SOURCE_EXCLUSION_VERSION),
        sourceExclusion: list(sourceExclusion, 64),
    })(parsed);
    const ranges = parsed.sourceExclusion;
    const seen = new Set();
    for (const range of ranges) {
        const key = JSON.stringify([range.startCursor, range.endCursor]);
        requireValue(range.sourceRef === expected.sourceRef &&
            range.sourceVersion === expected.sourceVersion &&
            !seen.has(key) &&
            range.startCursor !== range.endCursor);
        seen.add(key);
    }
    return ranges;
}
export function freezeCommand(input) {
    try {
        const value = object(copyJson(input));
        shape({
            contractVersion: enumeration(HOST_VERSION),
            requestRef: uuid,
            operation: enumeration(...Object.keys(commandShapes)),
            payload: (v) => {
                if (value.operation === "RETRIEVE" &&
                    (Object.hasOwn(object(v), "turnMeta") ||
                        Object.hasOwn(object(v), "recoveredRevisions") ||
                        Object.hasOwn(object(v), "nativeRetainedBundles") ||
                        Object.hasOwn(object(v), "previousSegmentDeliveredRefs") ||
                        Object.hasOwn(object(v), "previousSegmentNativeRetainedBundles"))) {
                    const { turnMeta, recoveredRevisions, nativeRetainedBundles, previousSegmentDeliveredRefs, previousSegmentNativeRetainedBundles, ...original } = object(v);
                    const checkBundleList = (bundles) => {
                        list(shape({ bundleRef: ref("bundle"), visibleDigest: digest }), 64)(bundles);
                        const seen = new Set();
                        for (const entry of bundles) {
                            requireValue(!seen.has(entry.bundleRef));
                            seen.add(entry.bundleRef);
                        }
                    };
                    const checkRevisionList = (revisions) => {
                        list(ref("revision"), 128)(revisions);
                        requireValue(new Set(revisions).size === revisions.length);
                    };
                    if (turnMeta !== undefined) {
                        shape({
                            now: (value) => {
                                timestamp(value);
                                requireValue(Number.isFinite(Date.parse(value)));
                            },
                            nowSource: enumeration("NATIVE_SUBMIT", "HOST_RECEIVED"),
                            gapMinutes: nullable((value) => {
                                integer(value);
                                requireValue(value >= 0);
                            }),
                        })(turnMeta);
                    }
                    if (recoveredRevisions !== undefined)
                        list(ref("revision"), 128)(recoveredRevisions);
                    if (nativeRetainedBundles !== undefined)
                        checkBundleList(nativeRetainedBundles);
                    if (previousSegmentDeliveredRefs !== undefined)
                        checkRevisionList(previousSegmentDeliveredRefs);
                    if (previousSegmentNativeRetainedBundles !== undefined)
                        checkBundleList(previousSegmentNativeRetainedBundles);
                    commandShapes.RETRIEVE(original);
                    return;
                }
                commandShapes[value.operation](v);
            },
        })(value);
        const bytes = Buffer.from(JSON.stringify(value), "utf8");
        if (bytes.length > MAX_WIRE_BYTES)
            throw new HostClientError("BODY_TOO_LARGE", "NOT_SENT");
        return {
            requestRef: value.requestRef,
            operation: value.operation,
            bytes,
            ...(value.operation === "RETRIEVE"
                ? { targetTurnRef: object(value.payload).turnRef }
                : {}),
        };
    }
    catch (e) {
        if (e instanceof HostClientError)
            throw e;
        throw new HostClientError("INVALID_COMMAND", "NOT_SENT");
    }
}
const outcomes = [
    "READY",
    "NO_CONTRIBUTION",
    "CONTEXT_INSUFFICIENT",
    "TIMED_OUT",
    "CANCELLED",
    "TARGET_STALE",
    "FAILED",
    "UNAVAILABLE",
    "REQUEST_CONFLICT",
];
const reasons = [
    "BUNDLE_COMMITTED",
    "BUNDLE_INVALID",
    "BUNDLE_CONFLICT",
    "BUNDLE_NOT_REUSABLE",
    "BUNDLE_UNAVAILABLE",
    "NO_CONTRIBUTION",
    "CONTEXT_INSUFFICIENT",
    "DEADLINE",
    "CANCELLED",
    "TARGET_STALE",
    "INPUT_INVALID",
    "DELIVERY_INVALID",
    "DELIVERY_STALE",
    "DELIVERY_UNAVAILABLE",
    "TASK_INVALID",
    "WORKER_INVALID",
    "FACT_INVALID",
    "INSUFFICIENT_FACTS",
    "CAPACITY_INSUFFICIENT",
    "BUDGET_PLAN_INVALID",
    "WORKER_UNAVAILABLE",
    "REVALIDATION_UNAVAILABLE",
    "DEPENDENCY_CHANGED",
    "BUDGET_EXHAUSTED",
    "REQUEST_CONFLICT",
    "CLOSED",
];
const deliveries = [
    "RECORDED",
    "IDEMPOTENT_REPLAY",
    "MATCH",
    "INVALID",
    "CONFLICT",
    "STALE",
    "DEADLINE",
    "CANCELLED",
    "UNAVAILABLE",
];
const topics = [
    "COMPLETE",
    "PENDING",
    "APPLIED",
    "STOPPED",
    "EXPIRED",
    "NOT_DUE",
    "NO_HANDOFF",
    "HANDOFF_UNAVAILABLE",
    "NEEDS_REBASE",
    "NEEDS_FORMATION",
    "NOT_COMMITTED_AT_SNAPSHOT",
    "CONFLICT",
    "WORLD_MISMATCH",
    "INCOMPLETE",
    "UNAVAILABLE",
    "TIMED_OUT",
    "COMMIT_UNKNOWN",
];
const presentationsMatch = (v) => {
    requireValue(v.presentation === "FULL"
        ? v.coverage === "FULL"
        : v.presentation === "EXCERPT"
            ? v.coverage === "LIGHT" || v.coverage === "HEAVY"
            : v.coverage === "NONE");
};
const member = (v) => {
    shape({
        ordinal: integer,
        recordId: uuid,
        revisionId: uuid,
        bundleRef: ref("bundle"),
        itemRef: ref("item"),
        segmentDigest: digest,
        segmentBytes: positive,
        presentation,
        coverage: bodyCoverage,
        modelBasisProofRef: nullable(ref("delivery-proof")),
    })(v);
    const m = object(v);
    requireValue(m.segmentBytes <= 65536);
    presentationsMatch(m);
};
function delivery(v, operation) {
    const r = object(v);
    const success = r.status === "RECORDED" || r.status === "IDEMPOTENT_REPLAY";
    shape(success
        ? {
            status: enumeration(...deliveries),
            proofRef: ref("delivery-proof"),
            members: list(member),
        }
        : { status: enumeration(...deliveries) })(v);
    if (success) {
        const items = new Set(), revisions = new Set();
        r.members.forEach((m, i) => {
            requireValue(m.ordinal === i && !items.has(m.itemRef) && !revisions.has(m.revisionId));
            requireValue(operation === "MODEL" ? m.modelBasisProofRef === null : m.modelBasisProofRef !== null);
            items.add(m.itemRef);
            revisions.add(m.revisionId);
        });
    }
}
function deepFreeze(v) {
    if (v && typeof v === "object") {
        for (const child of Object.values(v))
            deepFreeze(child);
        Object.freeze(v);
    }
}
class Contribution {
    #bytes;
    constructor(bytes) {
        this.#bytes = Buffer.from(bytes);
        Object.freeze(this);
    }
    get byteLength() {
        return this.#bytes.length;
    }
    bytes() {
        return Uint8Array.from(this.#bytes);
    }
    toJSON() {
        return { byteLength: this.byteLength };
    }
}
const sha = (bytes) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const decodeUtf8 = (bytes) => {
    // A BOM is data here, never stripped into a valid JSON/header.
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
};
function retrieval(v) {
    const r = object(v);
    const base = {
        outcome: enumeration(...outcomes),
        reason: enumeration(...reasons),
        coverage: nullable(coverage),
    };
    if (r.outcome !== "READY") {
        shape(base)(r);
        return null;
    }
    shape({
        ...base,
        receipt,
        visibleDigest: digest,
        visibleBytes: positive,
        bodyBase64: text,
        segments: list(shape({
            kind: enumeration("MEMORY", "EVIDENCE"),
            itemRef: nullable(ref("item")),
            revisionRef: ref("revision"),
            byteOffset: integer,
            byteLength: positive,
            digest,
            presentation,
            coverage: bodyCoverage,
        })),
    })(r);
    coverage(r.coverage);
    const encoded = r.bodyBase64;
    requireValue(encoded.length > 0 && encoded.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(encoded));
    const bytes = Buffer.from(encoded, "base64");
    requireValue(bytes.toString("base64") === encoded &&
        bytes.length === r.visibleBytes &&
        sha(bytes) === r.visibleDigest);
    const header = /^N2 B[1-9][0-9]*\n/.exec(decodeUtf8(bytes));
    requireValue(header !== null);
    let offset = Buffer.byteLength(header[0], "utf8");
    const seenItems = new Set(), seenMemoryRevisions = new Set();
    const segments = r.segments;
    segments.forEach((s, i) => {
        presentationsMatch(s);
        requireValue(s.byteOffset === offset && s.byteLength <= 65536);
        requireValue(s.kind === "MEMORY" ? s.itemRef !== null && !seenItems.has(s.itemRef) : s.itemRef === null);
        // B2 omits anchorId: evidence may share a revision with memory or another evidence anchor.
        if (s.kind === "MEMORY") {
            requireValue(!seenMemoryRevisions.has(s.revisionRef));
            seenMemoryRevisions.add(s.revisionRef);
        }
        if (s.itemRef !== null)
            seenItems.add(s.itemRef);
        const end = offset + s.byteLength;
        requireValue(end <= bytes.length);
        const slice = bytes.subarray(offset, end);
        decodeUtf8(slice); // A character cannot straddle a declared segment boundary.
        requireValue(sha(slice) === s.digest);
        offset = end;
        if (i + 1 < segments.length)
            requireValue(bytes[offset++] === 10);
    });
    const suffix = bytes.subarray(offset);
    requireValue(suffix.length === 0 || suffix.equals(Buffer.from("\n?")));
    return new Contribution(bytes);
}
function result(value, op) {
    const r = object(value);
    switch (op) {
        case "REGISTER":
            shape({ ownerRef: uuid })(r);
            break;
        case "OPEN_SESSION":
        case "RESET_SESSION":
            shape({ sessionHandleRef: uuid })(r);
            break;
        case "CANCEL_RETRIEVAL":
        case "CLOSE_OWNER":
            shape({})(r);
            break;
        case "OBSERVE":
            shape({
                state: enumeration("KNOWN", "UNKNOWN", "COMPACTING", "CLOSED"),
                sequence: positive,
                viewRef: nullable(uuid),
                context: nullable(shape({
                    worldRef: text,
                    sessionRef: text,
                    observerRef: text,
                    observingTurnRef: text,
                    hostViewRef: text,
                })),
            })(r);
            requireValue(r.state === "KNOWN"
                ? r.viewRef !== null && r.context !== null
                : r.viewRef === null && r.context === null);
            break;
        case "RETRIEVE":
            return retrieval(r);
        case "MODEL":
        case "CARRY":
            delivery(r, op);
            break;
        case "RECENT_TOPICS":
            if (r.status !== "COMPLETE")
                shape({ status: enumeration(...topics) })(r);
            else {
                shape({
                    status: enumeration("COMPLETE"),
                    fingerprint: text,
                    entries: list(shape({ text, observedAt: timestamp, holdUntil: nullable(timestamp) }), 10),
                })(r);
                const entries = r.entries.map((item) => {
                    const { text, observedAt, holdUntil } = item;
                    requireValue(!!text?.trim() && Buffer.byteLength(text) <= 1024);
                    for (const at of [observedAt, holdUntil]) {
                        if (at !== null)
                            requireValue(!!at && at.endsWith("Z") && Number.isFinite(Date.parse(at)) &&
                                new Date(at).toISOString().slice(0, 19) === at.slice(0, 19));
                    }
                    return { holdUntil, observedAt, text };
                });
                const canonical = JSON.stringify(entries).replace(/(\\+)(u00[0-9a-f]{2})/g, (m, slash, code) => slash.length % 2 ? slash + "u" + code.slice(1).toUpperCase() : m);
                requireValue(r.fingerprint === createHash("sha256").update(canonical).digest("hex"));
            }
    }
    return null;
}
const errorCodes = {
    400: ["INVALID_BODY", "INVALID"],
    403: ["FORBIDDEN"],
    413: ["BODY_TOO_LARGE"],
    409: ["SCOPE", "STALE", "CONFLICT", "GAP", "UNKNOWN", "INVALID", "CARRY_MEMBER_UNKNOWN"],
    429: ["CAPACITY"],
    503: ["UNAVAILABLE", "CLOSED", "DEADLINE", "WAIT_TIMEOUT"],
};
export function decodeReply(bytes, httpStatus, expected) {
    try {
        requireValue(bytes.length > 0 && bytes.length <= MAX_WIRE_BYTES);
        const r = object(strictJson(decodeUtf8(bytes)));
        shape({
            contractVersion: enumeration(HOST_VERSION),
            requestRef: nullable(uuid),
            operation: nullable(enumeration(...Object.keys(commandShapes))),
            status: enumeration("OK", "ERROR"),
            code: text,
            result: () => { },
        })(r);
        const predecode = r.requestRef === null && r.operation === null;
        if (predecode) {
            requireValue(r.status === "ERROR" &&
                r.result === null &&
                ((httpStatus === 403 && r.code === "FORBIDDEN") ||
                    (httpStatus === 400 && r.code === "INVALID_BODY") ||
                    (httpStatus === 413 && r.code === "BODY_TOO_LARGE")));
        }
        else
            requireValue(r.requestRef === expected.requestRef && r.operation === expected.operation);
        let contribution = null;
        if (httpStatus === 200) {
            requireValue(!predecode && r.status === "OK");
            contribution = result(r.result, expected.operation);
            const value = object(r.result);
            if (expected.operation === "RETRIEVE" && value.outcome === "READY")
                requireValue(object(object(value.receipt).key).targetTurnRef === expected.targetTurnRef);
            const codes = expected.operation === "RETRIEVE"
                ? [value.outcome]
                : expected.operation === "MODEL" ||
                    expected.operation === "CARRY" ||
                    expected.operation === "RECENT_TOPICS"
                    ? [value.status]
                    : expected.operation === "CANCEL_RETRIEVAL"
                        ? ["CANCELLED"]
                        : expected.operation === "OBSERVE"
                            ? ["APPLIED", "REPLAY"]
                            : ["APPLIED"];
            requireValue(codes.includes(r.code));
            if (expected.operation === "MODEL" || expected.operation === "CARRY")
                requireValue(!["CONFLICT", "STALE", "UNAVAILABLE", "INVALID"].includes(value.status));
        }
        else {
            requireValue(r.status === "ERROR" && (errorCodes[httpStatus]?.includes(r.code) ?? false));
            if (r.result !== null) {
                requireValue(expected.operation === "MODEL" || expected.operation === "CARRY");
                delivery(r.result, expected.operation);
                const status = object(r.result).status;
                requireValue(status === r.code &&
                    ((httpStatus === 409 && (status === "CONFLICT" || status === "STALE")) ||
                        (httpStatus === 400 && status === "INVALID") ||
                        (httpStatus === 503 && status === "UNAVAILABLE")));
            }
        }
        deepFreeze(r);
        return Object.freeze({ ...r, httpStatus, contribution });
    }
    catch {
        throw new HostClientError("RESPONSE_INVALID", "UNKNOWN");
    }
}
//# sourceMappingURL=codec.js.map