import { readFile, lstat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import http from "node:http";
import { Stop, binding, boundary, equal, fields, id, integer, text, timestamp, } from "./model.js";
function key(v, scope) {
    const k = fields(v, ["sourceId", "worldRef", "sourceRef", "sourceVersion"]);
    const result = {
        sourceId: text(k.sourceId),
        worldRef: text(k.worldRef),
        sourceRef: text(k.sourceRef),
        sourceVersion: text(k.sourceVersion),
    };
    if (result.sourceId !== scope.sourceId ||
        result.worldRef !== scope.worldRef ||
        result.sourceRef !== scope.sourceRef ||
        result.sourceVersion !== scope.sourceVersion)
        throw new Stop("SCOPE_MISMATCH");
    return result;
}
export function parseReceipt(v, scope) {
    const r = fields(v, [
        "captureId",
        "requestDigest",
        "key",
        "notificationSequence",
        "toInclusive",
        "readBinding",
        "acceptedAt",
        "advanceResult",
    ]);
    const a = fields(r.advanceResult, ["outcome", "pendingTaskId", "readyAt"]);
    if (!["CREATED", "MERGED", "HEARTBEAT_NOOP", "EXACT_REPLAY"].includes(String(a.outcome)))
        throw new Stop("INVALID_PROTOCOL");
    if ((a.pendingTaskId === null) !== (a.readyAt === null))
        throw new Stop("INVALID_PROTOCOL");
    const end = boundary(r.toInclusive, scope.sourceVersion);
    if (end === null || !/^sha256:[0-9a-f]{64}$/.test(text(r.requestDigest)))
        throw new Stop("INVALID_PROTOCOL");
    return {
        captureId: id(r.captureId),
        requestDigest: text(r.requestDigest),
        key: key(r.key, scope),
        notificationSequence: integer(r.notificationSequence, 1),
        toInclusive: end,
        readBinding: binding(r.readBinding),
        acceptedAt: timestamp(r.acceptedAt),
        advanceResult: {
            outcome: text(a.outcome),
            pendingTaskId: a.pendingTaskId === null ? null : id(a.pendingTaskId),
            readyAt: a.readyAt === null ? null : timestamp(a.readyAt),
        },
    };
}
export function matchReceipt(r, p, s) {
    const last = p.units.at(-1);
    if (r.captureId !== p.captureId ||
        r.notificationSequence !== p.notificationSequence ||
        !equal(r.toInclusive, {
            sequence: last.sequence,
            cursor: last.cursor,
            sourceVersion: s.sourceVersion,
        }) ||
        !equal(r.readBinding, p.readBinding))
        throw new Stop("RECEIPT_MISMATCH");
}
/** Owns each short HTTP exchange; owns neither the host connection nor the Core. */
export class CoreClient {
    tokenFile;
    scope;
    origin;
    route;
    constructor(origin, tokenFile, scope) {
        this.tokenFile = tokenFile;
        this.scope = scope;
        this.origin = new URL(origin);
        if (this.origin.protocol !== "http:" ||
            this.origin.hostname !== "127.0.0.1" ||
            !this.origin.port ||
            this.origin.username ||
            this.origin.password ||
            this.origin.pathname !== "/" ||
            this.origin.search ||
            this.origin.hash ||
            !isAbsolute(tokenFile))
            throw new Stop("SCOPE_MISMATCH");
        this.route = "/internal/v2/source-captures/" + scope.sourceId;
    }
    async request(suffix, budget, body) {
        return budget.run(async (signal) => {
            let token;
            try {
                const stat = await lstat(this.tokenFile);
                if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 66)
                    throw new Stop("AUTH_FAILED");
                token = (await readFile(this.tokenFile, "utf8")).trimEnd();
            }
            catch {
                throw new Stop("AUTH_FAILED");
            }
            if (!/^[a-f0-9]{64}$/.test(token))
                throw new Stop("AUTH_FAILED");
            return new Promise((resolve, reject) => {
                const request = http.request({
                    protocol: "http:",
                    hostname: "127.0.0.1",
                    port: this.origin.port,
                    path: this.route + suffix,
                    method: body === undefined ? "GET" : "POST",
                    agent: false,
                    signal,
                    headers: {
                        Authorization: "Bearer " + token,
                        Accept: "application/json",
                        ...(body === undefined
                            ? {}
                            : {
                                "Content-Type": "application/json",
                                "Content-Length": Buffer.byteLength(body),
                            }),
                    },
                }, (response) => {
                    const chunks = [];
                    let size = 0;
                    response.on("data", (chunk) => {
                        size += chunk.length;
                        if (size > 256 * 1024) {
                            response.destroy();
                            reject(new Stop("INVALID_PROTOCOL"));
                        }
                        else
                            chunks.push(chunk);
                    });
                    response.on("error", () => reject(new Stop("CORE_UNAVAILABLE")));
                    response.on("end", () => {
                        try {
                            if (response.statusCode === 403)
                                throw new Stop("AUTH_FAILED");
                            // A redirect never causes another request or forwards the token.
                            if (!response.statusCode ||
                                (response.statusCode >= 300 && response.statusCode < 400))
                                throw new Stop("INVALID_PROTOCOL");
                            const bytes = Buffer.concat(chunks), decoded = bytes.toString("utf8");
                            if (!Buffer.from(decoded).equals(bytes) ||
                                !String(response.headers["content-type"]).startsWith("application/json"))
                                throw new Stop("INVALID_PROTOCOL");
                            resolve({ status: response.statusCode, value: JSON.parse(decoded) });
                        }
                        catch (e) {
                            reject(e instanceof Stop ? e : new Stop("INVALID_PROTOCOL"));
                        }
                    });
                });
                request.on("error", () => reject(signal.aborted ? signal.reason : new Stop("CORE_UNAVAILABLE")));
                request.end(body);
            });
        });
    }
    async state(budget) {
        const { status, value } = await this.request("/state", budget);
        if (status !== 200) {
            const r = fields(value, ["status"]);
            if (status === 404 && r.status === "NOT_REGISTERED")
                throw new Stop("NOT_REGISTERED");
            if (status === 409 && r.status === "CONFLICT")
                throw new Stop("CORE_CONFLICT");
            if (status === 503 && r.status === "UNAVAILABLE")
                throw new Stop("CORE_UNAVAILABLE");
            throw new Stop("INVALID_PROTOCOL");
        }
        const r = fields(value, [
            "status",
            "key",
            "notificationSequence",
            "acceptedThrough",
            "pending",
        ]);
        if (r.status !== "READY")
            throw new Stop("INVALID_PROTOCOL");
        const count = integer(r.notificationSequence), end = boundary(r.acceptedThrough, this.scope.sourceVersion);
        if ((count === 0) !== (end === null))
            throw new Stop("INVALID_PROTOCOL");
        let pending = null;
        if (r.pending !== null) {
            const p = fields(r.pending, ["taskId", "fromExclusive", "toInclusive", "readBinding"]);
            const to = boundary(p.toInclusive, this.scope.sourceVersion), from = boundary(p.fromExclusive, this.scope.sourceVersion);
            if (to === null || !equal(to, end) || (from?.sequence ?? 0) >= to.sequence)
                throw new Stop("INVALID_PROTOCOL");
            pending = {
                taskId: id(p.taskId),
                fromExclusive: from,
                toInclusive: to,
                readBinding: binding(p.readBinding),
            };
        }
        return {
            key: key(r.key, this.scope),
            notificationSequence: count,
            acceptedThrough: end,
            pending,
        };
    }
    async receipt(captureId, budget) {
        id(captureId);
        return this.lookup("/receipts/" + captureId, budget);
    }
    async latest(budget) {
        return this.lookup("/latest", budget);
    }
    async lookup(suffix, budget) {
        const { status, value } = await this.request(suffix, budget);
        const r = fields(value, ["status", "receipt"]);
        if (status === 200 && r.status === "FOUND")
            return this.decodeReceipt(r.receipt);
        if (status === 404 && r.status === "NOT_FOUND" && r.receipt === null)
            return null;
        if (status === 503 && r.status === "UNAVAILABLE" && r.receipt === null)
            throw new Stop("CORE_UNAVAILABLE");
        throw new Stop("INVALID_PROTOCOL");
    }
    decodeReceipt(v) {
        try {
            return parseReceipt(v, this.scope);
        }
        catch {
            throw new Stop("RECEIPT_MISMATCH");
        }
    }
    async post(body, budget) {
        let response;
        try {
            response = await this.request("", budget, body);
        }
        catch (e) {
            if (e instanceof Stop && ["AUTH_FAILED", "CANCELLED", "BUDGET_EXHAUSTED"].includes(e.code))
                throw e;
            return { kind: "UNKNOWN" };
        }
        const { status, value } = response;
        if (status === 503)
            return { kind: "UNKNOWN" };
        const r = fields(value, ["status", "reason", "receipt"]);
        if (status === 200 &&
            (r.status === "ACCEPTED" || r.status === "EXACT_REPLAY") &&
            r.reason === null)
            return { kind: "SUCCESS", receipt: this.decodeReceipt(r.receipt) };
        if ([400, 403, 409, 413].includes(status) &&
            r.status === "NOT_ACCEPTED" &&
            r.receipt === null &&
            typeof r.reason === "string")
            return { kind: "REJECTED", reason: r.reason };
        throw new Stop("INVALID_PROTOCOL");
    }
}
//# sourceMappingURL=core.js.map