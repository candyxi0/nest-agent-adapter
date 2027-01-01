import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { CodexHistoryError, record } from "./protocol.js";
export const PROVIDER = "nest_history_denied";
export const MODEL = "history-reader-disabled";
const samePath = (a, b) => process.platform === "win32"
    ? resolve(a).toLowerCase() === resolve(b).toLowerCase()
    : resolve(a) === resolve(b);
const contains = (parent, child) => {
    const r = relative(parent, child);
    return r === "" || (!r.startsWith(".." + sep) && r !== ".." && !isAbsolute(r));
};
export async function executableIdentity(path, expected) {
    try {
        if (!isAbsolute(path) || !/^[a-f0-9]{64}$/.test(expected))
            throw 0;
        const before = await lstat(path);
        if (!before.isFile() || before.isSymbolicLink())
            throw 0;
        const hash = createHash("sha256");
        for await (const chunk of createReadStream(path))
            hash.update(chunk);
        const after = await lstat(path);
        if (hash.digest("hex") !== expected ||
            before.size !== after.size ||
            before.mtimeMs !== after.mtimeMs)
            throw 0;
    }
    catch {
        throw new CodexHistoryError("EXECUTABLE_IDENTITY");
    }
}
export async function privateRuntime(storagePath, parentPath) {
    try {
        if (!isAbsolute(storagePath) || !isAbsolute(parentPath))
            throw 0;
        const storage = await realpath(storagePath), parent = await realpath(parentPath);
        if (!(await lstat(storage)).isDirectory() ||
            !(await lstat(parent)).isDirectory() ||
            contains(storage, parent))
            throw 0;
        const root = await mkdtemp(join(parent, "codex-history-"));
        const runtime = {
            root,
            parent,
            storage,
            marker: randomUUID(),
            home: join(root, "home"),
            work: join(root, "work"),
            tmp: join(root, "tmp"),
            logs: join(root, "logs"),
            osHome: join(root, "os-home"),
        };
        // Create the ownership proof first, so a partial setup can be reclaimed by the same owner.
        try {
            await writeFile(join(root, ".owner"), runtime.marker, { flag: "wx", mode: 0o600 });
        }
        catch {
            throw new CodexHistoryError("STOP_UNCONFIRMED");
        }
        try {
            for (const p of [
                runtime.home,
                runtime.work,
                runtime.tmp,
                runtime.logs,
                runtime.osHome,
                join(runtime.osHome, "AppData", "Local"),
                join(runtime.osHome, "AppData", "Roaming"),
            ])
                await mkdir(p, { recursive: true, mode: 0o700 });
            const sessionsSource = join(storage, "sessions");
            const sessionsStat = await lstat(sessionsSource).catch(() => null);
            if (sessionsStat && sessionsStat.isDirectory() && !sessionsStat.isSymbolicLink()) {
                await symlink(sessionsSource, join(runtime.home, "sessions"), process.platform === "win32" ? "junction" : "dir");
            }
            return runtime;
        }
        catch {
            await removeRuntime(runtime);
            throw 0;
        }
    }
    catch (error) {
        if (error instanceof CodexHistoryError && error.code === "STOP_UNCONFIRMED")
            throw error;
        throw new CodexHistoryError("INVALID_CONFIGURATION");
    }
}
/** Called only after confirming this Reader's child and listener have ended. */
export async function removeRuntime(runtime) {
    try {
        const actual = await realpath(runtime.root), stat = await lstat(runtime.root);
        if (!stat.isDirectory() ||
            stat.isSymbolicLink() ||
            !samePath(actual, runtime.root) ||
            !samePath(await realpath(runtime.parent), runtime.parent) ||
            !contains(runtime.parent, actual) ||
            samePath(runtime.parent, actual) ||
            contains(runtime.storage, actual) ||
            contains(actual, runtime.storage) ||
            (await readFile(join(actual, ".owner"), "utf8")) !== runtime.marker)
            throw 0;
        const sessionsLink = join(actual, "home", "sessions");
        const linkStat = await lstat(sessionsLink).catch(() => null);
        if (linkStat && linkStat.isSymbolicLink()) {
            await unlink(sessionsLink);
        }
        await rm(actual, { recursive: true });
    }
    catch {
        throw new CodexHistoryError("STOP_UNCONFIRMED");
    }
}
export class DeniedIo {
    denied;
    server;
    sockets = new Set();
    connections = 0;
    requests = 0;
    connects = 0;
    upgrades = 0;
    malformed = 0;
    closing;
    listening = false;
    origin = "";
    constructor(denied) {
        this.denied = denied;
        this.server = createServer({ maxHeaderSize: 16384 }, (_request, response) => {
            response.on("error", () => { });
            this.requests++;
            this.denied();
            response.writeHead(403, { Connection: "close", "Content-Type": "text/plain" });
            response.end("CODEX_HISTORY_IO_DENIED");
        });
        this.server.requestTimeout = 1000;
        this.server.headersTimeout = 1000;
        this.server.maxConnections = 8;
        this.server.on("connection", (socket) => {
            this.connections++;
            this.sockets.add(socket);
            socket.setTimeout(1000, () => socket.destroy());
            socket.on("close", () => this.sockets.delete(socket));
            this.denied();
        });
        this.server.on("connect", (_request, socket) => {
            this.connects++;
            this.denied();
            socket.destroy();
        });
        this.server.on("upgrade", (_request, socket) => {
            this.upgrades++;
            this.denied();
            socket.destroy();
        });
        this.server.on("clientError", (_error, socket) => {
            this.malformed++;
            this.denied();
            socket.destroy();
        });
    }
    async open() {
        await new Promise((resolve, reject) => {
            const fail = () => reject(new CodexHistoryError("INVALID_CONFIGURATION"));
            this.server.once("error", fail);
            this.server.listen(0, "127.0.0.1", () => {
                this.server.off("error", fail);
                this.server.on("error", () => this.denied());
                const address = this.server.address();
                if (!address || typeof address === "string") {
                    reject(new CodexHistoryError("INVALID_CONFIGURATION"));
                    return;
                }
                this.origin = "http://127.0.0.1:" + address.port;
                this.listening = true;
                resolve();
            });
        });
    }
    snapshot() {
        return {
            connections: this.connections,
            requests: this.requests,
            connects: this.connects,
            upgrades: this.upgrades,
            malformed: this.malformed,
            forwarded: 0,
            sockets: this.sockets.size,
            listening: this.listening,
        };
    }
    close(deadline = performance.now() + 5000) {
        if (this.closing)
            return this.closing;
        this.closing = new Promise((resolve) => {
            const timer = setTimeout(() => resolve(false), Math.max(0, deadline - performance.now()));
            this.server.close(() => {
                this.listening = false;
                clearTimeout(timer);
                resolve(this.sockets.size === 0);
            });
            for (const socket of this.sockets)
                socket.destroy();
            this.server.closeAllConnections();
        });
        return this.closing;
    }
}
export function isolatedEnvironment(runtime, origin) {
    const env = {};
    for (const key of ["SystemRoot", "WINDIR", "COMSPEC", "PATH"])
        if (process.env[key] !== undefined)
            env[key] = process.env[key];
    return {
        ...env,
        CODEX_HOME: runtime.home,
        HOME: runtime.osHome,
        USERPROFILE: runtime.osHome,
        APPDATA: join(runtime.osHome, "AppData", "Roaming"),
        LOCALAPPDATA: join(runtime.osHome, "AppData", "Local"),
        TMP: runtime.tmp,
        TEMP: runtime.tmp,
        TMPDIR: runtime.tmp,
        PATHEXT: ".COM;.EXE;.BAT;.CMD",
        HTTP_PROXY: origin,
        HTTPS_PROXY: origin,
        ALL_PROXY: origin,
        NO_PROXY: "127.0.0.1,localhost",
        RUST_LOG: "off",
    };
}
export async function configure(runtime, origin) {
    const quote = (value) => JSON.stringify(value);
    const config = `sqlite_home = ${quote(runtime.storage)}
log_dir = ${quote(runtime.logs)}
model = ${quote(MODEL)}
model_provider = ${quote(PROVIDER)}
cli_auth_credentials_store = "file"
check_for_update_on_startup = false
web_search = "disabled"
approval_policy = "never"
sandbox_mode = "read-only"
[features]
hooks = false
plugins = false
remote_plugin = false
remote_control = false
unbounded_connection_retries = false
[otel]
exporter = "none"
trace_exporter = "none"
metrics_exporter = "none"
log_user_prompt = false
log_agent_responses = false
[analytics]
enabled = false
[feedback]
enabled = false
[mcp_servers]
[model_providers.${PROVIDER}]
name = "History reader: inference disabled"
base_url = ${quote(origin + "/v1")}
wire_api = "responses"
requires_openai_auth = false
supports_websockets = false
request_max_retries = 0
stream_max_retries = 0
stream_idle_timeout_ms = 1000
`;
    await writeFile(join(runtime.home, "config.toml"), config, { flag: "wx", mode: 0o600 });
}
const empty = (value) => value === undefined ||
    value === null ||
    value === "" ||
    (typeof value === "object" && Object.keys(value).length === 0);
