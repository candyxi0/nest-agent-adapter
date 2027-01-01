import { execFileSync, spawn } from "node:child_process";
import { randomUUID, createHmac } from "node:crypto";
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join, isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { LaunchSessionRegistry, } from "../v2-host-hook/host-launch-guard.js";
import { boundedFile } from "../v2-host-hook/local.js";
const digest = "4983d9bda866057ad119e6635f268eeb1f0a6fa26d7155a703d3ca7b58152674";
const fileTime = (ms) => BigInt(Math.floor(ms)) * 10000n + 116444736000000000n;
function isPidAlive(pid) {
    try {
        process.kill(pid, 0);
        return true;
    }
    catch (error) {
        return error?.code === "EPERM";
    }
}
function locate(directory, installation) {
    const hubs = readdirSync(directory).filter((name) => /^hub_\d+\.json$/.test(name));
    const candidates = [];
    for (const name of hubs) {
        try {
            const path = join(directory, name);
            const { pid } = JSON.parse(boundedFile(path, 16384).toString("utf8"));
            if (!Number.isSafeInteger(pid) || pid <= 0 || !isPidAlive(pid))
                continue;
            candidates.push({ pid, born: fileTime(lstatSync(path).birthtimeMs) });
        }
        catch {
            // Ignore corrupt or concurrently removed historical hub records.
        }
    }
    if (candidates.length === 0 || candidates.length > 64)
        throw Error();
    const local = (path) => fileURLToPath(new URL(path, import.meta.url));
    const expectedImage = join(realpathSync.native(installation), "resources", "bin", "language_server.exe");
    const out = execFileSync(local("./LaunchPeer.exe"), ["--match-hosts", expectedImage, ...candidates.map((c) => `${c.pid}:${c.born}`)], {
        windowsHide: true,
        encoding: "utf8",
        timeout: 3000,
        env: { SystemRoot: process.env.SystemRoot },
    });
    const matched = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((s) => Number(s))
        .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < candidates.length);
    if (matched.length !== 1)
        throw Error();
    return candidates[matched[0]];
}
export class AgLaunchBridge {
    paths;
    directory;
    world;
    adapter;
    #registry;
    #peers = new Set();
    #current;
    #latest = fileTime(Date.now());
    #closed = false;
    constructor(paths, directory, world, adapter, epoch) {
        this.paths = paths;
        this.directory = directory;
        this.world = world;
        this.adapter = adapter;
        this.#registry = new LaunchSessionRegistry(epoch, "ANTIGRAVITY", "2.43.1", digest);
    }
    activeCount() {
        return this.#registry.activeCount();
    }
    close() {
        this.#closed = true;
        this.#registry.revokeAll();
        for (const stop of this.#peers)
            stop();
    }
    open(res, token, nonce) {
        if (this.#closed ||
            this.#peers.size >= 4 ||
            process.platform !== "win32" ||
            !isAbsolute(this.paths.installation) ||
            !isAbsolute(this.paths.config))
            throw Error();
        const hub = locate(this.directory, this.paths.installation);
        const pipe = "nest-ag-" + randomUUID();
        const local = (path) => fileURLToPath(new URL(path, import.meta.url));
        const node = realpathSync.native(process.execPath);
        const peer = spawn(local("./LaunchPeer.exe"), [
            pipe,
            String(hub.pid),
            realpathSync.native(this.paths.installation),
            node,
            local("../v2-mcp-read/cli.js"),
            this.paths.config,
        ], { windowsHide: true, env: { SystemRoot: process.env.SystemRoot } });
        let session;
        const lines = createInterface({ input: peer.stdout });
        const stop = () => {
            if (!this.#peers.delete(stop))
                return;
            clearTimeout(timer);
            if (this.#current === stop)
                this.#current = undefined;
            if (session)
                this.#registry.revokeSession(session.launchSessionId);
            if (!res.writableEnded)
                res.writeHead(403).end();
            lines.close();
            peer.kill();
        };
        this.#peers.add(stop);
        const timer = setTimeout(stop, 8000);
        peer.once("error", stop);
        peer.once("exit", stop);
        peer.stdin.on("error", stop);
        lines.once("close", stop);
        lines.once("error", stop);
        let pid = 0;
        const send = (data) => peer.stdin.write(JSON.stringify(data) + "\n");
        const accept = async (line) => {
            if (!this.#peers.has(stop))
                return;
            if (line === "READY" && !res.writableEnded) {
                const mac = createHmac("sha256", token)
                    .update(nonce + pipe)
                    .digest("hex");
                res
                    .writeHead(200, { "Content-Type": "application/json" })
                    .end(JSON.stringify({ pipe, mac }));
                return;
            }
            if (!session) {
                const match = /^PEER (\d+) (\d+) (\d+) ([a-f0-9]{64})$/.exec(line);
                if (!match || match[4] !== digest)
                    throw Error();
                const current = locate(this.directory, this.paths.installation);
                const start = BigInt(match[2]), child = BigInt(match[3]);
                if (current.pid !== hub.pid ||
                    current.born !== hub.born ||
                    hub.born + 9999n < start ||
                    hub.born > child ||
                    child <= this.#latest)
                    throw Error();
                pid = Number(match[1]);
                this.#latest = child;
                this.#current?.();
                this.#current = stop;
                session = this.#registry.issueSession({ worldRef: this.world, expectedPid: pid });
                clearTimeout(timer);
                // A replacement server at the published pipe name cannot mint the first frame.
                const mac = createHmac("sha256", token)
                    .update(JSON.stringify([nonce, pid, session]))
                    .digest("hex");
                send({ session, mac });
                return;
            }
            if (!line.startsWith("DATA "))
                throw Error();
            const query = JSON.parse(Buffer.from(line.slice(5), "base64").toString("utf8"));
            if (!Number.isSafeInteger(query.id) ||
                typeof query.externalRef !== "string" ||
                !query.externalRef.length ||
                query.externalRef.length > 512 ||
                query.launchSessionId !== session.launchSessionId ||
                !this.#registry.verifyAndBind({ ...query, clientPid: pid }).ok)
                throw Error();
            const current = locate(this.directory, this.paths.installation);
            if (current.pid !== hub.pid || current.born !== hub.born)
                throw Error();
            const live = await this.adapter.inspectRoomLiveState(query.externalRef);
            if (this.#current !== stop)
                return;
            const valid = live.bindingValid && live.binding?.worldRef === this.world;
            send({
                id: query.id,
                state: {
                    version: "nest.host-room-state.v1",
                    hostPlatform: "ANTIGRAVITY",
                    hostAppVersion: this.#registry.verifiedAppVersion,
                    hostEpoch: session.hostEpoch,
                    launchSessionVerified: true,
                    ...live,
                    bindingValid: valid,
                    binding: valid ? live.binding : null,
                },
            });
        };
        lines.on("line", (line) => {
            void accept(line).catch(stop);
        });
    }
}
//# sourceMappingURL=launch.js.map