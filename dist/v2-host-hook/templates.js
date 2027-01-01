import { mkdir, writeFile } from "node:fs/promises";
import { resolve, join, isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { HookError } from "./protocol.js";
/** A fresh directory of inactive templates; never an installed/trusted Codex home. */
export async function writeTemplates(destination) {
    if (!isAbsolute(destination))
        throw new HookError("CONFIGURATION");
    const out = resolve(destination);
    const hookConfig = join(out, "hook-config.json"), hookToken = join(out, "hook.token"), cli = join(fileURLToPath(new URL(".", import.meta.url)), "cli.js"), wrapper = join(out, "hook-client.cmd");
    // On Windows, Codex runs command hooks via PowerShell, where a quoted path literal
    // prints itself instead of executing; use the call operator `& '...'` with single quotes.
    if (process.platform === "win32" &&
        ([wrapper, process.execPath, cli].some((p) => /[\r\n%!]/.test(p)) || wrapper.includes("'")))
        throw new HookError("TEMPLATE_PATH");
    await mkdir(out, { recursive: false });
    const config = {
        enabled: false,
        bridgeOrigin: "http://127.0.0.1:19417/",
        hookTokenFile: hookToken,
        hookTimeoutMs: 45000,
    };
    const daemon = {
        enabled: false,
        listenOrigin: config.bridgeOrigin,
        hookTokenFile: hookToken,
        hookTimeoutMs: 45000,
        exitReserveMs: 1000,
        modelObservationMs: 120000,
        rooms: [
            { threadId: "REPLACE-WITH-APPROVED-NATIVE-THREAD", sessionRef: "session:approved-test" },
        ],
        core: {
            origin: "http://127.0.0.1:19416/",
            tokenFile: join(out, "core-host.token"),
            timeoutMs: 45000,
        },
        history: {
            executable: "C:/REPLACE_WITH_APPROVED_CODEX.exe",
            executableSha256: "0".repeat(64),
            sqliteHome: "C:/REPLACE_WITH_APPROVED_HISTORY_STORAGE",
            runtimeParent: "C:/REPLACE_WITH_PRIVATE_READER_PARENT",
            requestTimeoutMs: 10000,
        },
    };
    const launch = `"${process.execPath}" "${cli}" hook --config "${hookConfig}"`;
    const command = process.platform === "win32" ? `& '${wrapper}'` : launch;
    const definition = { type: "command", command, timeout: 46, additionalContextLimit: 0 };
    const hooks = {
        hooks: {
            UserPromptSubmit: [{ hooks: [definition] }],
            SessionStart: [{ matcher: "compact", hooks: [definition] }],
            PreModelRequest: [{ hooks: [definition] }],
            PostModelRequest: [{ hooks: [definition] }],
        },
    };
    for (const [name, value] of Object.entries({
        "hook-config.json": config,
        "adapter-config.json": daemon,
        "hooks.json": hooks,
    }))
        await writeFile(join(out, name), JSON.stringify(value, null, 2) + "\n", { flag: "wx" });
    if (process.platform === "win32")
        await writeFile(wrapper, `@echo off\r\nsetlocal DisableDelayedExpansion\r\n"${process.execPath}" "${cli}" hook --config "%~dp0hook-config.json"\r\n`, { flag: "wx" });
}
//# sourceMappingURL=templates.js.map