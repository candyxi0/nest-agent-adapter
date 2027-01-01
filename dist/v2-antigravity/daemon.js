import { createServer } from "node:http";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { readFile, readdir, stat, appendFile, mkdir } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { HostClient } from "../v2-host-client/index.js";
import { EmissionQueue } from "../v2-host-emission/client.js";
import { HookAdapter } from "../v2-host-hook/adapter.js";
import { DynamicRooms } from "../v2-host-hook/dynamic-rooms.js";
import { RoomPauseStore } from "../v2-host-hook/room-pause.js";
import { AgLaunchBridge } from "./launch.js";
import { LOCAL_VERSION, } from "../v2-host-hook/protocol.js";
import { credential, configFile } from "../v2-host-hook/local.js";
import { AntigravityHistory, modelWitness } from "./transcript.js";
import { AntigravityPresence } from "./presence.js";
const USER_REQUEST_OPEN = "<USER_REQUEST>";
const USER_REQUEST_CLOSE = "</USER_REQUEST>";
export function extractUserRequestText(content) {
    const open = content.lastIndexOf(USER_REQUEST_OPEN);
    if (open < 0)
        return content;
    const start = open + USER_REQUEST_OPEN.length;
    const close = content.indexOf(USER_REQUEST_CLOSE, start);
    if (close < 0)
        return content;
    return content.slice(start, close).replace(/^\r?\n/, "").replace(/\r?\n$/, "");
}
function isUserInputTruncated(transcriptContent, lastUserInput, hookTruncated, truncatedFields) {
    if (hookTruncated || truncatedFields?.includes("content"))
        return true;
    if (typeof transcriptContent !== "string")
        return true;
    const extracted = extractUserRequestText(transcriptContent);
    return extracted.replace(/\r\n/g, "\n") !== lastUserInput.replace(/\r\n/g, "\n");
}
async function metadata(folder, conversationId) {
    const files = (await readdir(folder)).filter((f) => /^hub_\d+\.json$/.test(f));
    const entries = await Promise.all(files.map(async (f) => ({ f, at: (await stat(join(folder, f))).mtimeMs })));
    entries.sort((a, b) => b.at - a.at);
    for (const { f } of entries) {
        const h = JSON.parse(await readFile(join(folder, f), "utf8"));
        if (!Number.isInteger(h.pid) ||
            !Number.isInteger(h.httpPort) ||
            h.httpPort < 1 ||
            h.httpPort > 65535 ||
            typeof h.csrfToken !== "string")
            continue;
        try {
            process.kill(h.pid, 0);
        }
        catch {
            continue;
        }
        let r;
        try {
            r = await fetch("http://127.0.0.1:" + h.httpPort + "/product.v1.ConversationService/GetConversation", {
                method: "POST",
                signal: AbortSignal.timeout(3000),
                redirect: "error",
                headers: {
                    "Content-Type": "application/json",
                    "Connect-Protocol-Version": "1",
                    "x-antigravity-csrf-token": h.csrfToken,
                },
                body: JSON.stringify({ conversationId }),
            });
        }
        catch {
            // Stale hub_*.json whose PID was recycled by another process will fail to connect; try next hub.
            continue;
        }
        if (!r.ok)
            continue;
        const value = (await r.json());
        if (value.id !== conversationId || value.metadata?.parentConversationId)
            throw Error("AG_DERIVED_ROOM");
        return value.metadata;
    }
    throw Error("AG_NATIVE_UNAVAILABLE");
}
export async function runAntigravity(settings, isolatedLaunch) {
    if (!Number.isInteger(settings.port) ||
        settings.port < 1 ||
        settings.port > 65535 ||
        !/^world:[a-z0-9-]+$/.test(settings.worldRef) ||
        !/^http:\/\/127\.0\.0\.1:\d+\/$/.test(settings.coreOrigin))
        throw Error("AG_CONFIGURATION");
    const token = credential(settings.bridgeTokenFile);
    const core = { origin: settings.coreOrigin, tokenFile: settings.hostTokenFile, timeoutMs: 90000 };
    const client = new HostClient(core);
    await mkdir(settings.stateDirectory, { recursive: true });
    await mkdir(join(settings.stateDirectory, "sources"), { recursive: true });
    const log = (id, kind, status, details) => appendFile(join(settings.stateDirectory, "events.jsonl"), JSON.stringify({
        at: new Date().toISOString(),
        conversationId: id,
        event: kind,
        status,
        ...(details ? { details } : {}),
    }) + "\n").catch(() => { });
    const history = new AntigravityHistory(resolve(settings.brainDirectory));
    const presence = new AntigravityPresence(join(settings.stateDirectory, "context-presence"), settings.worldRef, history);
    const emissions = new EmissionQueue(core);
    const pauseStore = new RoomPauseStore(join(settings.stateDirectory, "deliveries"));
    const hostEpoch = randomUUID();
    const rooms = new DynamicRooms({
        worldRef: settings.worldRef,
        checkpointDirectory: join(settings.stateDirectory, "sources"),
        intervalMs: 10000,
        ioTimeoutMs: 30000,
        resolveTimeoutMs: 12000,
    }, core, undefined, undefined, async (id, turn, room) => {
        try {
            await presence.resolved(id, turn, room);
        }
        catch (error) {
            await log(id, "Presence", "RESOLVE_FAILED", {
                error: error instanceof Error ? error.message : String(error),
            });
            throw error;
        }
    }, pauseStore);
    const adapter = new HookAdapter({
        enabled: true,
        dynamicRooms: true,
        rooms: [],
        hookTimeoutMs: 88000,
        exitReserveMs: 1000,
        modelObservationMs: 120000,
        remoteRecovery: true,
        topicTimeoutMs: 1500,
        admissionTimeoutMs: 12000,
        controlTimeoutMs: 12000,
        sourceRangeTimeoutMs: 3000,
        modelReceiptTimeoutMs: 15000,
        retryModelReceipts: true,
        firstTopicsDirectory: join(settings.stateDirectory, "deliveries"),
        directPhrasesFile: settings.directPhrasesFile,
    }, client, history, emissions, [], (operation, status, elapsedMs) => {
        void log("core", "Core", status, { operation, elapsedMs });
    }, async (id, turn) => {
        const value = await presence.read(id, turn);
        await log(id, "Presence", "NATIVE_CONTEXT_CHECKED", {
            sourceWindow: !!value.sourceSegments?.length || !!value.sourceSegment,
            sourceWindows: value.sourceSegments?.length ?? (value.sourceSegment ? 1 : 0),
            retainedBundles: value.retainedBundles.length,
            fullRevisions: value.fullRevisions.length,
            previousSegmentBundles: value.previousSegmentRetainedBundles?.length ?? 0,
            previousSegmentFullRevisions: value.previousSegmentFullRevisions?.length ?? 0,
        });
        return value;
    }, pauseStore);
    await adapter.start();
    const pending = new Map();
    const checkpoints = new Map();
    const queue = new Map();
    const event = (value) => adapter.handle({
        version: LOCAL_VERSION,
        kind: "EVENT",
        callRef: randomUUID(),
        deadlineAt: Date.now() + 89000,
        event: value,
    });
    async function confirm(id, deadlineAt) {
        const p = pending.get(id);
        if (!p || p.confirmed)
            return;
        // R2/D04: Re-verify active binding before reading local transcript steps during PostInvocation/Stop.
        const stillBound = await rooms.checkBound(id, client, Math.min(deadlineAt, Date.now() + 5000));
        if (stillBound === null) {
            history.bindings.delete(id);
            pending.delete(id);
            return;
        }
        if (!modelWitness(await history.steps(id), p.initial, p.body))
            return;
        await event({
            kind: "PostModelRequest",
            threadId: id,
            turnId: p.turnId,
            completed: true,
            outcome: "completed",
        });
        const recallConfirmed = adapter.modelObserved(id, p.turnId);
        const boardConfirmed = !!adapter.outputEvidence(id, p.turnId)?.boardConfirmed;
        p.confirmed = recallConfirmed || boardConfirmed;
        await log(id, "PostInvocation", recallConfirmed ? "MODEL_CONTEXT_CONFIRMED" : boardConfirmed ? "BOARD_CONFIRMED" : "SYSTEM_CONTEXT_OBSERVED", { boardConfirmed, recallConfirmed });
    }
    async function handle(operation, input, deadlineAt, receivedAtMs) {
        const id = input.conversationId;
        if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id) ||
            input.rootConversationId !== id)
            return {};
        if (operation === "inspect")
            return { adapter: adapter.resources(), sources: rooms.resources() };
        if (operation === "wrote") {
            const p = pending.get(id);
            if (!p || p.initial !== input.initialNumSteps)
                return {};
            const r = p.reply;
            const ack = {
                version: LOCAL_VERSION,
                kind: "WRITE_ACK",
                callRef: r.callRef,
                deadlineAt: Math.min(Date.now() + 12000, deadlineAt - 1000),
                handoffRef: r.handoffRef,
                threadId: id,
                turnId: p.turnId,
                viewRef: r.viewRef,
                digest: r.digest,
                byteLength: r.byteLength,
            };
            const result = await adapter.handle(ack);
            if (result.status === "ACKED")
                await event({ kind: "PreModelRequest", threadId: id, turnId: p.turnId });
            return {};
        }
        if (input.hookEventName !== "PreInvocation" || input.invocationNum !== 0) {
            if (history.bindings.has(id))
                await confirm(id, deadlineAt);
            return {};
        }
        if (!input.lastUserInput?.trim() ||
            !Number.isInteger(input.initialNumSteps) ||
            input.initialNumSteps < 1)
            return {};
        // D04 zero-read guard: verify this conversation is explicitly bound BEFORE calling
        // GetConversation metadata or reading history.steps / transcript files!
        const preBound = await rooms.checkBound(id, client, deadlineAt - 15000);
        if (preBound === null) {
            history.bindings.delete(id);
            return {};
        }
        if (!history.bindings.has(id)) {
            const meta = await metadata(settings.discoveryDirectory, id);
            if (settings.requiredTag && !meta.tags?.includes(settings.requiredTag))
                return {};
            history.bindings.set(id, {
                file: input.transcriptPath,
                cwd: input.cwd && isAbsolute(input.cwd) ? input.cwd : join(settings.brainDirectory, id),
                createdAt: meta.createTime,
            });
        }
        const steps = await history.steps(id);
        const turn = [...steps].reverse().find((s) => s.type === "USER_INPUT");
        // A stale initial position could otherwise witness a previous turn's identical output.
        if (!turn || turn.source !== "USER_EXPLICIT" || input.initialNumSteps <= turn.step_index)
            return {};
        const turnId = "ag-step-" + turn.step_index;
        await log(id, "PreInvocation", "NATIVE_BOUNDARY", {
            initial: input.initialNumSteps,
            userStep: turn.step_index,
            lastStep: steps.at(-1)?.step_index,
            matches: turn.content?.includes(input.lastUserInput),
        });
        const checkpoint = steps.filter((s) => s.type === "CHECKPOINT").at(-1)?.step_index ?? -1;
        if (checkpoints.has(id) && checkpoints.get(id) !== checkpoint)
            await event({ kind: "SessionStart", threadId: id, compact: true });
        checkpoints.set(id, checkpoint);
        const request = {
            version: LOCAL_VERSION,
            kind: "EVENT",
            callRef: randomUUID(),
            deadlineAt: deadlineAt - 15000,
            event: {
                kind: "UserPromptSubmit",
                threadId: id,
                turnId,
                prompt: input.lastUserInput,
                receivedAtMs,
                truncated: isUserInputTruncated(turn.content, input.lastUserInput, input.lastUserInputTruncated, turn.truncated_fields),
            },
        };
        const reply = await rooms.handle(request, history, rooms.host(history), client, adapter);
        if (reply.status !== "READY" || !reply.bodyBase64) {
            await log(id, "PreInvocation", "EMPTY_OR_ROOM_NOT_CONNECTED", adapter.resources().counts);
            return {};
        }
        const body = Buffer.from(reply.bodyBase64, "base64").toString("utf8");
        await presence.prepared(id, input.initialNumSteps, body, adapter.nativeDelivery(id, turnId), adapter.outputEvidence(id, turnId)?.n2);
        pending.set(id, { reply, turnId, initial: input.initialNumSteps, body, confirmed: false });
        const begun = await adapter.handle({
            version: LOCAL_VERSION,
            kind: "WRITE_BEGIN",
            callRef: reply.callRef,
            deadlineAt: Math.min(Date.now() + 12000, deadlineAt - 4000),
            handoffRef: reply.handoffRef,
            threadId: id,
            turnId,
            viewRef: reply.viewRef,
            digest: reply.digest,
            byteLength: reply.byteLength,
        });
        if (begun.status !== "WRITE_ALLOWED") {
            await log(id, "PreInvocation", "WRITE_NOT_ADMITTED");
            return {};
        }
        await log(id, "PreInvocation", "CONTEXT_READY");
        return { injectSteps: [{ systemMessage: { systemMessage: body } }] };
    }
    const launch = isolatedLaunch && new AgLaunchBridge(isolatedLaunch, settings.discoveryDirectory, settings.worldRef, adapter, hostEpoch);
    const server = createServer(async (req, res) => {
        const auth = req.headers.authorization;
        const forbidden = Object.keys(req.headers).some((k) => k === "forwarded" || k.startsWith("x-forwarded-") || k === "x-real-ip");
        if (launch && req.method === "POST" && req.url === "/internal/v2/antigravity/launch") {
            req.resume();
            const nonce = req.headers["x-nest-nonce"];
            const mac = req.headers["x-nest-proof"];
            try {
                if (forbidden || req.socket.remoteAddress !== "127.0.0.1" ||
                    typeof nonce !== "string" || !/^[a-f0-9-]{36}$/.test(nonce) ||
                    typeof mac !== "string" || !/^[a-f0-9]{64}$/.test(mac) ||
                    !timingSafeEqual(Buffer.from(mac, "hex"), createHmac("sha256", token).update(nonce + "open").digest()))
                    throw Error();
                launch.open(res, token, nonce);
            }
            catch {
                res.writeHead(403).end();
            }
            return;
        }
        if (req.socket.remoteAddress !== "127.0.0.1" ||
            forbidden ||
            typeof auth !== "string" ||
            !/^Bearer [a-f0-9]{64}$/.test(auth) ||
            !timingSafeEqual(Buffer.from(auth), Buffer.from("Bearer " + token))) {
            req.resume();
            res.writeHead(403).end();
            return;
        }
        if (req.method !== "POST" || req.url !== "/native") {
            req.resume();
            res.writeHead(404).end();
            return;
        }
        try {
            const chunks = [];
            let length = 0;
            for await (const chunk of req) {
                length += chunk.length;
                if (length > 524288)
                    throw Error("AG_TOO_LARGE");
                chunks.push(chunk);
            }
            const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            const receivedAtMs = Date.now();
            const id = value.input.conversationId;
            const work = (queue.get(id) ?? Promise.resolve())
                .catch(() => { })
                .then(() => handle(value.operation, value.input, Math.min(Number.isSafeInteger(value.deadlineAt) ? value.deadlineAt : Date.now() + 90000, Date.now() + 90000), receivedAtMs));
            queue.set(id, work);
            try {
                const result = await work;
                res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(result));
            }
            finally {
                if (queue.get(id) === work)
                    queue.delete(id);
            }
        }
        catch {
            await log("unknown", "Bridge", "INPUT_OR_NATIVE_UNAVAILABLE");
            res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
        }
    });
    server.requestTimeout = 95000;
    await new Promise((yes, no) => {
        server.once("error", no);
        server.listen(settings.port, "127.0.0.1", yes);
    });
    return {
        pauseStore,
        hostEpoch,
        activeLaunches: () => launch?.activeCount() ?? 0,
        async close() {
            launch?.close();
            await rooms.close();
            await adapter.close();
            await emissions.close();
            server.closeAllConnections();
            await new Promise((r) => server.close(() => r()));
        },
    };
}
export function loadSettings(path) {
    return configFile(path);
}
//# sourceMappingURL=daemon.js.map