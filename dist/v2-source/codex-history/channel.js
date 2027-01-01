import { randomUUID } from "node:crypto";
import { CodexHistoryError, freezeRead, nativeFailure, record, strictJson, } from "./protocol.js";
const REQUEST_FRAME_BYTES = 1024 * 1024;
const RESPONSE_FRAME_BYTES = 16 * 1024 * 1024;
/** Internal owned-process channel. The public Reader alone chooses the executable/argv. */
export class HistoryChannel {
    child;
    allowed;
    timeoutMs;
    onFatal;
    queue = [];
    active;
    sequence = 0;
    prefix = randomUUID();
    pending = Buffer.alloc(0);
    ending = false;
    exited = false;
    exitCode = null;
    exitSignal = null;
    failure;
    closing;
    sent = 0;
    ignored = 0;
    stderrBytes = 0;
    exit;
    constructor(child, allowed, timeoutMs = 10000, onFatal) {
        this.child = child;
        this.allowed = allowed;
        this.timeoutMs = timeoutMs;
        this.onFatal = onFatal;
        if (typeof allowed !== "function" ||
            !Number.isSafeInteger(timeoutMs) ||
            timeoutMs < 1 ||
            timeoutMs > 15000)
            throw new CodexHistoryError("INVALID_CONFIGURATION");
        this.exit = new Promise((resolve) => {
            child.once("close", (code, signal) => {
                this.exited = true;
                this.exitCode = code;
                this.exitSignal = signal;
                resolve();
                if (!this.ending)
                    this.fail(this.pending.length ? "PROTOCOL" : "PROCESS_EXIT");
            });
        });
        child.once("error", () => this.fail("PROCESS_EXIT"));
        child.stdin.on("error", () => {
            if (!this.ending)
                this.fail("PROCESS_EXIT");
        });
        child.stdout.on("data", (chunk) => this.consume(chunk));
        // Drain native diagnostics without persisting, parsing or surfacing their text.
        child.stderr.on("data", (chunk) => {
            this.stderrBytes += chunk.length;
        });
    }
    scope(thread) {
        try {
            return this.allowed(thread) === true;
        }
        catch {
            return false;
        }
    }
    request(method, params, options) {
        try {
            const frozen = freezeRead(method, params);
            if (!options || !(options.signal instanceof AbortSignal))
                throw new CodexHistoryError("INVALID_PARAMETERS");
            if (!this.scope(frozen.threadId))
                throw new CodexHistoryError("SCOPE_DENIED");
            return this.enqueue(method, frozen, options.signal, frozen.threadId);
        }
        catch (e) {
            return Promise.reject(e instanceof CodexHistoryError ? e : new CodexHistoryError("INVALID_PARAMETERS"));
        }
    }
    /** Not exported by the component's public barrel; fixed startup operations only. */
    admin(method, params) {
        if (!["initialize", "config/read", "thread/loaded/list"].includes(method))
            return Promise.reject(new CodexHistoryError("METHOD_DENIED"));
        return this.enqueue(method, Object.freeze(structuredClone(params)));
    }
    initialized() {
        if (this.ending || this.failure)
            throw new CodexHistoryError("CLOSED");
        this.child.stdin.write('{"method":"initialized"}\n', (error) => {
            if (error)
                this.fail("PROCESS_EXIT");
        });
    }
    enqueue(method, params, signal, thread) {
        if (this.ending || this.failure)
            return Promise.reject(new CodexHistoryError(this.failure ?? "CLOSED"));
        if (signal?.aborted)
            return Promise.reject(new CodexHistoryError("CANCELLED"));
        if (this.queue.length >= 16)
            return Promise.reject(new CodexHistoryError("QUEUE_FULL"));
        const deadline = performance.now() + this.timeoutMs;
        return new Promise((resolve, reject) => {
            const job = {
                id: this.prefix + ":" + ++this.sequence,
                method,
                params,
                thread,
                deadline,
                settled: false,
                resolve,
                reject,
                timer: setTimeout(() => this.expire(job), this.timeoutMs),
                signal,
            };
            job.abort = () => {
                if (job === this.active)
                    this.reject(job, "CANCELLED", false); // Keep this ID until response/deadline.
                else {
                    this.remove(job);
                    this.reject(job, "CANCELLED");
                }
            };
            signal?.addEventListener("abort", job.abort, { once: true });
            this.queue.push(job);
            if (signal?.aborted)
                job.abort();
            this.pump();
        });
    }
    remove(job) {
        const i = this.queue.indexOf(job);
        if (i >= 0)
            this.queue.splice(i, 1);
    }
    release(job) {
        clearTimeout(job.timer);
        if (job.abort)
            job.signal?.removeEventListener("abort", job.abort);
    }
    reject(job, code, release = true) {
        if (release)
            this.release(job);
        else if (job.abort)
            job.signal?.removeEventListener("abort", job.abort);
        if (!job.settled) {
            job.settled = true;
            job.reject(new CodexHistoryError(code));
        }
    }
    expire(job) {
        if (job === this.active) {
            this.reject(job, "DEADLINE");
            this.fail("DEADLINE");
        }
        else {
            this.remove(job);
            this.reject(job, "DEADLINE");
        }
    }
    pump() {
        if (this.ending || this.failure || this.active)
            return;
        for (;;) {
            const job = this.queue.shift();
            if (!job)
                return;
            if (job.settled)
                continue;
            if (performance.now() >= job.deadline) {
                this.reject(job, "DEADLINE");
                continue;
            }
            if (job.signal?.aborted) {
                this.reject(job, "CANCELLED");
                continue;
            }
            if (job.thread && !this.scope(job.thread)) {
                this.reject(job, "SCOPE_DENIED");
                continue;
            }
            const frame = Buffer.from(JSON.stringify({ id: job.id, method: job.method, params: job.params }) + "\n");
            if (frame.length > REQUEST_FRAME_BYTES) {
                this.reject(job, "INVALID_PARAMETERS");
                continue;
            }
            this.active = job;
            this.sent++;
            this.child.stdin.write(frame, (error) => {
                if (error)
                    this.fail("PROCESS_EXIT");
            });
            return;
        }
    }
    consume(chunk) {
        if (this.ending || this.failure)
            return;
        try {
            let offset = 0;
            while (offset < chunk.length) {
                const end = chunk.indexOf(10, offset), stop = end < 0 ? chunk.length : end;
                const piece = chunk.subarray(offset, stop);
                if (this.pending.length + piece.length > RESPONSE_FRAME_BYTES)
                    throw new CodexHistoryError("PROTOCOL");
                this.pending = Buffer.concat([this.pending, piece]);
                if (end < 0)
                    return;
                const bytes = this.pending;
                this.pending = Buffer.alloc(0);
                this.receive(strictJson(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)));
                if (this.ending || this.failure)
                    return;
                offset = end + 1;
            }
        }
        catch {
            this.fail("PROTOCOL");
        }
    }
    receive(value) {
        const frame = record(value);
        if ("jsonrpc" in frame && frame.jsonrpc !== "2.0")
            throw new CodexHistoryError("PROTOCOL");
        if ("method" in frame) {
            if ("id" in frame ||
                "result" in frame ||
                "error" in frame ||
                typeof frame.method !== "string")
                throw new CodexHistoryError("PROTOCOL");
            if (/^(turn\/|item\/|hook\/|thread\/)/.test(frame.method)) {
                if (frame.method !== "thread/status/changed" ||
                    record(record(frame.params).status).type !== "notLoaded")
                    throw new CodexHistoryError("PROTOCOL");
            }
            if (frame.method === "remoteControl/status/changed" &&
                record(frame.params).status !== "disabled")
                throw new CodexHistoryError("PROTOCOL");
            this.ignored++;
            return;
        }
        const job = this.active;
        if (!job || frame.id !== job.id || "result" in frame === "error" in frame)
            throw new CodexHistoryError("PROTOCOL");
        if (performance.now() >= job.deadline) {
            this.expire(job);
            return;
        }
        const failure = "error" in frame ? nativeFailure(frame.error) : undefined;
        this.active = undefined;
        this.release(job);
        if (!job.settled) {
            job.settled = true;
            if (job.thread && !this.scope(job.thread))
                job.reject(new CodexHistoryError("SCOPE_DENIED"));
            else if (job.signal?.aborted)
                job.reject(new CodexHistoryError("CANCELLED"));
            else if (failure)
                job.reject(new CodexHistoryError("NATIVE_ERROR", failure));
            else
                job.resolve(frame.result);
        }
        // Parse every frame already in this chunk before admitting another native request.
        queueMicrotask(() => this.pump());
    }
    fail(code) {
        if (!this.failure)
            this.failure = code;
        if (this.active) {
            this.reject(this.active, this.failure);
            this.active = undefined;
        }
        for (const job of this.queue.splice(0))
            this.reject(job, this.failure);
        void this.close();
        this.onFatal?.();
    }
    snapshot() {
        return {
            queued: this.queue.length,
            inflight: this.active ? 1 : 0,
            draining: this.active?.settled ?? false,
            timers: this.queue.length + (this.active ? 1 : 0),
            sent: this.sent,
            ignoredNotifications: this.ignored,
            stderrBytes: this.stderrBytes,
            failure: this.failure ?? null,
            childExited: this.exited,
            exitCode: this.exitCode,
            signal: this.exitSignal,
            pid: this.child.pid ?? null,
        };
    }
    close(deadline = performance.now() + 5000) {
        if (this.closing)
            return this.closing;
        this.ending = true;
        if (this.active) {
            this.reject(this.active, this.failure ?? "CLOSED");
            this.active = undefined;
        }
        for (const job of this.queue.splice(0))
            this.reject(job, this.failure ?? "CLOSED");
        this.closing = (async () => {
            this.child.stdin.end();
            const wait = async (ms) => {
                let timer;
                await Promise.race([
                    this.exit,
                    new Promise((resolve) => {
                        timer = setTimeout(resolve, Math.max(0, ms));
                    }),
                ]);
                clearTimeout(timer);
            };
            await wait(Math.min(750, Math.max(0, deadline - performance.now() - 100)));
            if (!this.exited) {
                try {
                    this.child.kill();
                }
                catch {
                    /* Owned child only; unconfirmed is retained. */
                }
            }
            if (!this.exited)
                await wait(deadline - performance.now());
            return Object.freeze({
                status: this.exited ? "CLOSED" : "STOP_UNCONFIRMED",
                exitCode: this.exitCode,
                signal: this.exitSignal,
            });
        })();
        return this.closing;
    }
}
//# sourceMappingURL=channel.js.map