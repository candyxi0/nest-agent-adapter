import { spawn } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
/**
 * Windows x64 trusted launch bridge for Codex Desktop GUI & Codex CLI direct MCP entries.
 * Verifies the connecting MCP child's direct parent process is the pinned codex.exe binary
 * (path + SHA-256 + x64 PEB stdin/stdout pipe ownership + exact argv) via LaunchPeer.exe --codex,
 * then issues an in-memory per-launch session over the single-connection named pipe.
 */
export class CodexLaunchBridge {
    cfg;
    registry;
    getAdapter;
    #peers = new Set();
    #closed = false;
    constructor(cfg, registry, getAdapter) {
        this.cfg = cfg;
        this.registry = registry;
        this.getAdapter = getAdapter;
    }
    activeCount() {
        return this.registry.activeCount();
    }
    close() {
        this.#closed = true;
        this.registry.revokeAll();
        for (const stop of [...this.#peers])
            stop();
    }
    open(res, token, nonce) {
        if (this.#closed ||
            this.#peers.size >= 16 ||
            process.platform !== "win32" ||
            !isAbsolute(this.cfg.executable) ||
            !isAbsolute(this.cfg.configPath)) {
            throw Error();
        }
        const pipe = "nest-codex-" + randomUUID();
        const local = (rel) => fileURLToPath(new URL(rel, import.meta.url));
        const node = realpathSync.native(process.execPath);
        const expectedExe = realpathSync.native(this.cfg.executable);
        const expectedConfig = realpathSync.native(this.cfg.configPath);
        const peer = spawn(local("../v2-antigravity/LaunchPeer.exe"), [
            "--codex",
            pipe,
            expectedExe,
            node,
            local("../v2-mcp-read/cli.js"),
            expectedConfig,
        ], { windowsHide: true, env: { SystemRoot: process.env.SystemRoot } });
        let session;
        let pid = 0;
        const lines = createInterface({ input: peer.stdout });
        const stop = () => {
            if (!this.#peers.delete(stop))
                return;
            clearTimeout(timer);
            if (session)
                this.registry.revokeSession(session.launchSessionId);
            if (!res.writableEnded)
                res.writeHead(403, { Connection: "close" }).end();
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
        const send = (data) => peer.stdin.write(JSON.stringify(data) + "\n");
        const accept = async (line) => {
            if (!this.#peers.has(stop))
                return;
            if (line === "READY" && !res.writableEnded) {
                const mac = createHmac("sha256", token)
                    .update(nonce + pipe)
                    .digest("hex");
                res
                    .writeHead(200, { "Content-Type": "application/json", Connection: "close" })
                    .end(JSON.stringify({ pipe, mac }));
                return;
            }
            if (!session) {
                const match = /^PEER (\d+) (\d+) (\d+) ([a-f0-9]{64})$/.exec(line);
                if (!match || match[4] !== this.cfg.executableSha256)
                    throw Error();
                pid = Number(match[1]);
                session = this.registry.issueSession({ worldRef: this.cfg.worldRef, expectedPid: pid });
                clearTimeout(timer);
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
                !this.registry.verifyAndBind({ ...query, clientPid: pid }).ok) {
                throw Error();
            }
            const { ready, enabled, adapter } = this.getAdapter();
            if (!ready || !adapter || !enabled) {
                send({
                    id: query.id,
                    state: {
                        version: "nest.host-room-state.v1",
                        hostPlatform: "CODEX",
                        hostAppVersion: this.registry.verifiedAppVersion,
                        hostEpoch: session.hostEpoch,
                        launchSessionVerified: true,
                        closed: !ready,
                        enabled,
                        pauseStatus: "NOT_PAUSED",
                        pausePersisted: null,
                        bindingValid: false,
                        roomBindingEpoch: null,
                        binding: null,
                    },
                });
                return;
            }
            const live = await adapter.inspectRoomLiveState(query.externalRef);
            if (!this.#peers.has(stop))
                return;
            const valid = live.bindingValid && live.binding?.worldRef === this.cfg.worldRef;
            send({
                id: query.id,
                state: {
                    version: "nest.host-room-state.v1",
                    hostPlatform: "CODEX",
                    hostAppVersion: this.registry.verifiedAppVersion,
                    hostEpoch: session.hostEpoch,
                    launchSessionVerified: true,
                    ...live,
                    bindingValid: valid,
                    roomBindingEpoch: valid ? live.roomBindingEpoch : null,
                    binding: valid ? live.binding : null,
                },
            });
        };
        lines.on("line", (line) => {
            void accept(line).catch(stop);
        });
    }
}
//# sourceMappingURL=codex-launch.js.map