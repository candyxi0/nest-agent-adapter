import { createHmac, randomUUID } from "node:crypto";
import { Transform } from "node:stream";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { credential } from "../v2-host-hook/local.js";
import { ReadOnlyMcpRuntime } from "../v2-mcp-read/server.js";
import { McpReadError, sha256Hex, } from "../v2-mcp-read/types.js";
// Authenticate the rendezvous without sending a bearer to an unverified listener.
async function rendezvous(config) {
    const nonce = randomUUID();
    const token = credential(config.hostBridge.tokenFile);
    const mac = (suffix) => createHmac("sha256", token)
        .update(nonce + suffix)
        .digest("hex");
    const response = await fetch(new URL("/internal/v2/antigravity/launch", config.hostBridge.origin), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(config.hostBridge.timeoutMs),
        headers: { "x-nest-nonce": nonce, "x-nest-proof": mac("open") },
    });
    if (!response.ok)
        throw Error();
    const reply = (await response.json());
    if (!/^nest-ag-[a-f0-9-]{36}$/.test(reply.pipe) || reply.mac !== mac(reply.pipe))
        throw Error();
    return { nonce, token, channel: connect("\\\\.\\pipe\\" + reply.pipe) };
}
export async function startAgReader(config) {
    if (process.platform !== "win32" ||
        config.expectedHostAppVersion !== "2.43.1" ||
        config.expectedClientInfo.name !== "antigravity-client" ||
        config.expectedClientInfo.version !== "v1.0.0")
        throw Error();
    const { nonce, token, channel } = await rendezvous(config);
    let runtime;
    let sequence = 0;
    const pending = new Map();
    const bridge = {
        checkRoomState(input, remaining, signal) {
            return new Promise((resolve, reject) => {
                const id = ++sequence;
                const cancel = () => finish();
                const timer = setTimeout(cancel, Math.min(remaining, config.hostBridge.timeoutMs));
                function finish(state) {
                    clearTimeout(timer);
                    signal.removeEventListener("abort", cancel);
                    pending.delete(id);
                    if (state)
                        resolve(state);
                    else
                        reject(new McpReadError("UNAVAILABLE", "Host channel closed."));
                }
                if (signal.aborted || channel.destroyed)
                    return cancel();
                pending.set(id, finish);
                signal.addEventListener("abort", cancel, { once: true });
                channel.write(JSON.stringify({ ...input, id }) + "\n");
            });
        },
    };
    let stopped = false;
    const stop = () => {
        if (stopped)
            return;
        stopped = true;
        void runtime?.close();
        channel.destroy();
        for (const cancel of pending.values())
            cancel();
        process.stdin.destroy();
    };
    for (const stream of [process.stdin, process.stdout, channel]) {
        stream.once("error", stop);
        stream.once("close", stop);
    }
    process.stdin.once("end", stop);
    channel.once("end", stop);
    const lines = createInterface({ input: channel });
    lines.on("error", stop);
    const session = await new Promise((resolve, reject) => {
        const timer = setTimeout(stop, 8000);
        lines.once("close", () => {
            clearTimeout(timer);
            reject(Error());
        });
        lines.once("line", (line) => {
            clearTimeout(timer);
            try {
                const frame = JSON.parse(line);
                const mac = createHmac("sha256", token)
                    .update(JSON.stringify([nonce, process.pid, frame.session]))
                    .digest("hex");
                if (frame.mac !== mac)
                    throw Error();
                resolve(frame.session);
            }
            catch {
                stop();
                reject(Error());
            }
        });
    });
    if (session.platform !== "ANTIGRAVITY" ||
        session.worldRef !== config.worldRef ||
        sha256Hex(session.launchProof) !== session.launchProofSha256) {
        stop();
        throw Error();
    }
    lines.on("line", (line) => {
        try {
            const { id, state } = JSON.parse(line);
            if (state.hostEpoch !== session.hostEpoch ||
                state.hostAppVersion !== "2.43.1" ||
                state.hostPlatform !== "ANTIGRAVITY")
                throw Error();
            pending.get(id)?.(state);
        }
        catch {
            stop();
        }
    });
    if (stopped)
        throw Error();
    runtime = new ReadOnlyMcpRuntime({
        config: { ...config, expectedLaunchProofSha256: session.launchProofSha256 },
        hostBridge: bridge,
        launchSessionId: session.launchSessionId,
        launchProof: session.launchProof,
    });
    // Filter initialize before the SDK can advertise any tool, including pipelined lists.
    let initialized = false;
    let preInitDiscovers = 0;
    let rest = Buffer.alloc(0);
    const input = new Transform({
        transform(chunk, _encoding, done) {
            try {
                rest = Buffer.concat([rest, chunk]);
                let end;
                while ((end = rest.indexOf(10)) >= 0) {
                    const frame = rest.subarray(0, end + 1);
                    rest = rest.subarray(end + 1);
                    const message = JSON.parse(frame.toString("utf8"));
                    if (!initialized) {
                        if (message.jsonrpc === "2.0" &&
                            message.method === "server/discover" &&
                            (typeof message.id === "string" || typeof message.id === "number")) {
                            if (++preInitDiscovers > 4)
                                throw Error();
                            process.stdout.write(JSON.stringify({
                                jsonrpc: "2.0",
                                id: message.id,
                                error: { code: -32601, message: "Method not found" },
                            }) + "\n");
                            continue;
                        }
                        const info = message.params?.clientInfo;
                        if (message.method !== "initialize" ||
                            info?.name !== "antigravity-client" ||
                            info?.version !== "v1.0.0")
                            throw Error();
                        initialized = true;
                    }
                    else if (message.method === "initialize")
                        throw Error();
                    this.push(frame);
                }
                if (rest.length > 1048576)
                    throw Error();
            }
            catch {
                stop();
            }
            done();
        },
    });
    await runtime.connectStdio(input, process.stdout);
    process.stdin.pipe(input);
    return runtime;
}
//# sourceMappingURL=read-channel.js.map