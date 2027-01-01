import { configFile, absolute, HookTransport } from "./local.js";
import { runHook } from "./hook.js";
import { runDaemon, loadDaemonConfig } from "./daemon.js";
import { writeTemplates } from "./templates.js";
import { MAX_LOCAL_BYTES, HookError, text } from "./protocol.js";
import { createInterface } from "node:readline";
async function stdin(deadline, deadlineMono) {
    return new Promise((resolve, reject) => {
        const chunks = [];
        let n = 0, done = false;
        const timer = setTimeout(() => finish(), Math.max(1, Math.min(deadline - Date.now(), deadlineMono - performance.now())));
        const finish = (bytes) => {
            if (done)
                return;
            done = true;
            clearTimeout(timer);
            process.stdin.removeAllListeners("data");
            process.stdin.removeAllListeners("end");
            process.stdin.destroy();
            if (bytes)
                resolve(bytes);
            else
                reject(new HookError("STDIN"));
        };
        process.stdin.on("error", () => finish());
        process.stdin.on("data", (chunk) => {
            n += chunk.length;
            if (n > MAX_LOCAL_BYTES)
                finish();
            else
                chunks.push(chunk);
        });
        process.stdin.on("end", () => finish(Buffer.concat(chunks, n)));
    });
}
function stdout(bytes, deadlineMono) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            process.stdout.destroy();
            reject(new HookError("STDOUT_DEADLINE"));
        }, Math.max(1, deadlineMono - performance.now()));
        process.stdout.write(bytes, (error) => {
            clearTimeout(timer);
            if (error)
                reject(new HookError("STDOUT"));
            else
                resolve();
        });
    });
}
async function main() {
    const started = Date.now(), startedMono = performance.now(), [mode, flag, filename] = process.argv.slice(2);
    if (mode === "hook") {
        process.stdout.on("error", () => { });
        try {
            if (flag !== "--config" || !filename || process.argv.length !== 5)
                return;
            const config = configFile(filename);
            if (config.enabled !== true)
                return;
            if (!Number.isInteger(config.hookTimeoutMs) ||
                config.hookTimeoutMs < 100 ||
                config.hookTimeoutMs > 125000)
                return;
            const deadline = started + config.hookTimeoutMs, deadlineMono = startedMono + config.hookTimeoutMs;
            const transport = new HookTransport(text(config.bridgeOrigin, 128), absolute(config.hookTokenFile), config.hookTimeoutMs);
            const raw = await stdin(deadline, deadlineMono);
            await runHook(raw, transport, deadline, stdout, deadlineMono);
        }
        catch {
            /* exit zero, no raw diagnostics and no fallback context */
        }
        return;
    }
    if (mode === "templates" && flag === "--out" && filename && process.argv.length === 5) {
        await writeTemplates(filename);
        process.stdout.write('{"status":"DRAFT_TEMPLATES","enabled":false}\n');
        return;
    }
    if (mode !== "daemon" || flag !== "--config" || !filename || process.argv.length !== 5)
        throw new HookError("USAGE");
    const daemon = await runDaemon(loadDaemonConfig(filename));
    let stopped = false;
    const ownerInput = createInterface({ input: process.stdin });
    const stop = () => {
        if (stopped)
            return;
        stopped = true;
        ownerInput.close();
        process.stdin.pause();
        void daemon.close().then((result) => {
            const closed = result;
            if (closed.status !== "CLOSED")
                process.exitCode = 1;
            process.stdout.write(JSON.stringify({ status: closed.status, resources: result }) + "\n");
        }, () => {
            process.stderr.write("NEST_HOOK_STOP_UNCONFIRMED\n");
            process.exitCode = 1;
        });
    };
    ownerInput.on("line", (line) => {
        if (line === "stop")
            stop();
    });
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    process.stdout.write('{"status":"READY"}\n');
}
main().catch((error) => {
    process.stderr.write(error instanceof HookError && error.code === "STOP_UNCONFIRMED"
        ? "NEST_HOOK_STOP_UNCONFIRMED\n"
        : "NEST_HOOK_STARTUP_FAILED\n");
    process.exitCode = 1;
});
//# sourceMappingURL=cli.js.map