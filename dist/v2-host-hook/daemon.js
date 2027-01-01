import { HostClient } from "../v2-host-client/index.js";
import { CodexHistoryReader } from "../v2-source/codex-history/reader.js";
import { CodexHistoryError } from "../v2-source/codex-history/protocol.js";
import { HookAdapter } from "./adapter.js";
import { absolute, configFile, credential, port, startBridge } from "./local.js";
import { HookError, emptyReply, record, text } from "./protocol.js";
import { projectHost, startSources } from "./project-source.js";
import { realpathSync, lstatSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { scope as sourceScope } from "../v2-source/model.js";
import { EmissionQueue } from "../v2-host-emission/client.js";
import { DynamicRooms } from "./dynamic-rooms.js";
import { RoomPauseStore } from "./room-pause.js";
import { LaunchSessionRegistry, verifyCodexBinaryAndVersion } from "./host-launch-guard.js";
import { CodexLaunchBridge } from "./codex-launch.js";
function integer(v, min, max) {
    if (!Number.isInteger(v) || v < min || v > max)
        throw new HookError("CONFIGURATION");
    return v;
}
export function loadDaemonConfig(filename) {
    try {
        const v = configFile(filename), core = record(v.core), history = record(v.history);
        let roomDiscovery;
        if (v.roomDiscovery !== undefined) {
            const discovery = record(v.roomDiscovery);
            const worldRef = text(discovery.worldRef, 128), checkpointDirectory = realpathSync(absolute(discovery.checkpointDirectory));
            if (!/^world:[a-z0-9-]+$/.test(worldRef) || !lstatSync(checkpointDirectory).isDirectory())
                throw Error();
            const projectPath = discovery.projectPath === undefined
                ? undefined
                : realpathSync(absolute(discovery.projectPath));
            if (projectPath && !lstatSync(projectPath).isDirectory())
                throw Error();
            roomDiscovery = {
                worldRef,
                checkpointDirectory,
                intervalMs: integer(discovery.intervalMs, 100, 3600000),
                ioTimeoutMs: integer(discovery.ioTimeoutMs, 100, 30000),
                resolveTimeoutMs: integer(discovery.resolveTimeoutMs ?? 3000, 100, 15000),
                ...(projectPath ? { projectPath } : {}),
            };
        }
        const configuredRooms = v.rooms ?? (roomDiscovery ? [] : undefined);
        if (typeof v.enabled !== "boolean" ||
            !Array.isArray(configuredRooms) ||
            (!roomDiscovery && !configuredRooms.length) ||
            configuredRooms.length > 16)
            throw Error();
        const rooms = configuredRooms.map((x) => {
            const r = record(x);
            const threadId = text(r.threadId, 160), sessionRef = text(r.sessionRef, 128);
            if (!/^[a-zA-Z0-9:-]+$/.test(threadId) || !/^session:[a-z0-9-]+$/.test(sessionRef))
                throw Error();
            return { threadId, sessionRef };
        });
        if (new Set(rooms.map((r) => r.threadId)).size !== rooms.length ||
            new Set(rooms.map((r) => r.sessionRef)).size !== rooms.length)
            throw Error();
        const listenOrigin = text(v.listenOrigin, 128);
        port(listenOrigin);
        const origin = text(core.origin, 128);
        port(origin);
        if (listenOrigin === origin)
            throw Error();
        const hookTokenFile = absolute(v.hookTokenFile), tokenFile = absolute(core.tokenFile);
        if (credential(hookTokenFile) === credential(tokenFile))
            throw Error();
        const hookTimeoutMs = integer(v.hookTimeoutMs, 100, 125000), exitReserveMs = integer(v.exitReserveMs, 20, 2000);
        if (exitReserveMs >= hookTimeoutMs / 2)
            throw Error();
        const executableSha256 = text(history.executableSha256, 64);
        if (!/^[a-f0-9]{64}$/.test(executableSha256))
            throw Error();
        let projectSources;
        if (v.projectSources !== undefined) {
            const sourcesConfig = record(v.projectSources), projectPath = realpathSync(absolute(sourcesConfig.projectPath));
            if (!lstatSync(projectPath).isDirectory() ||
                (sourcesConfig.sourceExclusionEnabled !== undefined &&
                    typeof sourcesConfig.sourceExclusionEnabled !== "boolean") ||
                rooms.length > 2 ||
                !Array.isArray(sourcesConfig.sources) ||
                sourcesConfig.sources.length !== rooms.length)
                throw Error();
            const tokens = new Set([credential(hookTokenFile), credential(tokenFile)]), ids = new Set(), refs = new Set(), checkpoints = new Set();
            const sources = sourcesConfig.sources.map((value) => {
                const s = record(value), scope = sourceScope(record(s.scope)), checkpointFile = absolute(s.checkpointFile), sourceTokenFile = absolute(s.tokenFile);
                if (!rooms.some((r) => r.threadId === scope.threadId && r.sessionRef === s.sessionRef) ||
                    ids.has(scope.sourceId) ||
                    refs.has(scope.sourceRef) ||
                    checkpoints.has(checkpointFile) ||
                    tokens.has(credential(sourceTokenFile)) ||
                    !lstatSync(dirname(checkpointFile)).isDirectory())
                    throw Error();
                ids.add(scope.sourceId);
                refs.add(scope.sourceRef);
                checkpoints.add(checkpointFile);
                tokens.add(credential(sourceTokenFile));
                return { scope, checkpointFile, tokenFile: sourceTokenFile };
            });
            if (new Set(sources.map((s) => s.scope.threadId)).size !== rooms.length ||
                new Set(sources.map((s) => s.scope.worldRef)).size !== (rooms.length ? 1 : 0))
                throw Error();
            projectSources = {
                projectPath,
                sources,
                intervalMs: integer(sourcesConfig.intervalMs, 100, 3600000),
                ioTimeoutMs: integer(sourcesConfig.ioTimeoutMs, 100, 30000),
                ...(sourcesConfig.sourceExclusionEnabled === true ? { sourceExclusionEnabled: true } : {}),
            };
        }
        let emissions;
        if (v.emissions !== undefined) {
            const e = record(v.emissions);
            if (Object.keys(e).length !== 1 || typeof e.enabled !== "boolean")
                throw Error();
            emissions = { enabled: e.enabled };
        }
        let mcpLaunch;
        if (v.mcpLaunch !== undefined) {
            const m = record(v.mcpLaunch);
            const cfgPath = absolute(m.config);
            const worldRef = m.worldRef === undefined ? undefined : text(m.worldRef, 128);
            if (worldRef !== undefined && !/^world:[a-z0-9-]+$/.test(worldRef))
                throw Error();
            mcpLaunch = { config: cfgPath, ...(worldRef ? { worldRef } : {}) };
        }
        return {
            enabled: v.enabled,
            directPhrasesFile: v.directPhrasesFile,
            remoteRecovery: v.remoteRecovery === true,
            topicTimeoutMs: integer(v.topicTimeoutMs ?? 1500, 100, 15000),
            maxContextBytes: integer(v.maxContextBytes ?? 8192, 1, 8192),
            admissionTimeoutMs: integer(v.admissionTimeoutMs ?? 1000, 100, 15000),
            controlTimeoutMs: integer(v.controlTimeoutMs ?? 5000, 100, 15000),
            sourceRangeTimeoutMs: integer(v.sourceRangeTimeoutMs ?? 3000, 100, 5000),
            modelReceiptTimeoutMs: integer(v.modelReceiptTimeoutMs ?? 5000, 100, 15000),
            retryModelReceipts: v.retryModelReceipts === true,
            firstTopicsDirectory: v.firstTopicsDirectory === undefined ? undefined : absolute(v.firstTopicsDirectory),
            listenOrigin,
            hookTokenFile,
            rooms,
            hookTimeoutMs,
            exitReserveMs,
            modelObservationMs: integer(v.modelObservationMs, 1, 300000),
            core: { origin, tokenFile, timeoutMs: integer(core.timeoutMs, 1, 125000) },
            history: {
                executable: absolute(history.executable),
                executableSha256,
                sqliteHome: absolute(history.sqliteHome),
                runtimeParent: absolute(history.runtimeParent),
                requestTimeoutMs: integer(history.requestTimeoutMs, 1, 15000),
            },
            ...(projectSources ? { projectSources } : {}),
            ...(roomDiscovery ? { roomDiscovery, dynamicRooms: true } : {}),
            ...(emissions ? { emissions } : {}),
            ...(v.hostAppVersion !== undefined ? { hostAppVersion: text(v.hostAppVersion, 64) } : {}),
            ...(mcpLaunch ? { mcpLaunch } : {}),
        };
    }
    catch {
        throw new HookError("CONFIGURATION");
    }
}
export async function runDaemon(config, injected, trustedTestClock) {
    if (credential(config.hookTokenFile) === credential(config.core.tokenFile))
        throw new HookError("CONFIGURATION");
    const allowed = new Set(config.rooms.map((r) => r.threadId));
    const firstTopicsDirectory = config.firstTopicsDirectory ??
        join(config.roomDiscovery?.checkpointDirectory ?? config.history.runtimeParent, "first-topic-deliveries");
    const pauseStore = new RoomPauseStore(firstTopicsDirectory);
    const hostEpoch = randomUUID();
    let verifiedBinarySha256 = null;
    let verifiedAppVersion = null;
    if (!injected && config.enabled && config.hostAppVersion) {
        const verified = verifyCodexBinaryAndVersion(config.history.executable, config.history.executableSha256, config.hostAppVersion);
        verifiedBinarySha256 = verified.sha256;
        verifiedAppVersion = verified.appVersion;
    }
    const launchSessions = new LaunchSessionRegistry(hostEpoch, "CODEX", verifiedAppVersion ?? config.hostAppVersion ?? "UNVERIFIED", verifiedBinarySha256);
    const client = new HostClient(config.core);
    const dynamic = config.roomDiscovery
        ? new DynamicRooms(config.roomDiscovery, config.core, config.projectSources, trustedTestClock, undefined, pauseStore)
        : undefined;
    let reader;
    let adapter;
    let emissions;
    let ready = false;
    let sources;
    let admittedHost;
    let bridge;
    let codexLaunch;
    if (config.mcpLaunch && verifiedBinarySha256 && verifiedAppVersion) {
        const launchWorldRef = config.mcpLaunch.worldRef ??
            config.roomDiscovery?.worldRef ??
            config.projectSources?.sources[0]?.scope.worldRef;
        if (!launchWorldRef || !/^world:[a-z0-9-]+$/.test(launchWorldRef)) {
            throw new HookError("CONFIGURATION");
        }
        codexLaunch = new CodexLaunchBridge({
            executable: config.history.executable,
            executableSha256: verifiedBinarySha256,
            configPath: config.mcpLaunch.config,
            worldRef: launchWorldRef,
        }, launchSessions, () => ({ ready, enabled: config.enabled, adapter }));
    }
    let closing;
    const close = () => (closing ??= (async () => {
        ready = false;
        codexLaunch?.close();
        launchSessions.revokeAll();
        await Promise.allSettled([sources?.close(), dynamic?.close()]);
        const [engine, emission, history, listener] = await Promise.allSettled([
            adapter?.close() ?? client.close(),
            emissions?.close(),
            reader?.close?.(),
            bridge?.close(),
        ]);
        const stop = history.status === "fulfilled" ? history.value : null;
        const confirmed = engine.status === "fulfilled" &&
            emission.status === "fulfilled" &&
            listener.status === "fulfilled" &&
            history.status === "fulfilled" &&
            (!stop ||
                typeof stop !== "object" ||
                !("status" in stop) ||
                stop.status === "CLOSED");
        return {
            status: confirmed ? "CLOSED" : "STOP_UNCONFIRMED",
            adapter: adapter?.resources() ?? null,
            bridge: bridge?.resources() ?? null,
            readerStop: stop ?? null,
            sources: dynamic?.resources() ?? sources?.resources() ?? null,
        };
    })());
    try {
        // Own the port before requesting a Core owner that could retire a live instance.
        bridge = await startBridge({
            origin: config.listenOrigin,
            tokenFile: config.hookTokenFile,
            timeoutMs: config.hookTimeoutMs,
        }, async (request) => {
            if (request.kind === "EVENT" && request.event.kind === "UserPromptSubmit")
                request = { ...request, event: { ...request.event, receivedAtMs: Date.now() } };
            if (!ready || !adapter || !config.enabled)
                return emptyReply(request.callRef);
            if (dynamic)
                return dynamic.handle(request, reader, admittedHost, client, adapter);
            if (config.projectSources &&
                request.kind === "EVENT" &&
                request.event.kind !== "SessionStart") {
                if (!allowed.has(request.event.threadId))
                    return emptyReply(request.callRef);
                const pauseCheck = await pauseStore.check(request.event.threadId);
                if (pauseCheck.status !== "NOT_PAUSED") {
                    if (pauseCheck.status === "PAUSED" && !pauseCheck.persisted) {
                        void pauseStore.retryPersist(request.event.threadId);
                    }
                    return emptyReply(request.callRef);
                }
                const check = new AbortController(), timer = setTimeout(() => check.abort(), Math.min(config.hookTimeoutMs, 5000));
                try {
                    await admittedHost.request("thread/read", { threadId: request.event.threadId, includeTurns: false }, { signal: check.signal });
                }
                catch (error) {
                    // Only invalidate credentials on authoritative scope/identity violations.
                    // Transient preflight timeouts skip this turn without erasing verified continuity state.
                    if (error instanceof HookError && error.code === "PROJECT_SCOPE") {
                        await adapter.invalidateRoom(request.event.threadId);
                    }
                    return emptyReply(request.callRef);
                }
                finally {
                    clearTimeout(timer);
                }
            }
            return adapter.handle(request);
        }, async (query) => {
            const verified = launchSessions.verifyAndBind({
                launchSessionId: query.launchSessionId,
                launchProof: query.launchProof,
                clientPid: query.clientPid,
            });
            if (!verified.ok) {
                return { status: 403 };
            }
            if (!ready || !adapter || !config.enabled) {
                return {
                    status: 200,
                    body: {
                        version: "nest.host-room-state.v1",
                        hostPlatform: "CODEX",
                        hostAppVersion: launchSessions.verifiedAppVersion,
                        hostEpoch,
                        launchSessionVerified: true,
                        closed: !ready,
                        enabled: config.enabled,
                        pauseStatus: "NOT_PAUSED",
                        pausePersisted: null,
                        bindingValid: false,
                        roomBindingEpoch: null,
                        binding: null,
                    },
                };
            }
            const live = await adapter.inspectRoomLiveState(query.externalRef);
            const worldMatches = !live.binding || live.binding.worldRef === verified.worldRef;
            return {
                status: 200,
                body: {
                    version: "nest.host-room-state.v1",
                    hostPlatform: "CODEX",
                    hostAppVersion: launchSessions.verifiedAppVersion,
                    hostEpoch,
                    launchSessionVerified: true,
                    ...live,
                    bindingValid: live.bindingValid && worldMatches,
                    roomBindingEpoch: worldMatches ? live.roomBindingEpoch : null,
                    binding: worldMatches ? live.binding : null,
                },
            };
        }, codexLaunch
            ? (res, token, nonce) => {
                codexLaunch.open(res, token, nonce);
            }
            : undefined);
        reader =
            injected ??
                (config.enabled
                    ? await CodexHistoryReader.open({
                        ...config.history,
                        isThreadAllowed: dynamic?.allows ?? ((id) => allowed.has(id)),
                    })
                    : {
                        request: async () => {
                            throw new HookError("DISABLED");
                        },
                    });
        const host = dynamic
            ? dynamic.host(reader)
            : config.projectSources
                ? projectHost(reader, config.projectSources, pauseStore)
                : reader;
        admittedHost = host;
        if (config.enabled && config.emissions?.enabled)
            emissions = new EmissionQueue(config.core);
        adapter = new HookAdapter({
            ...config,
            dynamicRooms: dynamic !== undefined,
            firstTopicsDirectory,
        }, client, host, emissions, config.projectSources?.sourceExclusionEnabled === true
            ? config.projectSources.sources.map(({ scope }) => scope)
            : [], undefined, undefined, pauseStore);
        await adapter.start();
        if (dynamic && config.enabled)
            dynamic.seed(host);
        else if (config.projectSources)
            sources = await startSources(config.projectSources, host, config.core.origin, trustedTestClock, pauseStore);
        ready = true;
    }
    catch (error) {
        await close();
        if (error instanceof CodexHistoryError && error.code === "STOP_UNCONFIRMED")
            throw new HookError("STOP_UNCONFIRMED");
        throw new HookError("STARTUP");
    }
    return {
        close,
        pauseStore,
        hostEpoch,
        launchSessions,
        activeLaunches: () => launchSessions.activeCount(),
        resources: () => ({
            adapter: adapter.resources(),
            bridge: bridge.resources(),
            sources: dynamic?.resources() ?? sources?.resources() ?? null,
        }),
    };
}
//# sourceMappingURL=daemon.js.map