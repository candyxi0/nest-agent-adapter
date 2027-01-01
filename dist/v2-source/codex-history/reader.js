import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { HistoryChannel } from "./channel.js";
import { CodexHistoryError } from "./protocol.js";
import { configure, DeniedIo, executableIdentity, isolatedEnvironment, privateRuntime, removeRuntime, verifyStartup, } from "./runtime.js";
/** Shared, explicitly owned read-only App Server. No desktop discovery or conversation control. */
export class CodexHistoryReader {
    options;
    channel;
    sink;
    runtime;
    closing;
    ready = false;
    ioDenied = false;
    stop = null;
    cleanupPending = false;
    constructor(options) {
        this.options = options;
    }
    static async open(options) {
        if (!options ||
            typeof options.isThreadAllowed !== "function" ||
            typeof options.executable !== "string" ||
            !isAbsolute(options.executable) ||
            !Number.isSafeInteger(options.requestTimeoutMs ?? 10000) ||
            (options.requestTimeoutMs ?? 10000) < 1 ||
            (options.requestTimeoutMs ?? 10000) > 15000 ||
            (options.retainRuntime !== undefined && typeof options.retainRuntime !== "boolean"))
            throw new CodexHistoryError("INVALID_CONFIGURATION");
        const frozen = Object.freeze({ ...options });
        const reader = new CodexHistoryReader(frozen);
        try {
            await executableIdentity(frozen.executable, frozen.executableSha256);
            reader.runtime = await privateRuntime(frozen.sqliteHome, frozen.runtimeParent);
            reader.sink = new DeniedIo(() => {
                reader.ioDenied = true;
                reader.channel?.fail("IO_DENIED");
                void reader.close();
            });
            await reader.sink.open();
            await configure(reader.runtime, reader.sink.origin);
            if (reader.ioDenied)
                throw new CodexHistoryError("IO_DENIED");
            const child = spawn(frozen.executable, ["app-server", "--strict-config", "--listen", "stdio://"], {
                cwd: reader.runtime.work,
                env: isolatedEnvironment(reader.runtime, reader.sink.origin),
                stdio: ["pipe", "pipe", "pipe"],
                windowsHide: true,
                shell: false,
            });
            reader.channel = new HistoryChannel(child, frozen.isThreadAllowed, frozen.requestTimeoutMs, () => {
                void reader.close();
            });
            await verifyStartup(reader.channel, reader.runtime, reader.sink.origin);
            if (reader.ioDenied || reader.closing)
                throw new CodexHistoryError("STARTUP_REJECTED");
            reader.ready = true;
            return reader;
        }
        catch (e) {
            const closed = await reader.close();
            if (closed.status !== "CLOSED")
                throw new CodexHistoryError("STOP_UNCONFIRMED");
            throw e instanceof CodexHistoryError ? e : new CodexHistoryError("STARTUP_REJECTED");
        }
    }
    request(method, params, options) {
        if (!this.ready || !this.channel)
            return Promise.reject(new CodexHistoryError(this.ioDenied ? "IO_DENIED" : "CLOSED"));
        return this.channel.request(method, params, options);
    }
    /** Fixed diagnostics only: no paths, cursors, native result/error bodies or configuration values. */
    resources() {
        return {
            ready: this.ready,
            closing: !!this.closing,
            stop: this.stop,
            cleanupPending: this.cleanupPending,
            channel: this.channel?.snapshot() ?? null,
            sink: this.sink?.snapshot() ?? null,
        };
    }
    close() {
        if (this.closing)
            return this.closing;
        this.ready = false;
        this.closing = (async () => {
            const deadline = performance.now() + 5000;
            const [child, listener] = await Promise.all([
                this.channel?.close(deadline) ??
                    Promise.resolve({ status: "CLOSED", exitCode: null, signal: null }),
                this.sink?.close(deadline) ?? Promise.resolve(true),
            ]);
            let confirmed = child.status === "CLOSED" && listener;
            if (confirmed && this.runtime && !this.options.retainRuntime) {
                this.cleanupPending = true;
                const cleanup = removeRuntime(this.runtime)
                    .then(() => true, () => false)
                    .finally(() => {
                    this.cleanupPending = false;
                });
                let timer;
                confirmed = await Promise.race([
                    cleanup,
                    new Promise((resolve) => {
                        timer = setTimeout(() => resolve(false), Math.max(0, deadline - performance.now()));
                    }),
                ]);
                clearTimeout(timer);
            }
            this.stop = Object.freeze({ ...child, status: confirmed ? "CLOSED" : "STOP_UNCONFIRMED" });
            return this.stop;
        })();
        return this.closing;
    }
}
//# sourceMappingURL=reader.js.map