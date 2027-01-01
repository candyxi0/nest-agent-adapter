import { constants, openSync, closeSync, lstatSync, fstatSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { request, createServer } from "node:http";
import { createHmac, timingSafeEqual } from "node:crypto";
import { decode, localRequest, LOCAL_VERSION, MAX_LOCAL_BYTES, HookError, record, text, } from "./protocol.js";
export function boundedFile(filename, max) {
    let fd;
    try {
        if (!isAbsolute(filename) || filename.includes("\0"))
            throw Error();
        const st = lstatSync(filename);
        if (!st.isFile() || st.isSymbolicLink() || st.size > max)
            throw Error();
        fd = openSync(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        const open = fstatSync(fd);
        if (!open.isFile() || open.size > max || open.dev !== st.dev || open.ino !== st.ino)
            throw Error();
        const bytes = Buffer.alloc(max + 1);
        let n = 0, got;
        do {
            got = readSync(fd, bytes, n, bytes.length - n, null);
            n += got;
        } while (got > 0 && n < bytes.length);
        if (n > max)
            throw Error();
        return Buffer.from(bytes.subarray(0, n));
    }
    catch {
        throw new HookError("CONFIGURATION");
    }
    finally {
        if (fd !== undefined)
            closeSync(fd);
    }
}
export function credential(filename) {
    const raw = boundedFile(filename, 66).toString("latin1");
    if (!/^[0-9a-f]{64}(?:\n|\r\n)?$/.test(raw))
        throw new HookError("CONFIGURATION");
    return raw.slice(0, 64);
}
export function port(origin) {
    if (typeof origin !== "string")
        throw new HookError("CONFIGURATION");
    const m = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})\/$/.exec(origin);
    if (!m || Number(m[1]) > 65535)
        throw new HookError("CONFIGURATION");
    return Number(m[1]);
}
export class HookTransport {
    #token;
    #port;
    #timeout;
    constructor(origin, tokenFile, timeoutMs) {
        this.#port = port(origin);
        this.#token = credential(tokenFile);
        if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 125000)
            throw new HookError("CONFIGURATION");
        this.#timeout = timeoutMs;
    }
    send(body, remainingBudgetMs = this.#timeout) {
        const bytes = Buffer.from(JSON.stringify(body));
        const wait = Math.min(this.#timeout, body.deadlineAt - Date.now(), remainingBudgetMs);
        if (bytes.length > MAX_LOCAL_BYTES || wait < 1)
            return Promise.reject(new HookError("DEADLINE"));
        return new Promise((resolve, reject) => {
            let settled = false;
            let timer;
            let req;
            const finish = (value) => {
                if (settled)
                    return;
                settled = true;
                if (timer) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                req?.destroy();
                if (value)
                    resolve(value);
                else
                    reject(new HookError("TRANSPORT_UNKNOWN"));
            };
            try {
                req = request({
                    hostname: "127.0.0.1",
                    port: this.#port,
                    path: "/internal/v2/hook/events",
                    method: "POST",
                    agent: false,
                    maxHeaderSize: 8192,
                    headers: {
                        Authorization: "Bearer " + this.#token,
                        "Content-Type": "application/json; charset=utf-8",
                        "Content-Length": bytes.length,
                        Connection: "close",
                    },
                }, (res) => {
                    res.on("error", () => finish());
                    res.on("aborted", () => finish());
                    if (res.statusCode !== 200 ||
                        !/^application\/json(?:;\s*charset=utf-8)?$/i.test(String(res.headers["content-type"])) ||
                        res.headers["content-encoding"] !== undefined ||
                        Number(res.headers["content-length"] ?? 0) > MAX_LOCAL_BYTES) {
                        res.destroy();
                        finish();
                        return;
                    }
                    let n = 0;
                    const chunks = [];
                    res.on("data", (chunk) => {
                        n += chunk.length;
                        if (n > MAX_LOCAL_BYTES) {
                            res.destroy();
                            finish();
                        }
                        else
                            chunks.push(chunk);
                    });
                    res.on("end", () => {
                        try {
                            if (!res.complete)
                                throw Error();
                            const v = record(decode(Buffer.concat(chunks, n)));
                            if (v.version !== LOCAL_VERSION ||
                                v.callRef !== body.callRef ||
                                !["EMPTY", "READY", "WRITE_ALLOWED", "ACKED", "UNKNOWN"].includes(String(v.status)))
                                throw Error();
                            finish(v);
                        }
                        catch {
                            finish();
                        }
                    });
                });
                req.on("error", () => finish());
                req.on("close", () => {
                    if (!settled)
                        finish();
                });
                timer = setTimeout(() => finish(), wait);
                req.end(bytes);
            }
            catch {
                finish();
            }
        }).catch(() => {
            throw new HookError("TRANSPORT_UNKNOWN");
        });
    }
    toJSON() {
        return { type: "HookTransport" };
    }
}
export async function startBridge(options, handle, inspectRoomState, openCodexLaunch) {
    const listenPort = port(options.origin), token = credential(options.tokenFile), sockets = new Set();
    let active = 0, timers = 0, closing = false;
    let closePromise;
    const server = createServer((req, res) => {
        const auth = req.headers.authorization;
        const count = req.rawHeaders.filter((_, i) => i % 2 === 0 && req.rawHeaders[i].toLowerCase() === "authorization").length;
        const forbidden = Object.keys(req.headers).some((k) => k === "forwarded" || k.startsWith("x-forwarded-") || k === "x-real-ip");
        const reject = (status) => {
            res.writeHead(status, { Connection: "close" });
            res.end();
            req.resume();
        };
        if (openCodexLaunch &&
            req.method === "POST" &&
            req.url === "/internal/v2/codex/launch") {
            req.resume();
            const nonce = req.headers["x-nest-nonce"];
            const mac = req.headers["x-nest-proof"];
            try {
                if (closing ||
                    forbidden ||
                    req.socket.remoteAddress !== "127.0.0.1" ||
                    typeof nonce !== "string" ||
                    !/^[a-f0-9-]{36}$/.test(nonce) ||
                    typeof mac !== "string" ||
                    !/^[a-f0-9]{64}$/.test(mac) ||
                    !timingSafeEqual(Buffer.from(mac, "hex"), createHmac("sha256", token).update(nonce + "open").digest())) {
                    throw Error();
                }
                openCodexLaunch(res, token, nonce);
            }
            catch {
                reject(403);
            }
            return;
        }
        if (closing ||
            req.socket.remoteAddress !== "127.0.0.1" ||
            forbidden ||
            count !== 1 ||
            typeof auth !== "string" ||
            !/^Bearer [0-9a-f]{64}$/.test(auth) ||
            !timingSafeEqual(Buffer.from(auth.slice(7)), Buffer.from(token))) {
            reject(403);
            return;
        }
        const isHookEvent = req.method === "POST" && req.url === "/internal/v2/hook/events";
        const isRoomState = inspectRoomState !== undefined &&
            req.method === "POST" &&
            req.url === "/internal/v2/hook/room-state";
        if (!isHookEvent && !isRoomState) {
            reject(404);
            return;
        }
        if (active >= 16) {
            reject(429);
            return;
        }
        if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(String(req.headers["content-type"])) ||
            req.headers["content-encoding"] !== undefined ||
            Number(req.headers["content-length"] ?? 0) > MAX_LOCAL_BYTES) {
            reject(400);
            return;
        }
        active++;
        let finished = false;
        let n = 0;
        const chunks = [];
        const timer = setTimeout(() => {
            req.destroy();
        }, options.timeoutMs);
        timers++;
        const done = () => {
            if (finished)
                return;
            finished = true;
            active--;
            timers--;
            clearTimeout(timer);
        };
        req.on("error", () => {
            done();
            res.destroy();
        });
        req.on("aborted", () => {
            done();
            res.destroy();
        });
        res.on("close", done);
        req.on("data", (chunk) => {
            n += chunk.length;
            if (n > MAX_LOCAL_BYTES) {
                done();
                reject(413);
                req.destroy();
            }
            else
                chunks.push(chunk);
        });
        req.on("end", () => {
            if (finished)
                return;
            if (isRoomState) {
                let query;
                try {
                    const parsed = record(decode(Buffer.concat(chunks, n)));
                    if (Object.keys(parsed).length !== 5 ||
                        parsed.version !== "nest.host-room-state.v1" ||
                        typeof parsed.clientPid !== "number" ||
                        !Number.isInteger(parsed.clientPid) ||
                        parsed.clientPid <= 0) {
                        throw Error();
                    }
                    query = {
                        externalRef: text(parsed.externalRef, 512),
                        launchSessionId: text(parsed.launchSessionId, 128),
                        launchProof: text(parsed.launchProof, 256),
                        clientPid: parsed.clientPid,
                    };
                }
                catch {
                    done();
                    reject(400);
                    return;
                }
                void inspectRoomState(query)
                    .then((outcome) => {
                    if (!res.destroyed) {
                        if (outcome.status !== 200 || !outcome.body) {
                            res.writeHead(outcome.status, { Connection: "close" });
                            res.end();
                        }
                        else {
                            res.writeHead(200, {
                                "Content-Type": "application/json; charset=utf-8",
                                Connection: "close",
                            });
                            res.end(JSON.stringify(outcome.body));
                        }
                    }
                }, () => reject(503))
                    .catch(() => res.destroy())
                    .finally(done);
                return;
            }
            let body;
            try {
                body = localRequest(decode(Buffer.concat(chunks, n)));
            }
            catch {
                done();
                reject(400);
                return;
            }
            // Physical disconnect abandons only this response; it never cancels a logical retrieval.
            void handle(body)
                .then((reply) => {
                if (!res.destroyed) {
                    res.writeHead(200, {
                        "Content-Type": "application/json; charset=utf-8",
                        Connection: "close",
                    });
                    res.end(JSON.stringify(reply));
                }
            }, () => reject(503))
                .catch(() => res.destroy())
                .finally(done);
        });
    });
    server.maxConnections = 16;
    server.on("checkContinue", (req, res) => {
        res.writeHead(417, { Connection: "close" });
        res.end();
        req.resume();
    });
    server.headersTimeout = Math.min(5000, options.timeoutMs);
    server.requestTimeout = options.timeoutMs;
    server.on("connection", (socket) => {
        sockets.add(socket);
        socket.once("close", () => sockets.delete(socket));
    });
    await new Promise((resolve, reject) => {
        server.once("error", () => reject(new HookError("LISTEN")));
        server.listen(listenPort, "127.0.0.1", resolve);
    });
    return {
        resources: () => ({ listening: server.listening, active, sockets: sockets.size, timers }),
        close: () => (closePromise ??= (async () => {
            closing = true;
            const waits = [...sockets].map((socket) => new Promise((resolve) => {
                socket.once("close", () => resolve());
                socket.destroy();
            }));
            const listener = new Promise((resolve) => server.close(() => resolve()));
            let timer;
            try {
                await Promise.race([
                    Promise.all([listener, ...waits]),
                    new Promise((_resolve, reject) => {
                        timer = setTimeout(() => reject(new HookError("STOP_UNCONFIRMED")), 5000);
                    }),
                ]);
            }
            finally {
                clearTimeout(timer);
            }
        })()),
    };
}
export function configFile(filename) {
    return record(decode(boundedFile(filename, 65536)));
}
export function absolute(v) {
    const s = text(v, 2048);
    if (!isAbsolute(s))
        throw new HookError("CONFIGURATION");
    return s;
}
//# sourceMappingURL=local.js.map