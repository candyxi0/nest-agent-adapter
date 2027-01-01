import { readFileSync } from "node:fs";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { runAntigravity, loadSettings } from "./daemon.js";
import { credential } from "../v2-host-hook/local.js";
async function call(settings, operation, input, deadlineAt) {
    const remaining = deadlineAt - Date.now();
    if (remaining < 1)
        throw Error("AG_BRIDGE_TIMEOUT");
    const body = Buffer.from(JSON.stringify({ operation, input, deadlineAt }));
    return new Promise((yes, no) => {
        const r = request({
            hostname: "127.0.0.1",
            port: settings.port,
            path: "/native",
            method: "POST",
            timeout: remaining,
            agent: false,
            headers: {
                Authorization: "Bearer " + credential(settings.bridgeTokenFile),
                "Content-Type": "application/json",
                "Content-Length": body.length,
            },
        }, (res) => {
            const chunks = [];
            let length = 0;
            res.on("data", (chunk) => {
                length += chunk.length;
                if (length > 524288)
                    r.destroy();
                else
                    chunks.push(chunk);
            });
            res.on("end", () => {
                try {
                    if (res.statusCode !== 200)
                        throw Error();
                    yes(JSON.parse(Buffer.concat(chunks).toString("utf8")));
                }
                catch {
                    no(Error("AG_BRIDGE"));
                }
            });
            res.on("error", no);
        });
        r.on("timeout", () => r.destroy(Error("AG_BRIDGE_TIMEOUT")));
        r.on("error", no);
        r.end(body);
    });
}
async function main() {
    const [mode, filename] = process.argv.slice(2);
    const settings = loadSettings(filename);
    if (mode === "daemon") {
        const runtime = await runAntigravity(settings, settings.mcpLaunch);
        let closing = false;
        const close = async () => {
            if (!closing) {
                closing = true;
                await runtime.close();
            }
        };
        process.once("SIGINT", close);
        process.once("SIGTERM", close);
        process.stdin.resume();
        process.stdin.once("end", close);
        process.stdout.write("AG_NEST_READY\n");
        return;
    }
    if (mode !== "hook")
        throw Error("AG_MODE");
    let written = false;
    try {
        const raw = readFileSync(0);
        if (raw.length > 524288)
            throw Error("AG_INPUT_SIZE");
        const input = JSON.parse(raw.toString("utf8"));
        const deadlineAt = Date.now() + 90000;
        const output = await call(settings, "event", input, deadlineAt);
        await new Promise((yes, no) => process.stdout.write(JSON.stringify(output), (e) => (e ? no(e) : yes())));
        written = true;
        if (Array.isArray(output.injectSteps) && output.injectSteps.length)
            await call(settings, "wrote", input, deadlineAt);
    }
    catch {
        if (!written)
            process.stdout.write("{}");
    }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main().catch(() => {
        if (process.argv[2] === "hook")
            process.stdout.write("{}");
        else {
            process.stderr.write("AG_NEST_STARTUP_FAILED\n");
            process.exitCode = 1;
        }
    });
}
//# sourceMappingURL=cli.js.map