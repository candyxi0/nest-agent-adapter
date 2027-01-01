import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { CodexHistoryError } from "../v2-source/codex-history/protocol.js";
import { sha } from "./protocol.js";
function errnoCode(error) {
    if (error && typeof error === "object" && "code" in error && typeof error.code === "string") {
        return error.code;
    }
    if (error instanceof SyntaxError)
        return "INVALID_JSON";
    return "IO_ERROR";
}
export const PAUSED_ROOM_MESSAGE = "此房历史已改变，Nest 已暂停采集和记忆辅助。之前保存的内容仍在。请新建独立会话并接入 Nest 后继续。";
export const PAUSED_ROOM_RECOVERY = "请新建独立会话并接入 Nest 后继续；原房历史与已保存记忆均保留，普通聊天不受影响。";
const VALID_REASONS = new Set([
    "MISSING_SOURCE_ROLLOUT",
    "ANCHOR_REMOVED",
    "COMPACTION_BOUNDARY_REMOVED",
    "FORKED_THREAD",
    "COLLECTOR_HISTORY_CONFLICT",
]);
function isMissingRolloutMessage(message) {
    return (/missing\s+source\s+rollout/i.test(message) ||
        /invalid\s+paginated\s+history\s+lineage/i.test(message));
}
/**
 * Strictly classify native branch/rollout divergence errors.
 * Must only be called in the context of a thread/turns/list(cursor:null) or thread/items/list
 * read AFTER thread/read succeeded for the same threadId.
 * Bare -32600 without concrete rollout-missing reason, timeouts, DEADLINE, or SOURCE_UNAVAILABLE
 * MUST return false so transient read failures never permanently pause a room.
 */
export function isMissingSourceRolloutError(error) {
    if (error instanceof CodexHistoryError) {
        if (error.code !== "NATIVE_ERROR")
            return false;
        const failure = error.nativeFailure();
        if (!failure || failure.code !== -32600 || typeof failure.message !== "string")
            return false;
        return isMissingRolloutMessage(failure.message);
    }
    if (error && typeof error === "object") {
        const record = error;
        if (record.code === -32600 && typeof record.message === "string") {
            return isMissingRolloutMessage(record.message);
        }
    }
    return false;
}
function parsePauseRecord(raw, expectedThreadId) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw))
        return null;
    const r = raw;
    if (r.version !== 1 ||
        r.paused !== true ||
        r.threadId !== expectedThreadId ||
        (r.worldRef !== null && typeof r.worldRef !== "string") ||
        (r.sessionRef !== null && typeof r.sessionRef !== "string") ||
        typeof r.reason !== "string" ||
        !VALID_REASONS.has(r.reason) ||
        typeof r.message !== "string" ||
        typeof r.recovery !== "string" ||
        typeof r.pausedAt !== "string") {
        return null;
    }
    return Object.freeze({
        version: 1,
        threadId: r.threadId,
        worldRef: r.worldRef,
        sessionRef: r.sessionRef,
        paused: true,
        reason: r.reason,
        message: r.message,
        recovery: r.recovery,
        pausedAt: r.pausedAt,
    });
}
/**
 * Shared per-room pause registry persisted atomically under `<directory>/paused/<hash>.json`.
 * Zero conversation plaintext is ever persisted.
 * Shared across HookAdapter (recall/delivery), DynamicRooms / ProjectSources (collector),
 * and future FR-04 / FR-05 gates so a paused room is stopped consistently everywhere.
 */
