import { realpathSync } from "node:fs";
import { basename, isAbsolute, join, relative } from "node:path";
import { scope } from "../v2-source/model.js";
import { SourceCollector } from "../v2-source/collector.js";
import { emptyReply, HookError, LOCAL_VERSION, record, } from "./protocol.js";
import { isMissingSourceRolloutError, RoomPauseStore } from "./room-pause.js";
function singleLine(value, limit) {
    return Array.from(value.replace(/[\s\p{Cc}\p{Cf}]+/gu, " ").trim())
        .slice(0, limit)
        .join("")
        .trim();
}
export function mainThread(value, id, project) {
    const thread = record(record(value).thread);
    // These are persisted App Server origins. Exec, subAgent, and forked child threads are never
    // admitted or allowed to inherit parent room eligibility, cursors, or delivery history.
    if (thread.id !== id ||
        thread.ephemeral !== false ||
        thread.forkedFromId != null ||
        thread.parentThreadId != null ||
        typeof thread.source !== "string" ||
        !["appServer", "vscode", "cli", "antigravity"].includes(thread.source))
        throw new HookError("PROJECT_SCOPE");
    const rawCwd = thread.cwd;
    if (rawCwd == null || rawCwd === "") {
        if (project)
            throw new HookError("PROJECT_SCOPE");
        return "";
    }
    if (typeof rawCwd !== "string" || !isAbsolute(rawCwd)) {
        if (project)
            throw new HookError("PROJECT_SCOPE");
        return "";
    }
    if (project && relative(project, realpathSync(rawCwd)) !== "")
        throw new HookError("PROJECT_SCOPE");
    return rawCwd;
}
const COLLECTOR_DIVERGENCE_CODES = new Set([
    "CONTENT_CONFLICT",
    "ORDER_CONFLICT",
    "RECOVERY_GAP",
]);
/** A bounded thread/read verifies a new prompt's native identity before granting history scope. */
export class DynamicRooms {
    settings;
    core;
    legacy;
    now;
    onResolved;
    #jobs = new Map();
    #admitted = new Set();
    #probe = new Map();
    #pending = new Map();
    #pauseStore;
    #unsubscribePause;
    #closed = false;
    constructor(settings, core, legacy, now, onResolved, pauseStore) {
        this.settings = settings;
        this.core = core;
        this.legacy = legacy;
        this.now = now;
        this.onResolved = onResolved;
        this.#pauseStore = pauseStore ?? new RoomPauseStore();
        this.#unsubscribePause = this.#pauseStore.onPause((paused) => {
            this.#admitted.delete(paused.threadId);
            this.#jobs.get(paused.threadId)?.abort.abort();
        });
        for (const source of legacy?.sources ?? [])
            this.#admitted.add(source.scope.threadId);
    }
    allows = (id) => !this.#pauseStore.isPausedSync(id) && (this.#admitted.has(id) || this.#probe.has(id));
    #triggerPause(threadId, reason, sessionRef) {
        this.#admitted.delete(threadId);
        this.#jobs.get(threadId)?.abort.abort();
        void this.#pauseStore.pause({
            threadId,
            reason,
            worldRef: this.settings.worldRef,
            sessionRef: sessionRef ?? null,
        });
    }
    host(reader) {
        return {
            request: async (method, input, options) => {
                const id = input.threadId;
                if (typeof id !== "string" || !this.#admitted.has(id) || this.#pauseStore.isPausedSync(id))
                    throw new HookError("PROJECT_SCOPE");
                if (method === "thread/read") {
                    const reply = await reader.request(method, input, options);
                    mainThread(reply, id, this.settings.projectPath);
                    return reply;
                }
                mainThread(await reader.request("thread/read", { threadId: id, includeTurns: false }, options), id, this.settings.projectPath);
                try {
                    return await reader.request(method, input, options);
                }
                catch (error) {
                    if (method === "thread/turns/list" && input.cursor === null) {
                        if (isMissingSourceRolloutError(error)) {
                            this.#triggerPause(id, "MISSING_SOURCE_ROLLOUT");
                        }
                    }
                    throw error;
                }
            },
        };
    }
    seed(host) {
        for (const room of this.legacy?.sources ?? []) {
            void this.#pauseStore.check(room.scope.threadId).then((checked) => {
                if (this.#closed)
                    return;
                if (checked.status === "PAUSED") {
                    this.#admitted.delete(room.scope.threadId);
                    return;
                }
                if (checked.status === "UNREADABLE") {
                    // Do not start collector while pause state is unreadable; retry on future events.
                    return;
                }
                this.#collect(room.scope, host);
            });
        }
    }
    /**
     * D04 zero-read guard: ALWAYS performs a fresh authoritative check on Core BEFORE any
     * local thread/read, thread/turns/list, GetConversation, or history.steps call.
     * Never trusts a positive cached binding across turns so room removal/pause/revocation
     * takes effect immediately on the very next prompt with zero local reads or hint uploads.
     * Returns null if unbound or unavailable; returns undefined ONLY for legacy test doubles
     * that do not implement listBindings.
     */
    async checkBound(id, client, deadlineAt) {
        if (this.#closed)
            return null;
        if (typeof client.listBindings !== "function") {
            return undefined;
        }
        const now = Date.now();
        const resolveTimeoutMs = this.settings.resolveTimeoutMs ?? 3000;
        const timeoutMs = Math.max(1, Math.min(resolveTimeoutMs, deadlineAt - now));
        if (timeoutMs <= 0)
            return null;
        try {
            const snapshot = await client.listBindings({
                signal: AbortSignal.timeout(timeoutMs),
                timeoutMs,
            });
            for (const r of snapshot.rooms) {
                if (r.externalRef === id)
                    return r;
            }
            return null;
        }
        catch {
            return null;
        }
    }
    async handle(request, reader, host, client, adapter) {
        if (this.#closed)
            return emptyReply(request.callRef);
        const reqThread = request.kind === "EVENT" ? request.event.threadId : request.threadId;
        const pauseCheck = await this.#pauseStore.check(reqThread);
        if (pauseCheck.status === "PAUSED") {
            if (!pauseCheck.persisted)
                void this.#pauseStore.retryPersist(reqThread);
            this.#deactivate(reqThread, adapter);
            return request.kind === "EVENT"
                ? emptyReply(request.callRef)
                : { version: LOCAL_VERSION, callRef: request.callRef, status: "UNKNOWN" };
        }
        if (pauseCheck.status === "UNREADABLE") {
            return request.kind === "EVENT"
                ? emptyReply(request.callRef)
                : { version: LOCAL_VERSION, callRef: request.callRef, status: "UNKNOWN" };
        }
        if (request.kind !== "EVENT" || request.event.kind !== "UserPromptSubmit")
            return adapter.handle(request);
        const event = request.event;
        const title = singleLine(event.prompt.split(/[\r\n\u2028\u2029]/u, 1)[0], 24);
        if (!event.prompt.trim() || Date.now() >= request.deadlineAt)
            return emptyReply(request.callRef);
        const id = event.threadId;
        const previous = this.#pending.get(id) ?? Promise.resolve();
        const admitted = previous
            .catch(() => { })
            .then(async () => {
            if (this.#closed || Date.now() >= request.deadlineAt)
                return;
            // D04: Verify explicit binding BEFORE any local history/thread read or title/workspace upload.
            const preBound = await this.checkBound(id, client, request.deadlineAt);
            if (preBound === null) {
                this.#deactivate(id, adapter);
                return;
            }
            const resolveTimeoutMs = this.settings.resolveTimeoutMs ?? 3000;
            const limit = Math.max(1, Math.min(5000 + resolveTimeoutMs, request.deadlineAt - Date.now()));
            const signal = AbortSignal.timeout(limit);
            this.#probe.set(id, (this.#probe.get(id) ?? 0) + 1);
            let cwd;
            try {
                const identity = await reader.request("thread/read", { threadId: id, includeTurns: false }, { signal });
                cwd = mainThread(identity, id, this.settings.projectPath);
            }
            finally {
                const count = (this.#probe.get(id) ?? 1) - 1;
                if (count === 0)
                    this.#probe.delete(id);
                else
                    this.#probe.set(id, count);
            }
            // D04: Rooms are manually bound with explicit display names; never upload prompt titleHint
            // or workspaceHint during resolve.
            void title;
            void basename(cwd);
            const room = await client.resolveRoom({
                externalRef: id,
            }, {
                signal,
                timeoutMs: Math.max(1, Math.min(resolveTimeoutMs, request.deadlineAt - Date.now())),
            });
            await this.onResolved?.(id, event.turnId, room);
            const firstWritableTurn = preBound && preBound.historyPolicy === "IMPORT_HISTORY" ? undefined : event.turnId;
            await this.#apply(id, firstWritableTurn, room, host, adapter, request.deadlineAt);
        });
        this.#pending.set(id, admitted);
        try {
            await admitted;
        }
        catch {
            this.#deactivate(id, adapter);
            return emptyReply(request.callRef);
        }
        finally {
            if (this.#pending.get(id) === admitted)
                this.#pending.delete(id);
        }
        return adapter.handle(request);
    }
    async #apply(id, firstWritableTurn, room, host, adapter, deadline) {
        const pauseCheck = await this.#pauseStore.check(id);
        if (this.#closed || room.mode === "PENDING_APPROVAL" || room.mode === "DISABLED" || pauseCheck.status === "PAUSED") {
            this.#deactivate(id, adapter);
            return;
        }
        if (pauseCheck.status === "UNREADABLE") {
            this.#jobs.get(id)?.abort.abort();
            return;
        }
        const binding = scope({
            worldRef: this.settings.worldRef,
            threadId: id,
            sourceId: room.sourceId,
            sourceRef: room.sourceRef,
            sourceVersion: room.sourceVersion,
        });
        this.#admitted.add(id);
        if (room.mode === "READ_WRITE")
            this.#collect(binding, host, firstWritableTurn);
        else
            this.#jobs.get(id)?.abort.abort();
        await adapter.admitRoom(id, room.sessionRef, binding, deadline);
    }
    #deactivate(id, adapter) {
        this.#admitted.delete(id);
        this.#jobs.get(id)?.abort.abort();
        adapter.forgetRoom(id);
    }
    #collect(binding, host, firstWritableTurn) {
        if (this.#closed)
            return;
        const id = binding.threadId;
        const prior = this.#jobs.get(id);
        if (prior && !prior.abort.signal.aborted)
            return;
        const abort = new AbortController();
        const saved = this.legacy?.sources.find((source) => source.scope.threadId === id && source.scope.sourceId === binding.sourceId);
        const job = {
            abort,
            work: (prior?.work ?? Promise.resolve())
                .then(async () => {
                if (abort.signal.aborted)
                    return;
                const collector = new SourceCollector({
                    scope: binding,
                    host,
                    coreOrigin: this.core.origin,
                    tokenFile: this.core.tokenFile,
                    firstWritableTurn,
                    checkpointFile: saved?.checkpointFile ??
                        join(this.settings.checkpointDirectory, binding.sourceId + ".json"),
                    intervalMs: this.settings.intervalMs,
                    ioTimeoutMs: this.settings.ioTimeoutMs,
                    ...(this.now ? { now: this.now } : {}),
                });
                await collector.run(abort.signal, (status) => {
                    job.status = status;
                    if (COLLECTOR_DIVERGENCE_CODES.has(status.code)) {
                        this.#triggerPause(id, "COLLECTOR_HISTORY_CONFLICT");
                    }
                });
            })
                .catch(() => {
                job.status = {
                    code: "SOURCE_UNAVAILABLE",
                    acceptedUnits: 0,
                    notificationSequence: 0,
                    diagnostics: [],
                };
            })
                .finally(() => {
                if (this.#jobs.get(id) === job)
                    this.#jobs.delete(id);
            }),
        };
        this.#jobs.set(id, job);
    }
    resources() {
        const jobs = [...this.#jobs.values()];
        return {
            active: jobs.filter((job) => !job.abort.signal.aborted).length,
            rooms: jobs.map((job) => ({
                code: job.status?.code ?? "STARTING",
                acceptedUnits: job.status?.acceptedUnits ?? 0,
                notificationSequence: job.status?.notificationSequence ?? 0,
            })),
            pausedRooms: this.#pauseStore.list(),
        };
    }
    async close() {
        this.#closed = true;
        this.#unsubscribePause();
        const jobs = [...this.#jobs.values()];
        jobs.forEach((job) => job.abort.abort());
        await Promise.allSettled([
            ...jobs.map((job) => job.work),
            ...this.#pending.values(),
            this.#pauseStore.flush(),
        ]);
        this.#admitted.clear();
        this.#probe.clear();
    }
}
//# sourceMappingURL=dynamic-rooms.js.map