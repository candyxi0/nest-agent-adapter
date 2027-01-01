import { request } from "node:http";
import { credential, port } from "../v2-host-hook/local.js";
import { strictJson } from "../v2-source/codex-history/protocol.js";
import { HOST_ROOM_STATE_VERSION, McpReadError, } from "./types.js";
const MAX_BRIDGE_STATE_BYTES = 16384;
function parseBinding(raw) {
    if (raw === null)
        return null;
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return undefined;
    const b = raw;
    if (typeof b.worldRef !== "string" ||
        !b.worldRef.length ||
        typeof b.sessionRef !== "string" ||
        !b.sessionRef.length ||
        typeof b.sourceId !== "string" ||
        !b.sourceId.length ||
        typeof b.sourceVersion !== "string" ||
        !b.sourceVersion.length) {
        return undefined;
    }
    return Object.freeze({
        worldRef: b.worldRef,
        sessionRef: b.sessionRef,
        sourceId: b.sourceId,
        sourceVersion: b.sourceVersion,
    });
}
/**
 * Queries the live host daemon (holding HookAdapter + RoomPauseStore + LaunchSessionRegistry)
 * over direct 127.0.0.1 HTTP. Never reads pause files directly and never caches pause or binding state.
 */
export class LoopbackHostBridgeClient {
    #port;
    #token;
    #path;
    #timeoutMs;
    #expectedPlatform;
    #expectedAppVersion;
    constructor(options) {
        this.#port = port(options.origin);
        this.#token = credential(options.tokenFile);
        this.#path = options.path;
        this.#timeoutMs = options.timeoutMs;
        this.#expectedPlatform = options.expectedPlatform;
        this.#expectedAppVersion = options.expectedAppVersion;
    }
    checkRoomState(input, remainingMs, signal) {
        if (signal.aborted) {
            return Promise.reject(new McpReadError("CANCELLED", "Request was cancelled."));
        }
        const wait = Math.min(this.#timeoutMs, Math.floor(remainingMs));
        if (wait < 1) {
            return Promise.reject(new McpReadError("TIMEOUT", "Request budget exhausted."));
        }
        const payload = Buffer.from(JSON.stringify({
            version: HOST_ROOM_STATE_VERSION,
            externalRef: input.externalRef,
            launchSessionId: input.launchSessionId,
            launchProof: input.launchProof,
            clientPid: input.clientPid,
        }), "utf8");
        return new Promise((resolve, reject) => {
            let settled = false;
            let timer;
            let req;
            const onAbort = () => {
                finish(new McpReadError("CANCELLED", "Request was cancelled."));
            };
            const finish = (err, value) => {
                if (settled)
                    return;
                settled = true;
                if (timer) {
                    clearTimeout(timer);
                    timer = undefined;
                }
                signal.removeEventListener("abort", onAbort);
                req?.destroy();
                if (err)
                    reject(err);
                else
                    resolve(value);
            };
            signal.addEventListener("abort", onAbort, { once: true });
            timer = setTimeout(() => finish(new McpReadError("TIMEOUT", "Host live state check timed out.")), wait);
            try {
                req = request({
                    hostname: "127.0.0.1",
                    port: this.#port,
                    path: this.#path,
                    method: "POST",
                    agent: false,
                    maxHeaderSize: 8192,
                    headers: {
                        Authorization: "Bearer " + this.#token,
                        "Content-Type": "application/json; charset=utf-8",
                        "Content-Length": payload.length,
                        Accept: "application/json",
                        Connection: "close",
                    },
                }, (res) => {
                    res.on("error", () => finish(new McpReadError("UNAVAILABLE", "Host daemon is unreachable.")));
                    res.on("aborted", () => finish(new McpReadError("UNAVAILABLE", "Host daemon connection aborted.")));
                    if (res.statusCode === 403) {
                        res.resume();
                        finish(new McpReadError("UNAUTHORIZED", "Host daemon rejected launch or bridge credentials."));
                        return;
                    }
                    if (res.statusCode !== 200 ||
                        !/^application\/json(?:;\s*charset=utf-8)?$/i.test(String(res.headers["content-type"] ?? "")) ||
                        res.headers["content-encoding"] !== undefined) {
                        res.resume();
                        finish(new McpReadError("UNAVAILABLE", "Host daemon returned an invalid response."));
                        return;
                    }
                    let total = 0;
                    const chunks = [];
                    res.on("data", (chunk) => {
                        total += chunk.length;
                        if (total > MAX_BRIDGE_STATE_BYTES) {
                            res.destroy();
                            finish(new McpReadError("UNAVAILABLE", "Host daemon response exceeded limit."));
                        }
                        else {
                            chunks.push(chunk);
                        }
                    });
                    res.on("end", () => {
                        if (!res.complete) {
                            finish(new McpReadError("UNAVAILABLE", "Host daemon response truncated."));
                            return;
                        }
                        try {
                            const parsed = strictJson(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, total)));
                            const binding = parseBinding(parsed?.binding);
                            if (!parsed ||
                                typeof parsed !== "object" ||
                                Array.isArray(parsed) ||
                                parsed.version !== HOST_ROOM_STATE_VERSION ||
                                parsed.hostPlatform !== this.#expectedPlatform ||
                                parsed.hostAppVersion !== this.#expectedAppVersion ||
                                typeof parsed.hostEpoch !== "string" ||
                                !parsed.hostEpoch.length ||
                                typeof parsed.launchSessionVerified !== "boolean" ||
                                typeof parsed.closed !== "boolean" ||
                                typeof parsed.enabled !== "boolean" ||
                                (parsed.pauseStatus !== "NOT_PAUSED" &&
                                    parsed.pauseStatus !== "PAUSED" &&
                                    parsed.pauseStatus !== "UNREADABLE") ||
                                (parsed.pausePersisted !== null && typeof parsed.pausePersisted !== "boolean") ||
                                typeof parsed.bindingValid !== "boolean" ||
                                (parsed.roomBindingEpoch !== null &&
                                    (typeof parsed.roomBindingEpoch !== "string" || !parsed.roomBindingEpoch.length)) ||
                                binding === undefined) {
                                finish(new McpReadError("UNAVAILABLE", "Host daemon state payload is invalid."));
                                return;
                            }
                            finish(undefined, Object.freeze({
                                version: HOST_ROOM_STATE_VERSION,
                                hostPlatform: this.#expectedPlatform,
                                hostAppVersion: this.#expectedAppVersion,
                                hostEpoch: parsed.hostEpoch,
                                launchSessionVerified: parsed.launchSessionVerified,
                                closed: parsed.closed,
                                enabled: parsed.enabled,
                                pauseStatus: parsed.pauseStatus,
                                pausePersisted: parsed.pausePersisted,
                                bindingValid: parsed.bindingValid,
                                roomBindingEpoch: parsed.roomBindingEpoch,
                                binding,
                            }));
                        }
                        catch {
                            finish(new McpReadError("UNAVAILABLE", "Host daemon state could not be parsed."));
                        }
                    });
                });
                req.on("error", () => finish(new McpReadError("UNAVAILABLE", "Host daemon is unreachable.")));
                req.on("close", () => {
                    if (!settled) {
                        finish(new McpReadError("UNAVAILABLE", "Host daemon closed connection prematurely."));
                    }
                });
                req.end(payload);
            }
            catch {
                finish(new McpReadError("UNAVAILABLE", "Host daemon request failed."));
            }
        });
    }
}
//# sourceMappingURL=host-bridge-client.js.map