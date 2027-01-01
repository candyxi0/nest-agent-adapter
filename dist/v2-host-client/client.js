import { constants, openSync, closeSync, fstatSync, lstatSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { request } from "node:http";
import { strictJson } from "../v2-source/codex-history/protocol.js";
import { freezeCommand, decodeReply, freezeSourceExclusion, decodeSourceExclusion, } from "./codec.js";
import { HostClientError } from "./errors.js";
import { MAX_WIRE_BYTES } from "./types.js";
function timeout(value) {
    if (!Number.isInteger(value) || value < 1 || value > 125000)
        throw new HostClientError("CONFIGURATION", "NOT_SENT");
    return value;
}
function configuration(options) {
    let fd;
    let configured;
    let failed = false;
    try {
        const { origin, tokenFile } = options;
        const timeoutMs = timeout(options.timeoutMs);
        // Check the original spelling too: URL normalization must not turn a forbidden origin into one.
        if (typeof origin !== "string")
            throw new Error();
        const match = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/$/.exec(origin);
        if (!match ||
            Number(match[1]) > 65535 ||
            typeof tokenFile !== "string" ||
            !isAbsolute(tokenFile) ||
            tokenFile.includes("\0"))
            throw new Error();
        const stat = lstatSync(tokenFile);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 64 || stat.size > 66)
            throw new Error();
        fd = openSync(tokenFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const opened = fstatSync(fd);
        if (!opened.isFile() ||
            opened.size < 64 ||
            opened.size > 66 ||
            opened.dev !== stat.dev ||
            opened.ino !== stat.ino)
            throw new Error();
        const bytes = Buffer.alloc(67);
        let count = 0, read;
        do {
            read = readSync(fd, bytes, count, bytes.length - count, null);
            count += read;
        } while (read > 0 && count < bytes.length);
        const raw = bytes.subarray(0, count).toString("latin1");
        if (!/^[0-9a-f]{64}(?:\n|\r\n)?$/.test(raw))
            throw new Error();
        configured = { port: Number(match[1]), token: raw.slice(0, 64), timeoutMs };
    }
    catch {
        failed = true;
    }
    finally {
        if (fd !== undefined) {
            try {
                closeSync(fd);
            }
            catch {
                failed = true;
            }
        }
    }
    if (failed || configured === undefined)
        throw new HostClientError("CONFIGURATION", "NOT_SENT");
    return configured;
}
function jsonHeaders(response, maximum) {
    const counts = Object.create(null);
    for (let i = 0; i < response.rawHeaders.length; i += 2) {
        const name = response.rawHeaders[i].toLowerCase();
        counts[name] = (counts[name] ?? 0) + 1;
    }
    if (counts["content-type"] !== 1 ||
        (counts["content-encoding"] ?? 0) > 1 ||
        (counts["content-length"] ?? 0) > 1)
        return false;
    const type = response.headers["content-type"];
    if (typeof type !== "string" ||
        !/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?\s*$/i.test(type))
        return false;
    const encoding = response.headers["content-encoding"];
    if (encoding !== undefined &&
        (typeof encoding !== "string" || encoding.toLowerCase() !== "identity"))
        return false;
    const length = response.headers["content-length"];
    return length === undefined || (/^(0|[1-9][0-9]*)$/.test(length) && Number(length) <= maximum);
}
/** Direct loopback HTTP only. No retries, logical cancellations, host recovery, or delivery events. */
export class HostClient {
    #port;
    #token;
    #timeoutMs;
    #exchanges = new Set();
    #closed = false;
    #timers = 0;
    #abortListeners = 0;
    constructor(options) {
        const config = configuration(options);
        this.#port = config.port;
        this.#token = config.token;
        this.#timeoutMs = config.timeoutMs;
    }
    resources() {
        return Object.freeze({
            closed: this.#closed,
            inFlight: this.#exchanges.size,
            timers: this.#timers,
            abortListeners: this.#abortListeners,
        });
    }
    execute(command, options = {}) {
        return this.#execute("/internal/v2/host/commands", MAX_WIRE_BYTES, options, () => {
            const frozen = freezeCommand(command);
            return {
                bytes: frozen.bytes,
                decode: (bytes, status) => decodeReply(bytes, status, frozen),
            };
        });
    }
    sourceExclusionRanges(input, options = {}) {
        return this.#execute("/internal/v2/host/source-exclusion-ranges", 128 * 1024, options, () => {
            const frozen = freezeSourceExclusion(input);
            const remaining = Date.parse(frozen.deadlineAt) - Date.now();
            if (!Number.isFinite(remaining) || remaining < 1)
                throw new HostClientError("TIMEOUT", "NOT_SENT");
            return {
                bytes: frozen.bytes,
                maximumWait: Math.min(5000, options.timeoutMs ?? 500, remaining),
                decode: (bytes, status) => {
                    if (Date.parse(frozen.deadlineAt) <= Date.now())
                        throw Error("DEADLINE");
                    return decodeSourceExclusion(bytes, status, frozen);
                },
            };
        });
    }
    resolveRoom(input, options = {}) {
        return this.#execute("/internal/v2/host/rooms/resolve", 8192, options, () => {
            const bytes = Buffer.from(JSON.stringify(input), "utf-8");
            if (bytes.byteLength > 8192 || !input.externalRef.trim())
                throw Error("INVALID_ROOM");
            return {
                bytes,
                maximumWait: Math.min(15000, options.timeoutMs ?? 3000),
                decode: (body, status) => {
                    if (status !== 200)
                        throw Error("ROOM_UNAVAILABLE");
                    const value = strictJson(new TextDecoder("utf-8", { fatal: true }).decode(body));
                    if (!value ||
                        Object.keys(value).sort().join(",") !==
                            "archived,mode,sessionRef,sourceId,sourceRef,sourceVersion" ||
                        !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.sourceId) ||
                        !/^session:[a-z0-9-]{1,120}$/.test(value.sessionRef) ||
                        !/^source:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value.sourceRef) ||
                        typeof value.sourceVersion !== "string" ||
                        !value.sourceVersion.trim() ||
                        value.sourceVersion.length > 128 ||
                        !["READ_WRITE", "RECALL_ONLY", "PENDING_APPROVAL", "DISABLED"].includes(value.mode) ||
                        typeof value.archived !== "boolean")
                        throw Error("INVALID_ROOM");
                    return value;
                },
            };
        });
    }
    /** D04: Strictly read-only active room binding list for this host (zero room scans, zero writes). */
    listBindings(options = {}) {
        return this.#execute("/internal/v2/host/bindings", 256 * 1024, options, () => ({
            bytes: Buffer.alloc(0),
            maximumWait: Math.min(10000, options.timeoutMs ?? 3000),
            decode: (body, status) => {
                if (status !== 200)
                    throw Error("BINDINGS_UNAVAILABLE");
                const value = strictJson(new TextDecoder("utf-8", { fatal: true }).decode(body));
                if (!value ||
                    typeof value !== "object" ||
                    typeof value.worldRef !== "string" ||
                    typeof value.hostRef !== "string" ||
                    !Number.isSafeInteger(value.authorityVersion) ||
                    !Array.isArray(value.rooms))
                    throw Error("INVALID_BINDINGS");
                for (const room of value.rooms) {
                    if (!room ||
                        typeof room !== "object" ||
                        typeof room.sourceId !== "string" ||
                        typeof room.externalRef !== "string" ||
                        typeof room.sessionRef !== "string" ||
                        typeof room.sourceRef !== "string" ||
                        typeof room.sourceVersion !== "string" ||
                        !["READ_WRITE", "RECALL_ONLY"].includes(room.mode))
                        throw Error("INVALID_BINDINGS");
                }
                return value;
            },
        }), "GET");
    }
    #execute(path, maximum, options, prepare, method = "POST") {
        try {
            if (this.#closed)
                throw new HostClientError("CLOSED", "NOT_SENT");
            if (this.#exchanges.size >= 16)
                throw new HostClientError("CAPACITY", "NOT_SENT");
            const frozen = prepare();
            const wait = Math.min(this.#timeoutMs, frozen.maximumWait ?? this.#timeoutMs, options.timeoutMs === undefined ? this.#timeoutMs : timeout(options.timeoutMs));
            const signal = options.signal;
            if (signal !== undefined && !(signal instanceof AbortSignal))
                throw new HostClientError("CONFIGURATION", "NOT_SENT");
            if (signal?.aborted)
                throw new HostClientError("ABORTED", "NOT_SENT");
            return new Promise((resolve, reject) => {
                let req, res;
                let sent = false, settled = false;
                let timer;
                let listening = false;
                let resolveClosed;
                const closed = new Promise((r) => {
                    resolveClosed = r;
                });
                const onAbort = () => {
                    stop("ABORTED");
                };
                const cleanup = () => {
                    if (timer !== undefined) {
                        clearTimeout(timer);
                        timer = undefined;
                        this.#timers--;
                    }
                    if (listening) {
                        signal.removeEventListener("abort", onAbort);
                        listening = false;
                        this.#abortListeners--;
                    }
                };
                const finish = (error, reply) => {
                    if (settled)
                        return;
                    settled = true;
                    cleanup();
                    if (error)
                        reject(error);
                    else
                        resolve(reply);
                    res?.destroy();
                    req?.destroy();
                };
                const stop = (code) => {
                    finish(new HostClientError(code, sent ? "UNKNOWN" : "NOT_SENT"));
                };
                const exchange = { stop, closed };
                this.#exchanges.add(exchange);
                const released = () => {
                    this.#exchanges.delete(exchange);
                    resolveClosed();
                };
                try {
                    req = request({
                        protocol: "http:",
                        hostname: "127.0.0.1",
                        port: this.#port,
                        path,
                        method,
                        agent: false,
                        maxHeaderSize: 16384,
                        headers: {
                            Authorization: "Bearer " + this.#token,
                            ...(method === "POST"
                                ? {
                                    "Content-Type": "application/json; charset=utf-8",
                                    "Content-Length": frozen.bytes.length,
                                }
                                : {}),
                            Accept: "application/json",
                            Connection: "close",
                        },
                    }, (response) => {
                        res = response;
                        response.on("error", () => stop("TRANSPORT"));
                        response.on("aborted", () => stop("TRANSPORT"));
                        response.on("close", () => {
                            if (!settled)
                                stop("TRANSPORT");
                        });
                        if (!jsonHeaders(response, maximum) ||
                            response.statusCode === undefined ||
                            (response.statusCode >= 300 && response.statusCode < 400)) {
                            stop("RESPONSE_INVALID");
                            return;
                        }
                        let length = 0;
                        const chunks = [];
                        response.on("data", (chunk) => {
                            length += chunk.length;
                            if (length > maximum)
                                stop("RESPONSE_INVALID");
                            else if (!settled)
                                chunks.push(chunk);
                        });
                        response.on("end", () => {
                            if (settled)
                                return;
                            if (!response.complete) {
                                stop("TRANSPORT");
                                return;
                            }
                            try {
                                finish(undefined, frozen.decode(Buffer.concat(chunks, length), response.statusCode));
                            }
                            catch {
                                stop("RESPONSE_INVALID");
                            }
                        });
                    });
                    req.on("error", () => stop("TRANSPORT"));
                    req.on("close", () => {
                        if (!settled)
                            stop("TRANSPORT");
                        released();
                    });
                    timer = setTimeout(() => stop("TIMEOUT"), wait);
                    this.#timers++;
                    if (signal) {
                        signal.addEventListener("abort", onAbort, { once: true });
                        listening = true;
                        this.#abortListeners++;
                    }
                    if (this.#closed || signal?.aborted) {
                        stop(this.#closed ? "CLOSED" : "ABORTED");
                        return;
                    }
                    sent = true; // Once admitted to HTTP, any transport failure has an unknown Core outcome.
                    if (method === "POST")
                        req.end(frozen.bytes);
                    else
                        req.end();
                }
                catch {
                    stop("TRANSPORT");
                    if (!req)
                        released();
                }
            });
        }
        catch (error) {
            return Promise.reject(error instanceof HostClientError
                ? error
                : new HostClientError("INVALID_COMMAND", "NOT_SENT"));
        }
    }
    async close() {
        this.#closed = true;
        this.#token = "";
        const exchanges = [...this.#exchanges];
        for (const exchange of exchanges)
            exchange.stop("CLOSED");
        await Promise.all(exchanges.map((e) => e.closed));
    }
    toJSON() {
        return { type: "HostClient", closed: this.#closed };
    }
    toString() {
        return "HostClient[redacted]";
    }
}
//# sourceMappingURL=client.js.map