export class RoomPauseStore {
    directory;
    #records = new Map();
    /** Only populated when disk verification proves the pause file genuinely does not exist (ENOENT in a valid/absent paused dir). */
    #loadedNotPaused = new Set();
    /** Tracks rooms paused in memory whose disk write failed, so callers know and retries can persist once disk recovers. */
    #unpersisted = new Map();
    #chains = new Map();
    #listeners = new Set();
    constructor(directory) {
        this.directory = directory;
    }
    onPause(listener) {
        this.#listeners.add(listener);
        return () => {
            this.#listeners.delete(listener);
        };
    }
    #fileFor(threadId) {
        if (!this.directory)
            return null;
        return join(this.directory, "paused", sha(JSON.stringify(["pause", threadId])).slice(7) + ".json");
    }
    #serialize(threadId, action) {
        const prev = this.#chains.get(threadId) ?? Promise.resolve();
        const next = prev.catch(() => { }).then(action);
        this.#chains.set(threadId, next);
        void next.finally(() => {
            if (this.#chains.get(threadId) === next)
                this.#chains.delete(threadId);
        });
        return next;
    }
    async #verifyPauseDirForMissing() {
        if (!this.directory)
            return "OK";
        const dir = join(this.directory, "paused");
        try {
            const st = await lstat(dir);
            return st.isDirectory() ? "OK" : "PAUSE_DIR_NOT_DIRECTORY";
        }
        catch (error) {
            const code = errnoCode(error);
            return code === "ENOENT" ? "OK" : code;
        }
    }
    async #persistRecord(threadId, record) {
        const file = this.#fileFor(threadId);
        if (!file) {
            this.#unpersisted.delete(threadId);
            return { persisted: true, persistError: null };
        }
        let lastError = null;
        await this.#serialize(threadId, async () => {
            const pausedDir = join(this.directory, "paused");
            const temp = file + "." + randomUUID();
            try {
                await mkdir(pausedDir, { recursive: true, mode: 0o700 });
                const st = await lstat(pausedDir);
                if (!st.isDirectory()) {
                    throw Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" });
                }
                await writeFile(temp, JSON.stringify(record, null, 2) + "\n", { flag: "wx", mode: 0o600 });
                await rename(temp, file);
                this.#unpersisted.delete(threadId);
                lastError = null;
            }
            catch (error) {
                lastError = errnoCode(error);
                this.#unpersisted.set(threadId, lastError);
                await rm(temp, { force: true }).catch(() => { });
            }
        });
        const currentError = this.#unpersisted.get(threadId) ?? lastError;
        return { persisted: currentError === null, persistError: currentError };
    }
    /**
     * Authoritatively check a room's pause state without conflating genuine ENOENT with read/parse errors.
     * - NOT_PAUSED: only returned when the file genuinely does not exist (and paused dir is absent or a directory).
     * - PAUSED: confirmed in-memory or valid on-disk pause record (includes `persisted` status).
     * - UNREADABLE: read/parse/schema/directory error; NEVER cached so subsequent calls retry, and callers
     *   MUST NOT treat the room as healthy or permanently diverged.
     */
    async check(threadId) {
        const existing = this.#records.get(threadId);
        if (existing) {
            const persistError = this.#unpersisted.get(threadId) ?? null;
            return {
                status: "PAUSED",
                record: existing,
                persisted: persistError === null,
                persistError,
            };
        }
        if (this.#loadedNotPaused.has(threadId))
            return { status: "NOT_PAUSED" };
        const file = this.#fileFor(threadId);
        if (!file) {
            this.#loadedNotPaused.add(threadId);
            return { status: "NOT_PAUSED" };
        }
        try {
            const raw = await readFile(file, "utf8");
            const parsed = parsePauseRecord(JSON.parse(raw), threadId);
            if (!parsed) {
                return { status: "UNREADABLE", errorCode: "INVALID_PAUSE_RECORD" };
            }
            const current = this.#records.get(threadId) ?? parsed;
            this.#records.set(threadId, current);
            this.#loadedNotPaused.delete(threadId);
            const persistError = this.#unpersisted.get(threadId) ?? null;
            return {
                status: "PAUSED",
                record: current,
                persisted: persistError === null,
                persistError,
            };
        }
        catch (error) {
            const code = errnoCode(error);
            if (code === "ENOENT") {
                // On Windows, readFile under a path blocked by a regular file raises ENOENT;
                // verify the paused directory itself is genuinely absent or a real directory.
                const dirStatus = await this.#verifyPauseDirForMissing();
                if (dirStatus === "OK") {
                    const mem = this.#records.get(threadId);
                    if (mem) {
                        const persistError = this.#unpersisted.get(threadId) ?? null;
                        return {
                            status: "PAUSED",
                            record: mem,
                            persisted: persistError === null,
                            persistError,
                        };
                    }
                    this.#loadedNotPaused.add(threadId);
                    return { status: "NOT_PAUSED" };
                }
                return { status: "UNREADABLE", errorCode: dirStatus };
            }
            return { status: "UNREADABLE", errorCode: code };
        }
    }
    async ensureLoaded(threadId) {
        const checked = await this.check(threadId);
        return checked.status === "PAUSED" ? checked.record : null;
    }
    get(threadId) {
        return this.#records.get(threadId) ?? null;
    }
    isPausedSync(threadId) {
        return this.#records.has(threadId);
    }
    isPersisted(threadId) {
        return this.#records.has(threadId) && !this.#unpersisted.has(threadId);
    }
    persistError(threadId) {
        return this.#unpersisted.get(threadId) ?? null;
    }
    unpersistedRooms() {
        return [...this.#unpersisted.entries()].map(([threadId, errorCode]) => ({
            threadId,
            errorCode,
        }));
    }
    /**
     * Fail-closed boolean gate: returns true for PAUSED and UNREADABLE (without caching UNREADABLE
     * or marking the room permanently paused), and false ONLY for verified NOT_PAUSED.
     */
    async isPaused(threadId) {
        const checked = await this.check(threadId);
        return checked.status !== "NOT_PAUSED";
    }
    list() {
        return [...this.#records.values()];
    }
    async retryPersist(threadId) {
        const record = this.#records.get(threadId);
        if (!record)
            return { persisted: false, persistError: "NOT_PAUSED" };
        if (!this.#unpersisted.has(threadId))
            return { persisted: true, persistError: null };
        return this.#persistRecord(threadId, record);
    }
    async pause(input) {
        const checked = await this.check(input.threadId);
        if (checked.status === "PAUSED") {
            if (checked.persisted) {
                return Object.freeze({ ...checked.record, persisted: true, persistError: null });
            }
            // Retry persistence when an earlier write failed while keeping the original pause record.
            const retried = await this.#persistRecord(input.threadId, checked.record);
            return Object.freeze({
                ...checked.record,
                persisted: retried.persisted,
                persistError: retried.persistError,
            });
        }
        const record = Object.freeze({
            version: 1,
            threadId: input.threadId,
            worldRef: input.worldRef ?? null,
            sessionRef: input.sessionRef ?? null,
            paused: true,
            reason: input.reason,
            message: PAUSED_ROOM_MESSAGE,
            recovery: PAUSED_ROOM_RECOVERY,
            pausedAt: new Date().toISOString(),
        });
        this.#records.set(input.threadId, record);
        this.#loadedNotPaused.delete(input.threadId);
        for (const listener of this.#listeners) {
            try {
                listener(record);
            }
            catch {
                /* Listener failure cannot undo a confirmed pause. */
            }
        }
        const saved = await this.#persistRecord(input.threadId, record);
        return Object.freeze({
            ...record,
            persisted: saved.persisted,
            persistError: saved.persistError,
        });
    }
    async clear(threadId) {
        this.#records.delete(threadId);
        this.#unpersisted.delete(threadId);
        this.#loadedNotPaused.delete(threadId);
        const file = this.#fileFor(threadId);
        if (file) {
            await this.#serialize(threadId, async () => {
                await rm(file, { force: true }).catch(() => { });
            });
        }
    }
    async flush() {
        await Promise.allSettled([...this.#chains.values()]);
    }
}
//# sourceMappingURL=room-pause.js.map