export async function verifyStartup(channel, runtime, origin) {
    try {
        const initialized = record(await channel.admin("initialize", {
            clientInfo: { name: "nest-codex-history", version: "1" },
            capabilities: { experimentalApi: true },
        }));
        if (typeof initialized.codexHome !== "string" || !samePath(initialized.codexHome, runtime.home))
            throw 0;
        channel.initialized();
        const response = record(await channel.admin("config/read", { cwd: runtime.work, includeLayers: true }));
        const c = record(response.config), features = record(c.features), providers = record(c.model_providers), p = record(providers[PROVIDER]);
        if (c.model_provider !== PROVIDER ||
            c.model !== MODEL ||
            Object.keys(providers).length !== 1 ||
            c.sqlite_home === undefined ||
            typeof c.sqlite_home !== "string" ||
            !samePath(c.sqlite_home, runtime.storage) ||
            typeof c.log_dir !== "string" ||
            !samePath(c.log_dir, runtime.logs) ||
            features.hooks !== false ||
            features.plugins !== false ||
            features.remote_plugin !== false ||
            features.remote_control !== false ||
            features.unbounded_connection_retries !== false ||
            c.check_for_update_on_startup !== false ||
            c.web_search !== "disabled" ||
            c.approval_policy !== "never" ||
            c.sandbox_mode !== "read-only" ||
            c.cli_auth_credentials_store !== "file" ||
            !empty(c.mcp_servers) ||
            !empty(c.plugins) ||
            !empty(c.hooks) ||
            record(c.analytics).enabled !== false ||
            record(c.feedback).enabled !== false ||
            record(c.otel).exporter !== "none" ||
            record(c.otel).trace_exporter !== "none" ||
            record(c.otel).metrics_exporter !== "none" ||
            record(c.otel).log_user_prompt !== false ||
            record(c.otel).log_agent_responses !== false ||
            p.base_url !== origin + "/v1" ||
            p.requires_openai_auth !== false ||
            p.wire_api !== "responses" ||
            p.supports_websockets !== false ||
            p.request_max_retries !== 0 ||
            p.stream_max_retries !== 0)
            throw 0;
        // Empty authentication slots are harmless protocol metadata, regardless of their spelling.
        for (const [key, value] of Object.entries(p))
            if (/(?:auth|token|env_key|credential|headers|project_id|location|aws)/i.test(key) &&
                key !== "requires_openai_auth" &&
                !empty(value))
                throw 0;
        for (const key of [
            "instructions",
            "developer_instructions",
            "model_instructions_file",
            "notify",
            "forced_login_method",
            "forced_chatgpt_workspace_id",
        ])
            if (!empty(c[key]))
                throw 0;
        if (!Array.isArray(response.layers))
            throw 0;
        let ownConfig = 0;
        for (const raw of response.layers) {
            const layer = record(raw), name = record(layer.name), config = record(layer.config);
            if (name.type === "user" &&
                typeof name.file === "string" &&
                samePath(name.file, join(runtime.home, "config.toml")))
                ownConfig++;
            else if (name.type === "system" && Object.keys(config).length === 0)
                continue;
            else if (name.type === "project" && Object.keys(config).length === 0)
                continue;
            else if (name.type === "sessionFlags" &&
                Object.keys(config).every((k) => ["model_context_window", "model_auto_compact_token_limit"].includes(k)))
                continue;
            else
                throw 0;
        }
        if (ownConfig !== 1)
            throw 0;
        const loaded = record(await channel.admin("thread/loaded/list", {}));
        if (!Array.isArray(loaded.data) || loaded.data.length !== 0 || loaded.nextCursor !== null)
            throw 0;
    }
    catch (e) {
        if (e instanceof CodexHistoryError &&
            ["IO_DENIED", "PROCESS_EXIT", "DEADLINE", "PROTOCOL"].includes(e.code))
            throw e;
        throw new CodexHistoryError("STARTUP_REJECTED");
    }
}
//# sourceMappingURL=runtime.js.map