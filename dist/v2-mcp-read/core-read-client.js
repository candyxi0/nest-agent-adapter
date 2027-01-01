import { request } from "node:http";
import { credential, port } from "../v2-host-hook/local.js";
import { strictJson } from "../v2-source/codex-history/protocol.js";
import { MAX_MCP_CORE_RESPONSE_BYTES, MCP_READ_CONTRACT_VERSION, McpReadError, } from "./types.js";
function mapCoreError(statusCode, code) {
    switch (code) {
        case "UNAUTHORIZED":
            return new McpReadError("UNAUTHORIZED", "Core rejected host credentials.");
        case "FORBIDDEN":
            return new McpReadError("FORBIDDEN", "Room is not authorized to read memory.");
        case "NOT_FOUND":
            return new McpReadError("NOT_FOUND", "Memory reference is unavailable.");
        case "INVALID_ARGUMENT":
            return new McpReadError("INVALID_ARGUMENT", "Invalid query or reference parameter.");
        case "INVALID_CURSOR":
            return new McpReadError("INVALID_CURSOR", "Continuation cursor is invalid or expired.");
        case "PAGE_CHANGED":
            return new McpReadError("PAGE_CHANGED", "Memory history changed during pagination; restart from the card.");
        case "RESPONSE_TOO_LARGE":
            return new McpReadError("RESPONSE_TOO_LARGE", "Preserved evidence exceeds response budget.");
        case "CANCELLED":
            return new McpReadError("CANCELLED", "Request was cancelled.");
        case "TIMEOUT":
        case "DEADLINE":
            return new McpReadError("TIMEOUT", "Core read timed out.");
        default:
            if (statusCode === 401)
                return new McpReadError("UNAUTHORIZED", "Unauthorized.");
            if (statusCode === 403)
                return new McpReadError("FORBIDDEN", "Forbidden.");
            if (statusCode === 404)
                return new McpReadError("NOT_FOUND", "Memory reference is unavailable.");
            if (statusCode === 400)
                return new McpReadError("INVALID_ARGUMENT", "Invalid request.");
            if (statusCode === 413) {
                return new McpReadError("RESPONSE_TOO_LARGE", "Preserved evidence exceeds response budget.");
            }
            if (statusCode === 408 || statusCode === 504)
                return new McpReadError("TIMEOUT", "Request timed out.");
            return new McpReadError("UNAVAILABLE", "Core memory read service is unavailable.");
    }
}
export class LoopbackCoreReadClient {
    #port;
    #token;
    #timeoutMs;
    constructor(options) {
        this.#port = port(options.origin);
        this.#token = credential(options.tokenFile);
        this.#timeoutMs = options.timeoutMs;
    }
    searchMemory(input, signal) {
        return this.#post("/internal/v2/host/memory/search", {
            contractVersion: MCP_READ_CONTRACT_VERSION,
            externalRef: input.externalRef,
            query: input.query,
            ...(input.expectedBinding ? { expectedBinding: input.expectedBinding } : {}),
            deadlineAt: input.deadlineAt,
            remainingMs: Math.max(1, Math.floor(input.remainingMs)),
        }, input.remainingMs, signal);
    }
    readMemory(input, signal) {
        return this.#post("/internal/v2/host/memory/read", {
            contractVersion: MCP_READ_CONTRACT_VERSION,
            externalRef: input.externalRef,
            memoryRef: input.memoryRef,
            ...(input.cursor !== undefined ? { cursor: input.cursor } : {}),
            ...(input.expectedBinding ? { expectedBinding: input.expectedBinding } : {}),
            deadlineAt: input.deadlineAt,
            remainingMs: Math.max(1, Math.floor(input.remainingMs)),
        }, input.remainingMs, signal);
    }
    readEvidence(input, signal) {
        return this.#post("/internal/v2/host/memory/evidence", {
            contractVersion: MCP_READ_CONTRACT_VERSION,
            externalRef: input.externalRef,
            evidenceRef: input.evidenceRef,
            ...(input.expectedBinding ? { expectedBinding: input.expectedBinding } : {}),
            deadlineAt: input.deadlineAt,
            remainingMs: Math.max(1, Math.floor(input.remainingMs)),
        }, input.remainingMs, signal);
    }
    #post(path, body, remainingMs, signal) {
        if (signal.aborted) {
            return Promise.reject(new McpReadError("CANCELLED", "Request was cancelled."));
        }
        const wait = Math.min(this.#timeoutMs, Math.floor(remainingMs));
        if (wait < 1) {
            return Promise.reject(new McpReadError("TIMEOUT", "Request budget exhausted."));
        }
        const bytes = Buffer.from(JSON.stringify(body), "utf8");
        return new Promise((resolve, reject) => {
            let settled = false;
            let timer;
            let req;
            let res;
            const onAbort = () => finish(new McpReadError("CANCELLED", "Request was cancelled."));
            const finish = (err, value) => {
                if (settled)
                    return;
                settled = true;
                if (timer) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                signal.removeEventListener("abort", onAbort);
                res?.destroy();
                req?.destroy();
                if (err)
                    reject(err);
                else
                    resolve(value);
            };
            signal.addEventListener("abort", onAbort, { once: true });
            timer = setTimeout(() => finish(new McpReadError("TIMEOUT", "Core read timed out.")), wait);
            try {
                req = request({
                    hostname: "127.0.0.1",
                    port: this.#port,
                    path,
                    method: "POST",
                    agent: false,
                    maxHeaderSize: 16384,
                    headers: {
                        Authorization: "Bearer " + this.#token,
                        "Content-Type": "application/json; charset=utf-8",
                        "Content-Length": bytes.length,
                        Accept: "application/json",
                        Connection: "close",
                    },
                }, (response) => {
                    res = response;
                    response.on("error", () => finish(new McpReadError("UNAVAILABLE", "Core transport error.")));
                    response.on("aborted", () => finish(new McpReadError("UNAVAILABLE", "Core connection aborted.")));
                    const status = response.statusCode ?? 503;
                    const ct = String(response.headers["content-type"] ?? "");
                    if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(ct) ||
                        response.headers["content-encoding"] !== undefined) {
                        response.resume();
                        finish(mapCoreError(status, "UNAVAILABLE"));
                        return;
                    }
                    let total = 0;
                    const chunks = [];
                    response.on("data", (chunk) => {
                        total += chunk.length;
                        if (total > MAX_MCP_CORE_RESPONSE_BYTES) {
                            response.destroy();
                            finish(new McpReadError("UNAVAILABLE", "Core response exceeded limit."));
                        }
                        else {
                            chunks.push(chunk);
                        }
                    });
                    response.on("end", () => {
                        if (!response.complete) {
                            finish(new McpReadError("UNAVAILABLE", "Core response truncated."));
                            return;
                        }
                        try {
                            const parsed = strictJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total)));
                            if (status !== 200) {
                                const code = typeof parsed?.code === "string" ? parsed.code : "UNAVAILABLE";
                                finish(mapCoreError(status, code));
                                return;
                            }
                            if (!parsed ||
                                parsed.contractVersion !== MCP_READ_CONTRACT_VERSION ||
                                parsed.status !== "OK" ||
                                !parsed.result ||
                                typeof parsed.result !== "object") {
                                finish(new McpReadError("UNAVAILABLE", "Invalid Core response envelope."));
                                return;
                            }
                            finish(undefined, parsed.result);
                        }
                        catch {
                            finish(new McpReadError("UNAVAILABLE", "Core response JSON could not be parsed."));
                        }
                    });
                });
                req.on("error", () => finish(new McpReadError("UNAVAILABLE", "Core service is unreachable.")));
                req.on("close", () => {
                    if (!settled)
                        finish(new McpReadError("UNAVAILABLE", "Core closed connection prematurely."));
                });
                req.end(bytes);
            }
            catch {
                finish(new McpReadError("UNAVAILABLE", "Core request failed."));
            }
        });
    }
}
//# sourceMappingURL=core-read-client.js.map