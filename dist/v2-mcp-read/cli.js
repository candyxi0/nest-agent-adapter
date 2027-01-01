import { fileURLToPath } from "node:url";
import { resolve } from "node:path";
import { loadMcpReadConfig } from "./types.js";
import { ReadOnlyMcpRuntime } from "./server.js";
/**
 * Isolated FR-05A read-only MCP stdio entry point.
 * NOT wired into package.json default `mcp` script or daily clients.
 * Refuses to expose tools unless the isolated config explicitly sets `enabled: true`.
 */
export async function runIsolatedReadMcp(configPath) {
    const config = loadMcpReadConfig(configPath);
    if (config.enabled && config.hostPlatform === "ANTIGRAVITY") {
        const { startAgReader } = await import("../v2-antigravity/read-channel.js");
        return startAgReader(config);
    }
    if (config.enabled &&
        config.hostPlatform === "CODEX" &&
        !process.env[config.launchProofEnvVar] &&
        !process.env[config.launchSessionIdEnvVar]) {
        const { startCodexReader } = await import("../v2-host-hook/codex-read-channel.js");
        return startCodexReader(config);
    }
    const runtime = new ReadOnlyMcpRuntime({ config });
    await runtime.connectStdio(process.stdin, process.stdout);
    return runtime;
}
function isMain() {
    const entry = process.argv[1];
    return Boolean(entry && resolve(entry) === fileURLToPath(import.meta.url));
}
if (isMain()) {
    const configPath = process.argv[2] || process.env.NEST_V2_MCP_READ_CONFIG || "";
    if (!configPath) {
        process.stderr.write("nest-v2-mcp-read: configuration path required\n");
        process.exit(1);
    }
    runIsolatedReadMcp(configPath).catch(() => {
        process.stderr.write("nest-v2-mcp-read: failed to start\n");
        process.exit(1);
    });
    process.on("SIGINT", () => process.exit(0));
}
//# sourceMappingURL=cli.js.map