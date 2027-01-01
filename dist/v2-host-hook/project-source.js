import { realpathSync } from "node:fs";
import { isAbsolute, relative } from "node:path";
import { SourceCollector } from "../v2-source/collector.js";
import { CoreClient } from "../v2-source/core.js";
import { Budget } from "../v2-source/budget.js";
import { HookError, record } from "./protocol.js";
import { isMissingSourceRolloutError } from "./room-pause.js";
const COLLECTOR_DIVERGENCE_CODES = new Set([
    "CONTENT_CONFLICT",
    "ORDER_CONFLICT",
    "RECOVERY_GAP",
]);
/** Native identity supplies cwd. The configured path and explicit room IDs grant the read scope. */
export function projectHost(rpc, settings, pauseStore) {
    const project = realpathSync(settings.projectPath), allowed = new Set(settings.sources.map((s) => s.scope.threadId)), worlds = new Map(settings.sources.map((s) => [s.scope.threadId, s.scope.worldRef]));
    const checked = (value, threadId) => {
        const thread = record(record(value).thread);
        if (thread.id !== threadId ||
            thread.forkedFromId != null ||
            thread.parentThreadId != null ||
            typeof thread.cwd !== "string" ||
            !isAbsolute(thread.cwd) ||
            relative(project, realpathSync(thread.cwd)) !== "")
            throw new HookError("PROJECT_SCOPE");
    };
    return {
        request: async (method, params, options) => {
            const id = params.threadId;
            if (typeof id !== "string" || !allowed.has(id))
                throw new HookError("PROJECT_SCOPE");
            if (method === "thread/read") {
                const reply = await rpc.request(method, params, options);
                checked(reply, id);
                return reply;
            }
            checked(await rpc.request("thread/read", { threadId: id, includeTurns: false }, options), id);
            try {
                return await rpc.request(method, params, options);
            }
            catch (error) {
                if (pauseStore &&
                    method === "thread/turns/list" &&
                    params.cursor === null &&
                    isMissingSourceRolloutError(error)) {
                    void pauseStore.pause({
                        threadId: id,
                        reason: "MISSING_SOURCE_ROLLOUT",
                        worldRef: worlds.get(id) ?? null,
                    });
                }
                throw error;
            }
        },
    };
}
export async function startSources(settings, rpc, coreOrigin, now, pauseStore) {
    const controller = new AbortController();
    const roomControllers = new Map();
    const retryControllers = new Map();
    const startedCollectors = new Set();
    const states = new Map();
    const unsubscribe = pauseStore?.onPause((paused) => {
        retryControllers.get(paused.threadId)?.abort();
        retryControllers.delete(paused.threadId);
        roomControllers.get(paused.threadId)?.abort();
        const prev = states.get(paused.threadId);
        if (prev) {
            states.set(paused.threadId, {
                code: "HISTORY_PAUSED",
                acceptedUnits: prev.acceptedUnits,
                notificationSequence: prev.notificationSequence,
            });
        }
    });
    for (const source of settings.sources) {
        // Actual Source registration is checked before the collector's first read or durable position.
        await new CoreClient(coreOrigin, source.tokenFile, source.scope).state(new Budget(1, 1, settings.ioTimeoutMs));
        const pauseCheck = pauseStore
            ? await pauseStore.check(source.scope.threadId)
            : { status: "NOT_PAUSED" };
        states.set(source.scope.threadId, {
            code: pauseCheck.status === "PAUSED"
                ? "HISTORY_PAUSED"
                : pauseCheck.status === "UNREADABLE"
                    ? "PAUSE_STATE_UNVERIFIED"
                    : "STARTING",
            acceptedUnits: 0,
            notificationSequence: 0,
        });
    }
    const sleepAbortable = (ms, signal) => new Promise((resolve) => {
        if (signal.aborted) {
            resolve();
            return;
        }
        const onAbort = () => {
            clearTimeout(timer);
            resolve();
        };
        const timer = setTimeout(() => {
            signal.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal.addEventListener("abort", onAbort, { once: true });
    });
    const runCollector = (source) => {
        const threadId = source.scope.threadId;
        if (controller.signal.aborted || startedCollectors.has(threadId))
            return Promise.resolve();
        if (pauseStore?.isPausedSync(threadId)) {
            states.set(threadId, {
                code: "HISTORY_PAUSED",
                acceptedUnits: 0,
                notificationSequence: 0,
            });
            return Promise.resolve();
        }
        startedCollectors.add(threadId);
        const roomAbort = new AbortController();
        roomControllers.set(threadId, roomAbort);
        states.set(threadId, {
            code: "STARTING",
            acceptedUnits: 0,
            notificationSequence: 0,
        });
        const signal = AbortSignal.any([controller.signal, roomAbort.signal]);
        return new SourceCollector({
            ...source,
            host: rpc,
            coreOrigin,
            intervalMs: settings.intervalMs,
            ioTimeoutMs: settings.ioTimeoutMs,
            ...(now ? { now } : {}),
        })
            .run(signal, (result) => {
            if (COLLECTOR_DIVERGENCE_CODES.has(result.code)) {
                roomAbort.abort();
                void pauseStore?.pause({
                    threadId,
                    reason: "COLLECTOR_HISTORY_CONFLICT",
                    worldRef: source.scope.worldRef,
                });
                states.set(threadId, {
                    code: "HISTORY_PAUSED",
                    acceptedUnits: result.acceptedUnits,
                    notificationSequence: result.notificationSequence,
                });
                return;
            }
            states.set(threadId, {
                code: pauseStore?.isPausedSync(threadId) ? "HISTORY_PAUSED" : result.code,
                acceptedUnits: result.acceptedUnits,
                notificationSequence: result.notificationSequence,
            });
        })
            .catch(() => {
            states.set(threadId, {
                code: pauseStore?.isPausedSync(threadId) ? "HISTORY_PAUSED" : "SOURCE_UNAVAILABLE",
                acceptedUnits: 0,
                notificationSequence: 0,
            });
        });
    };
    const watchUnverifiedThenRun = async (source) => {
        const threadId = source.scope.threadId;
        const retryAbort = new AbortController();
        retryControllers.set(threadId, retryAbort);
        const waitSignal = AbortSignal.any([controller.signal, retryAbort.signal]);
        try {
            while (!waitSignal.aborted && !startedCollectors.has(threadId)) {
                await sleepAbortable(settings.intervalMs, waitSignal);
                if (waitSignal.aborted || startedCollectors.has(threadId))
                    return;
                const check = pauseStore
                    ? await pauseStore.check(threadId)
                    : { status: "NOT_PAUSED" };
                if (waitSignal.aborted || startedCollectors.has(threadId))
                    return;
                if (check.status === "PAUSED") {
                    states.set(threadId, {
                        code: "HISTORY_PAUSED",
                        acceptedUnits: 0,
                        notificationSequence: 0,
                    });
                    return;
                }
                if (check.status === "NOT_PAUSED") {
                    retryControllers.delete(threadId);
                    await runCollector(source);
                    return;
                }
                states.set(threadId, {
                    code: "PAUSE_STATE_UNVERIFIED",
                    acceptedUnits: 0,
                    notificationSequence: 0,
                });
            }
        }
        finally {
            if (retryControllers.get(threadId) === retryAbort) {
                retryControllers.delete(threadId);
            }
        }
    };
    const jobs = [];
    for (const source of settings.sources) {
        const initialCode = states.get(source.scope.threadId)?.code;
        if (initialCode === "HISTORY_PAUSED")
            continue;
        if (initialCode === "PAUSE_STATE_UNVERIFIED") {
            jobs.push(watchUnverifiedThenRun(source));
            continue;
        }
        jobs.push(runCollector(source));
    }
    return {
        resources: () => ({
            active: controller.signal.aborted
                ? 0
                : [...roomControllers.values()].filter((c) => !c.signal.aborted).length,
            rooms: [...states.values()],
            ...(pauseStore ? { pausedRooms: pauseStore.list() } : {}),
        }),
        close: async () => {
            unsubscribe?.();
            controller.abort();
            for (const retryAbort of retryControllers.values())
                retryAbort.abort();
            for (const roomAbort of roomControllers.values())
                roomAbort.abort();
            await Promise.allSettled(jobs);
        },
    };
}
//# sourceMappingURL=project-source.js.map