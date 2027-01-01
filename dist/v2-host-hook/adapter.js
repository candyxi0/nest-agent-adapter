import { boardDivergence, boundedBoard, compose, matches, updateFor, loadConfirmation, } from "./board.js";
import { randomUUID } from "node:crypto";
import { mkdir, writeFile, rename, rm } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { HostClientError } from "../v2-host-client/index.js";
import { HOST_VERSION, SOURCE_EXCLUSION_VERSION } from "../v2-host-client/index.js";
import { nearby, turnMeta } from "./nearby.js";
import { loadDirectMatcher } from "./direct.js";
import { SourceObservation } from "./source-exclusion.js";
import { RoomSegmentWindow, SegmentWindowStore, } from "./segment-window.js";
import { RoomPauseStore } from "./room-pause.js";
import { LOCAL_VERSION, MAX_CONTEXT_BYTES, emptyReply, reference, sha, turnReference, modelIdentity, modelRequestIdentity, } from "./protocol.js";
export function buildRecallDedupInputs(input) {
    if (!input.continuityVerified) {
        return { exactCurrentSet: new Set(), recovered: [], previousSegmentRefs: [] };
    }
    const carriedFullRefs = new Set(input.carriedFullRefs);
    const recovered = input.windowCurrentRefs.filter((ref) => !carriedFullRefs.has(ref));
    const exactCurrentSet = new Set([
        ...carriedFullRefs,
        ...input.windowCurrentRefs,
        ...(input.nativeFullRevisions ?? []),
    ]);
    const previousSegmentRefs = [
        ...new Set([...input.windowPreviousRefs, ...(input.nativePreviousFullRevisions ?? [])]),
    ]
        .filter((ref) => !exactCurrentSet.has(ref))
        .slice(-128);
    return { exactCurrentSet, recovered, previousSegmentRefs };
}
/** One process owns one B3 client and one injected read-only RPC; no native discovery or trust writes. */
export class HookAdapter {
    diagnostic;
    nativePresence;
    statusBlock;
    #rooms = new Map();
    #client;
    #rpc;
    #settings;
    #direct;
    #emissions;
    #pauseStore;
    #unsubscribePause;
    #owner = "";
    #closed = false;
    #invalidatedRooms = new Set();
    #reconnecting;
    #boardWrites = new Map();
    #pending = new Set();
    #counts = { ready: 0, acknowledged: 0, modeled: 0, carried: 0, unknown: 0, cancelled: 0 };
    constructor(settings, client, rpc, emissions, sources = [], diagnostic, nativePresence, pauseStore, statusBlock) {
        this.diagnostic = diagnostic;
        this.nativePresence = nativePresence;
        this.statusBlock = statusBlock;
        if (!settings ||
            !Array.isArray(settings.rooms) ||
            (!settings.dynamicRooms && !settings.rooms.length) ||
            settings.rooms.length > 16 ||
            new Set(settings.rooms.map((r) => r.threadId)).size !== settings.rooms.length ||
            new Set(settings.rooms.map((r) => r.sessionRef)).size !== settings.rooms.length ||
            settings.rooms.some((r) => typeof r.threadId !== "string" ||
                !r.threadId.length ||
                typeof r.sessionRef !== "string" ||
                !/^session:[a-z0-9-]+$/.test(r.sessionRef)) ||
            !Number.isInteger(settings.hookTimeoutMs) ||
            settings.hookTimeoutMs < 100 ||
            settings.hookTimeoutMs > 125000 ||
            !Number.isInteger(settings.exitReserveMs) ||
            settings.exitReserveMs < 20 ||
            settings.exitReserveMs >= settings.hookTimeoutMs / 2 ||
            (settings.maxContextBytes !== undefined && (!Number.isSafeInteger(settings.maxContextBytes) ||
                settings.maxContextBytes < 1 || settings.maxContextBytes > MAX_CONTEXT_BYTES)) ||
            !Number.isInteger(settings.modelObservationMs) ||
            settings.modelObservationMs < 1 ||
            settings.modelObservationMs > 300000 ||
            (settings.firstTopicsDirectory !== undefined && !isAbsolute(settings.firstTopicsDirectory)))
            throw Error("NEST_HOOK_CONFIGURATION");
        this.#settings = structuredClone(settings);
        this.#direct = loadDirectMatcher(settings.directPhrasesFile);
        this.#client = client;
        this.#rpc = rpc;
        this.#emissions = emissions;
        this.#pauseStore = pauseStore ?? new RoomPauseStore(settings.firstTopicsDirectory);
        this.#unsubscribePause = this.#pauseStore.onPause((record) => {
            const room = this.#rooms.get(record.threadId);
            if (room)
                this.#applyPausedRoom(room);
        });
        for (const room of settings.rooms) {
            const binding = sources.find((source) => source.threadId === room.threadId);
            if (!settings.dynamicRooms)
                this.#rooms.set(room.threadId, this.#newRoom(room, binding));
        }
    }
    #newRoom(identity, binding) {
        return {
            ...identity,
            handle: "",
            bindingEpoch: randomUUID(),
            sequence: 0,
            view: null,
            world: null,
            broken: false,
            paused: this.#pauseStore.isPausedSync(identity.threadId),
            serial: Promise.resolve(),
            queued: 0,
            submitted: new Map(),
            current: null,
            proofs: new Map(),
            window: new RoomSegmentWindow(),
            windowStore: new SegmentWindowStore(),
            source: binding ? { binding: { ...binding }, observation: new SourceObservation() } : null,
        };
    }
    #applyPausedRoom(room) {
        room.paused = true;
        if (room.current)
            this.#revoke(room, room.current);
        room.current = null;
        room.view = null;
        room.board = null;
        room.boardView = undefined;
        room.proofs.clear();
        room.window.clearForPause();
        room.source?.observation.rotate();
    }
    async #pauseRoom(room, reason, target) {
        room.paused = true;
        if (target) {
            target.valid = false;
            target.handoff = null;
            if (target.timer) {
                clearTimeout(target.timer);
                target.timer = null;
            }
            if (room.current === target)
                room.current = null;
        }
        this.#applyPausedRoom(room);
        this.diagnostic?.("RETRIEVE", "ROOM_HISTORY_PAUSED", 0);
        const attempt = await this.#pauseStore.pause({
            threadId: room.threadId,
            reason,
            worldRef: room.world,
            sessionRef: room.sessionRef,
        });
        if (!attempt.persisted) {
            this.diagnostic?.("RETRIEVE", "PAUSE_PERSIST_FAILED", 0);
        }
        if (this.#owner && room.handle && !this.#closed) {
            try {
                await this.#serial(room, () => this.#observe(room, "UNKNOWN", null, Date.now() + 1000));
            }
            catch {
                // Room is already paused in memory (and persisted when disk allows); keep it paused even if Core UNKNOWN observe fails.
            }
        }
    }
    async start() {
        if (!this.#settings.enabled || this.#settings.dynamicRooms)
            return;
        const deadline = Date.now() + this.#settings.hookTimeoutMs;
        await this.#register(deadline);
        for (const room of this.#rooms.values())
            room.handle = await this.#open(room.sessionRef, deadline);
    }
    async #register(deadline) {
        this.#owner = (await this.#call("REGISTER", { clientEpochRef: randomUUID() }, deadline)).ownerRef;
    }
    async #open(sessionRef, deadline) {
        return (await this.#call("OPEN_SESSION", { ownerRef: this.#owner, sessionRef }, deadline))
            .sessionHandleRef;
    }
    async #reconnect(deadline) {
        await (this.#reconnecting ??= this.#register(deadline)
            .then(() => {
            for (const thread of this.#rooms.keys())
                this.forgetRoom(thread);
        })
            .finally(() => {
            this.#reconnecting = undefined;
        }));
    }
    async admitRoom(threadId, sessionRef, source, deadline) {
        if (!this.#settings.enabled || !this.#settings.dynamicRooms || this.#closed)
            return;
        const sameBinding = (room) => {
            const binding = room.source?.binding;
            return (room.sessionRef === sessionRef &&
                binding?.threadId === source.threadId &&
                binding.worldRef === source.worldRef &&
                binding.sourceId === source.sourceId &&
                binding.sourceVersion === source.sourceVersion);
        };
        const existing = this.#rooms.get(threadId);
        if (existing && !existing.broken && existing.handle && sameBinding(existing))
            return;
        if (!this.#owner)
            await this.#reconnect(deadline);
        const owner = this.#owner;
        let handle;
        try {
            handle = await this.#open(sessionRef, deadline);
        }
        catch {
            if (this.#owner === owner)
                await this.#reconnect(deadline);
            handle = await this.#open(sessionRef, deadline);
        }
        if (this.#closed)
            return;
        const old = this.#rooms.get(threadId);
        if (old?.handle === handle && !old.broken && sameBinding(old))
            return;
        if (old?.handle === handle && old.broken) {
            handle = (await this.#call("RESET_SESSION", this.#scope(old), deadline)).sessionHandleRef;
        }
        this.forgetRoom(threadId);
        this.#invalidatedRooms.delete(threadId);
        const room = this.#newRoom({ threadId, sessionRef }, source);
        room.handle = handle;
        this.#rooms.set(threadId, room);
    }
    forgetRoom(threadId) {
        const room = this.#rooms.get(threadId);
        if (!room)
            return;
        if (room.current)
            this.#revoke(room, room.current);
        room.broken = true;
        room.proofs.clear();
        this.#rooms.delete(threadId);
    }
    async #call(operation, payload, deadline, signal, requestRef = randomUUID()) {
        const retries = operation === "MODEL" && this.#settings.retryModelReceipts ? 1 : 0;
        for (let attempt = 0;; attempt++) {
            const remaining = Math.min(125000, Math.floor(deadline - Date.now()));
            if (remaining < 1)
                throw Error("DEADLINE");
            const started = Date.now();
            try {
                const r = await this.#client.execute({ contractVersion: HOST_VERSION, requestRef, operation, payload }, {
                    timeoutMs: retries && attempt === 0 ? Math.max(1, Math.floor(remaining / 2)) : remaining,
                    ...(signal ? { signal } : {}),
                });
                this.diagnostic?.(operation, r.status === "OK" ? "OK" : r.code, Date.now() - started);
                if (r.status !== "OK")
                    throw Error("CORE_REJECTED");
                return r.result;
            }
            catch (failure) {
                this.diagnostic?.(operation, failure instanceof HostClientError ? failure.code : "REJECTED", Date.now() - started);
                if (attempt >= retries ||
                    !(failure instanceof HostClientError) ||
                    !["TRANSPORT", "TIMEOUT"].includes(failure.code))
                    throw failure;
            }
        }
    }
    #scope(room) {
        return { ownerRef: this.#owner, sessionHandleRef: room.handle };
    }
    #live(room, target) {
        return (!this.#closed &&
            !room.broken &&
            !room.paused &&
            !this.#pauseStore.isPausedSync(room.threadId) &&
            target.valid &&
            room.current === target);
    }
    #within(room, target) {
        return (this.#live(room, target) &&
            !target.controller.signal.aborted &&
            performance.now() < target.outputMono &&
            Date.now() < target.outputDeadline);
    }
    #remaining(target) {
        return Math.floor(Math.min(target.outputDeadline - Date.now(), target.outputMono - performance.now()));
    }
    #background(promise) {
        this.#pending.add(promise);
        void promise.catch(() => { }).finally(() => this.#pending.delete(promise));
    }
    #revoke(room, target) {
        if (!target.valid)
            return;
        target.valid = false;
        target.controller.abort();
        target.handoff = null;
        if (target.timer) {
            clearTimeout(target.timer);
            target.timer = null;
        }
        if (target.retrievalPending && this.#owner && !this.#closed) {
            this.#counts.cancelled++;
            this.#background(this.#call("CANCEL_RETRIEVAL", { ...this.#scope(room), retrievalRequestRef: target.requestRef }, Date.now() + Math.min(1000, this.#settings.hookTimeoutMs)));
        }
    }
    #serial(room, action) {
        if (room.queued >= 16)
            return Promise.reject(Error("CAPACITY"));
        room.queued++;
        const result = room.serial.then(action);
        room.serial = result
            .then(() => { }, () => { })
            .finally(() => {
            room.queued--;
        });
        return result;
    }
    async #observe(room, kind, turn, deadline) {
        const requestedView = kind === "TURN" ? room.view : null;
        const r = await this.#call("OBSERVE", {
            ...this.#scope(room),
            sequence: room.sequence + 1,
            kind,
            viewRef: requestedView,
            turnRef: turn,
        }, deadline);
        if (r.sequence !== room.sequence + 1 ||
            r.state !== (kind === "COMPACTING" || kind === "UNKNOWN" ? kind : "KNOWN") ||
            (kind === "TURN" && r.viewRef !== requestedView) ||
            (kind === "COMPACTING" || kind === "UNKNOWN" ? r.viewRef !== null : r.viewRef === null) ||
            ((kind === "KNOWN" || kind === "TURN") &&
                (r.context?.sessionRef !== room.sessionRef || r.context.observingTurnRef !== turn)))
            throw Error("OBSERVATION_INVALID");
        if (r.context) {
            if (room.world !== null && r.context.worldRef !== room.world)
                throw Error("WORLD_CHANGED");
            room.world = r.context.worldRef;
        }
        room.sequence = r.sequence;
        room.view = r.viewRef;
    }
    handle(request) {
        const promise = this.#handle(request).catch(() => {
            this.#counts.unknown++;
            return emptyReply(request.callRef);
        });
        this.#pending.add(promise);
        void promise.finally(() => this.#pending.delete(promise));
        return promise;
    }
    async #handle(request) {
        if (this.#closed || !this.#settings.enabled)
            return emptyReply(request.callRef);
        const thread = request.kind === "EVENT" ? request.event.threadId : request.threadId;
        const room = this.#rooms.get(thread);
        if (!room || room.broken || !room.handle)
            return emptyReply(request.callRef);
        const pauseCheck = await this.#pauseStore.check(room.threadId);
        if (room.paused || pauseCheck.status === "PAUSED") {
            this.#applyPausedRoom(room);
            if (pauseCheck.status === "PAUSED" && !pauseCheck.persisted) {
                this.#background(this.#pauseStore.retryPersist(room.threadId));
            }
            if (request.kind !== "EVENT") {
                return { version: LOCAL_VERSION, callRef: request.callRef, status: "UNKNOWN" };
            }
            if (request.event.kind === "UserPromptSubmit") {
                this.diagnostic?.("RETRIEVE", "ROOM_HISTORY_PAUSED", 0);
            }
            return emptyReply(request.callRef);
        }
        if (pauseCheck.status === "UNREADABLE") {
            // Pause state cannot be verified due to a read/parse/directory error: fail closed for this
            // turn without marking the room permanently diverged, and retry on the next turn.
            if (request.kind !== "EVENT") {
                return { version: LOCAL_VERSION, callRef: request.callRef, status: "UNKNOWN" };
            }
            if (request.event.kind === "UserPromptSubmit") {
                this.diagnostic?.("RETRIEVE", "PAUSE_STORE_UNREADABLE", 0);
            }
            return emptyReply(request.callRef);
        }
        const deadline = Math.min(request.deadlineAt, Date.now() + this.#settings.hookTimeoutMs);
        if (request.kind !== "EVENT")
            return deadline <= Date.now() ? emptyReply(request.callRef) : this.#write(room, request);
        const event = request.event;
        if (event.kind === "SessionStart") {
            if (room.current)
                this.#revoke(room, room.current);
            room.current = null;
            room.view = null;
            room.boardView = undefined;
            room.proofs.clear();
            room.source?.observation.rotate();
            // SessionStart has no marker ID. Once a boundary is known, let reconcile()
            // distinguish a new marker from a delayed duplicate before rolling C into B.
            // A notice before the first history read must not replace a saved window.
            const rolled = room.window.currentBoundaryId === null && room.window.hasPriorState() && room.window.compact();
            const file = this.#stateFile(room);
            if (file && rolled && room.world) {
                this.#background(room.windowStore.scheduleSave(file + ".confirmed", room.window.exportSnapshot({
                    world: room.world,
                    sessionRef: room.sessionRef,
                    threadId: room.threadId,
                })));
            }
            try {
                await this.#serial(room, async () => {
                    if (this.#closed || room.broken)
                        return;
                    await this.#observe(room, "COMPACTING", null, deadline);
                });
            }
            catch {
                room.broken = true;
            }
            return emptyReply(request.callRef);
        }
        if (deadline <= Date.now() + this.#settings.exitReserveMs)
            return emptyReply(request.callRef);
        if (event.kind === "UserPromptSubmit")
            return this.#submit(room, request, deadline);
        return this.#modelEvent(room, request, event, deadline);
    }
    #submit(room, request, deadline) {
        const event = request.event, digest = sha(event.prompt), previousDigest = room.submitted.get(event.turnId);
        if (previousDigest !== undefined) {
            if (previousDigest !== digest)
                room.source?.observation.rotate();
            if (previousDigest !== digest && room.current?.turnId === event.turnId)
                this.#revoke(room, room.current);
            return Promise.resolve(emptyReply(request.callRef));
        }
        if (room.submitted.size >= 128)
            return Promise.resolve(emptyReply(request.callRef));
        if (room.current)
            this.#revoke(room, room.current);
        const born = Date.now(), bornMono = performance.now();
        const target = {
            turnId: event.turnId,
            turnRef: turnReference(room.threadId, event.turnId),
            callRef: request.callRef,
            requestRef: randomUUID(),
            born,
            // Core owns the 45 s ordinary phase. The Hook supplies only an outer bound on this original T0.
            outputDeadline: Math.min(deadline - this.#settings.exitReserveMs, born + 120000),
            outputMono: bornMono + Math.min(deadline - this.#settings.exitReserveMs - born, 120000),
            branchEpoch: room.window.branchEpoch,
            valid: true,
            observationUnknown: false,
            controller: new AbortController(),
            timer: null,
            retrievalPending: false,
            handoff: null,
        };
        room.current = target;
        room.submitted.set(event.turnId, digest);
        room.source?.observation.accept(event.turnId);
        target.timer = setTimeout(() => {
            target.timer = null;
            target.controller.abort();
        }, Math.max(1, target.outputDeadline - Date.now()));
        const prepare = this.#prepare(room, target, event)
            .catch(() => {
            this.#counts.unknown++;
            return emptyReply(target.callRef);
        })
            .finally(() => {
            if (target.timer) {
                clearTimeout(target.timer);
                target.timer = null;
            }
        });
        // The caller can leave immediately while an admitted OBSERVE drains its actual Core sequence.
        this.#background(prepare);
        return new Promise((resolve) => {
            const signal = target.controller.signal;
            const cancelled = () => resolve(emptyReply(target.callRef));
            signal.addEventListener("abort", cancelled, { once: true });
            void prepare.then((reply) => {
                signal.removeEventListener("abort", cancelled);
                resolve(reply);
            });
        });
    }
    async #prepare(room, target, { prompt, truncated, receivedAtMs = target.born }) {
        await this.#serial(room, async () => {
            if (!this.#within(room, target))
                return;
            try {
                await this.#observe(room, room.view ? "TURN" : "KNOWN", target.turnRef, Date.now() +
                    Math.min(this.#settings.controlTimeoutMs ?? 5000, Math.max(1, this.#remaining(target))));
            }
            catch {
                room.broken = true;
                room.proofs.clear();
            }
        });
        if (!this.#within(room, target) || !room.view)
            return emptyReply(target.callRef);
        const view = room.view;
        room.window.enterView(view);
        const source = room.source?.binding.worldRef === room.world ? room.source : null;
        const observation = source?.observation;
        const scanningGeneration = observation?.generation;
        const sourceEvidence = { snapshot: null };
        const historyBudget = new AbortController();
        const historyTimer = setTimeout(() => historyBudget.abort(), Math.min(10000, Math.max(1, Math.floor(this.#remaining(target) / 4))));
        let mainThread = false;
        const continuous = new Set();
        const windowEvidence = { value: null };
        const continuityState = {
            value: { status: "UNVERIFIED", reason: "TRANSIENT_READ_FAILED" },
        };
        let time = turnMeta(receivedAtMs);
        const pages = await nearby(this.#rpc, room.threadId, target.turnId, target.born, AbortSignal.any([target.controller.signal, historyBudget.signal]), observation || this.#settings.firstTopicsDirectory
            ? (snapshot) => {
                sourceEvidence.snapshot = snapshot;
            }
            : undefined, (turns) => {
            mainThread = true;
            for (const id of turns)
                continuous.add(id);
        }, (evidence) => {
            windowEvidence.value = evidence;
        }, (outcome) => {
            continuityState.value = outcome;
        }, (submitted, previous) => { time = turnMeta(receivedAtMs, submitted, previous); }).finally(() => clearTimeout(historyTimer));
        if (!this.#within(room, target) || room.view !== view)
            return emptyReply(target.callRef);
        const continuity = continuityState.value;
        if (continuity.status === "DIVERGED") {
            await this.#pauseRoom(room, continuity.reason, target);
            return emptyReply(target.callRef);
        }
        const continuityVerified = continuity.status === "VERIFIED";
        const state = this.#stateFile(room);
        if (!continuityVerified) {
            let hasDiskConfirmed = false;
            if (state && !room.window.hydrated && !room.window.hasPriorState() && room.proofs.size === 0) {
                hasDiskConfirmed = (await room.windowStore.load(state + ".confirmed")) !== null;
            }
            const boardConfirmed = await this.#loadBoardConfirmation(room, state);
            const binding = this.#boardBinding(room);
            const hasBoardConfirmed = boardConfirmed !== null &&
                binding !== null &&
                (boardConfirmed.binding === undefined || boardConfirmed.binding === binding);
            if (room.proofs.size > 0 ||
                room.window.hasPriorState() ||
                hasDiskConfirmed ||
                hasBoardConfirmed) {
                // History continuity is temporarily unverified on a room with prior deliveries:
                // skip memory assistance for this turn without consuming unproven CARRY proofs or local
                // window entries, and never persist a permanent pause for transient read failures.
                this.diagnostic?.("RETRIEVE", "HISTORY_CONTINUITY_UNVERIFIED", 0);
                return emptyReply(target.callRef);
            }
        }
        const native = this.nativePresence
            ? await this.nativePresence(room.threadId, target.turnId)
            : undefined;
        if (!this.#within(room, target) || room.view !== view)
            return emptyReply(target.callRef);
        const fallback = native?.sourceSegments
            ? null
            : (native?.sourceSegment ??
                (observation && observation.generation === scanningGeneration
                    ? observation.update(sourceEvidence.snapshot)
                    : null));
        const segments = native?.sourceSegments ?? (fallback ? [fallback] : []);
        const generation = observation?.generation;
        let hydratedFromDisk = false;
        if (state && mainThread && continuityVerified && room.world && !room.window.hydrated) {
            const savedWindow = await room.windowStore.load(state + ".confirmed");
            if (room.window.hydrateSnapshot(savedWindow, {
                world: room.world,
                sessionRef: room.sessionRef,
                threadId: room.threadId,
            }) ||
                room.window.hydrateLegacyConfirmed(savedWindow)) {
                hydratedFromDisk = true;
            }
            else {
                room.window.markHydrated();
            }
        }
        let boundary;
        let boardBinding = null;
        let boardMarker = null;
        let pageInterrupted = false;
        let verifiedCurrentTurnSet = null;
        let previousSegmentCompleteForTurn = true;
        if (mainThread && continuityVerified) {
            const snapshot = sourceEvidence.snapshot;
            if (snapshot?.valid)
                for (const turn of snapshot.turns)
                    continuous.add(turn.id);
            const windowHistory = windowEvidence.value;
            const evidence = windowHistory
                ? {
                    ...windowHistory,
                    currentSegmentTurns: [
                        ...new Set([...windowHistory.currentSegmentTurns, ...continuous]),
                    ],
                }
                : {
                    nativeMain: true,
                    historyComplete: false,
                    compactionMarkers: [],
                    currentSegmentTurns: [...continuous],
                    previousSegmentTurns: [],
                    previousSegmentComplete: false,
                    pageInterrupted: true,
                };
            pageInterrupted = Boolean(evidence.pageInterrupted);
            previousSegmentCompleteForTurn = evidence.previousSegmentComplete;
            const priorBoundaryId = room.window.currentBoundaryId;
            const reconciled = room.window.reconcile(evidence);
            const markers = evidence.compactionMarkers;
            const latestMarker = markers.length > 0 ? markers[markers.length - 1] : null;
            const currentSegmentComplete = markers.length > 0 || evidence.historyComplete;
            let boardConfirmed = null;
            if (room.world && evidence.nativeMain && !pageInterrupted) {
                boardBinding = this.#boardBinding(room);
                boardMarker = latestMarker ?? (evidence.historyComplete ? null : room.window.currentBoundaryId);
                boundary = sha(JSON.stringify([
                    room.world,
                    room.sessionRef,
                    room.threadId,
                    room.source?.binding.sourceId,
                    room.source?.binding.sourceVersion,
                    boardMarker,
                ]));
                boardConfirmed = await this.#loadBoardConfirmation(room, state);
            }
            const currentTurnSet = new Set([
                ...evidence.currentSegmentTurns,
                ...(evidence.presentCurrentTurns ?? []),
            ]);
            const previousTurnSet = new Set([
                ...evidence.previousSegmentTurns,
                ...(evidence.presentPreviousTurns ?? []),
            ]);
            verifiedCurrentTurnSet = currentTurnSet;
            const sameSegmentComplete = (markers.length === 0 && evidence.historyComplete) ||
                (latestMarker !== null && priorBoundaryId === latestMarker);
            const proofDiverged = sameSegmentComplete &&
                [...room.proofs.values()].some((proof) => proof.viewRef === view && !currentTurnSet.has(proof.turnId));
            const boardDiverged = boardBinding && boundary
                ? boardDivergence(boardConfirmed, boardBinding, boundary, {
                    historyComplete: evidence.historyComplete,
                    compactionMarkers: markers,
                    currentTurnSet,
                    previousSegmentComplete: evidence.previousSegmentComplete,
                    previousTurnSet,
                })
                : null;
            const divergence = reconciled.divergenceReason ?? (proofDiverged ? "ANCHOR_REMOVED" : null) ?? boardDiverged;
            if (divergence) {
                await this.#pauseRoom(room, divergence, target);
                return emptyReply(target.callRef);
            }
            // Keep in-memory CARRY proofs strictly aligned with the same verified live history evidence
            // before sending CARRY, so compacted or rolled-back turns never mint fresh presence proofs.
            // When the current segment scan is incomplete (e.g. >32-turn pagination without any compaction
            // marker), keep live same-view proofs rather than assuming rollback; when interrupted mid-page
            // by an unexpanded turn, keep in-memory state for later re-verification but do NOT consume
            // unproven proofs on this turn.
            for (const [revId, proof] of room.proofs) {
                if (proof.viewRef !== view ||
                    (currentSegmentComplete && !currentTurnSet.has(proof.turnId))) {
                    room.proofs.delete(revId);
                }
            }
            if (state &&
                room.world &&
                (hydratedFromDisk ||
                    reconciled.droppedCurrentCount > 0 ||
                    reconciled.droppedPreviousCount > 0 ||
                    reconciled.rolledToNewBoundary ||
                    reconciled.anchorUpdated)) {
                this.#background(room.windowStore.scheduleSave(state + ".confirmed", room.window.exportSnapshot({
                    world: room.world,
                    sessionRef: room.sessionRef,
                    threadId: room.threadId,
                    turn: target.turnId,
                })));
            }
        }
        const board = mainThread && continuityVerified && boardBinding && boundary && verifiedCurrentTurnSet
            ? this.#board(room, target, boardBinding, boundary, boardMarker, verifiedCurrentTurnSet)
            : Promise.resolve(null);
        // Reconcile even on direct turns. Only the long-term path needs CARRY and source ranges.
        if (!truncated && this.#direct(prompt)) {
            if (!mainThread || !continuityVerified)
                return emptyReply(target.callRef);
            return this.#handoff(room, target, view, null, await board);
        }
        const carryAllowedTurns = pageInterrupted && verifiedCurrentTurnSet ? verifiedCurrentTurnSet : undefined;
        const carried = continuityVerified
            ? await this.#carry(room, target, view, carryAllowedTurns)
            : { contributions: [], fullRefs: [] };
        const delivered = carried.contributions;
        if (!this.#within(room, target) || room.view !== view)
            return emptyReply(target.callRef);
        // A native export may have several independently verified runs. Never bridge a gap,
        // or silently retrieve without source protection when its authoritative lookup fails.
        if (segments.length > 8) {
            this.diagnostic?.("RETRIEVE", "SOURCE_EXCLUSION_CAPACITY", 0);
            return emptyReply(target.callRef);
        }
        const ranges = source && segments.length && observation?.generation === generation
            ? await this.#sourceRanges(room, target, view, source.binding, segments)
            : [];
        if (native?.sourceSegments?.length && ranges === null) {
            this.diagnostic?.("RETRIEVE", "SOURCE_EXCLUSION_UNAVAILABLE", 0);
            return emptyReply(target.callRef);
        }
        const sourceExclusion = ranges ?? [];
        if (sourceExclusion.length > 64)
            return emptyReply(target.callRef);
        if (!this.#within(room, target) || room.view !== view)
            return emptyReply(target.callRef);
        const windowCurrentRefs = pageInterrupted && verifiedCurrentTurnSet
            ? [
                ...new Set(room.window
                    .currentEntries()
                    .filter((e) => verifiedCurrentTurnSet.has(e.turnId))
                    .map((e) => e.revisionRef)),
            ]
            : room.window.currentRevisionRefs();
        const windowPreviousRefs = pageInterrupted && !previousSegmentCompleteForTurn ? [] : room.window.previousRevisionRefs();
        const { exactCurrentSet, recovered, previousSegmentRefs } = buildRecallDedupInputs({
            continuityVerified,
            carriedFullRefs: carried.fullRefs,
            windowCurrentRefs,
            windowPreviousRefs,
            nativeFullRevisions: native?.fullRevisions,
            nativePreviousFullRevisions: native?.previousSegmentFullRevisions,
        });
        const previousNativeRetained = (native?.previousSegmentRetainedBundles ?? []).slice(-64);
        const payload = {
            ...this.#scope(room),
            viewRef: view,
            turnRef: target.turnRef,
            deadlineAt: new Date(target.outputDeadline).toISOString(),
            remainingMs: Math.max(1, this.#remaining(target)),
            turnMeta: time,
            currentUserTurn: {
                materialRef: reference("material", room.threadId, target.turnId, "current"),
                text: prompt,
                truncated: !!truncated,
            },
            contextPages: pages,
            sourceExclusion: observation?.generation === generation ? sourceExclusion : [],
            deliveredContributions: delivered,
            ...(native?.retainedBundles.length ? { nativeRetainedBundles: native.retainedBundles } : {}),
            ...(previousSegmentRefs.length ? { previousSegmentDeliveredRefs: previousSegmentRefs } : {}),
            ...(previousNativeRetained.length
                ? { previousSegmentNativeRetainedBundles: previousNativeRetained }
                : {}),
        };
        const recovery = !this.#settings.remoteRecovery && state && recovered.length && mainThread
            ? join(this.#settings.firstTopicsDirectory, sha([room.world, room.sessionRef, target.turnRef].join("\n")).slice(7) + ".turn")
            : null;
        if (recovery)
            await this.#save(recovery, JSON.stringify(recovered));
        target.retrievalPending = true;
        const response = await this.#client
            .execute({
            contractVersion: HOST_VERSION,
            requestRef: target.requestRef,
            operation: "RETRIEVE",
            payload: this.#settings.remoteRecovery && mainThread && recovered.length
                ? { ...payload, recoveredRevisions: recovered.slice(-128) }
                : payload,
        }, { signal: target.controller.signal, timeoutMs: payload.remainingMs })
            .catch(() => null)
            .then((reply) => {
            target.retrievalPending = false;
            return reply;
        })
            .finally(() => (recovery ? rm(recovery, { force: true }).catch(() => { }) : undefined));
        if (!this.#within(room, target) || target.observationUnknown || room.view !== view)
            return emptyReply(target.callRef);
        if (response?.status === "ERROR" && ["SCOPE", "STALE", "FORBIDDEN"].includes(response.code))
            return emptyReply(target.callRef);
        let recall = this.#acceptedRecall(room, target, response);
        // Reject duplicate bundles only against current segment (C). Never reject legitimate B-segment refills.
        const exactFull = exactCurrentSet;
        if (recall &&
            recall.pack.segments.some((s) => s.kind === "MEMORY" && exactFull.has(s.revisionRef))) {
            // Never trim bytes from a Core-signed receipt. Reject the duplicate bundle as a whole.
            this.diagnostic?.("RETRIEVE", "DUPLICATE_RECALL_REJECTED", 0);
            recall = null;
        }
        if (!this.#settings.remoteRecovery && recall && recovered.length) {
            const memories = recall.pack.segments.filter((segment) => segment.kind === "MEMORY");
            if (memories.length &&
                memories.length === recall.pack.segments.length &&
                memories.every((segment) => recovered.includes(segment.revisionRef)))
                recall = null;
        }
        if (!recall && (!mainThread || !continuityVerified))
            return emptyReply(target.callRef);
        // A short-lived signed bundle must not wait past its own remaining write window.
        const update = recall
            ? await boundedBoard(board, Math.floor(recall.receiptDeadlineMono - performance.now()) - 40)
            : await board;
        return this.#handoff(room, target, view, recall, update);
    }
    #boardBinding(room) {
        if (!room.world)
            return null;
        return sha(JSON.stringify([
            room.world,
            room.sessionRef,
            room.threadId,
            room.source?.binding.sourceId,
            room.source?.binding.sourceVersion,
        ]));
    }
    async #loadBoardConfirmation(room, state) {
        if (room.board === undefined && state) {
            await this.#boardWrites.get(state);
            room.board = loadConfirmation(state + ".board");
        }
        return room.board ?? null;
    }
    async #board(room, target, binding, boundary, marker, ancestors) {
        const ms = Math.min(2000, this.#settings.topicTimeoutMs ?? 1500, this.#remaining(target) - 40);
        if (ms <= 0 || !this.#within(room, target))
            return null;
        const end = performance.now() + ms;
        const signal = AbortSignal.any([target.controller.signal, AbortSignal.timeout(ms)]);
        try {
            const result = await boundedBoard(this.#call("RECENT_TOPICS", this.#scope(room), Date.now() + ms, signal), ms);
            if (!result || signal.aborted || performance.now() >= end || !this.#within(room, target))
                return null;
            const previous = room.board?.boundary === boundary &&
                (room.boardView === room.view ||
                    [...ancestors].some((id) => sha(id) === room.board.anchor))
                ? room.board
                : null;
            if (previous)
                room.boardView = room.view;
            return updateFor(result, previous, boundary, target.turnId, binding, marker);
        }
        catch {
            return null;
        }
    }
    #handoff(room, target, view, recall, board) {
        if (!this.#within(room, target) || target.observationUnknown || room.view !== view)
            return emptyReply(target.callRef);
        const status = this.statusBlock?.(room.threadId, target.turnId, view) ?? null;
        const limit = this.#settings.maxContextBytes ?? MAX_CONTEXT_BYTES;
        const output = compose(board?.text ?? null, status, recall?.bytes, limit);
        if (board && !output.board)
            this.diagnostic?.("RECENT_TOPICS", "BOARD_OVER_CAPACITY", 0);
        const bytes = output.bytes;
        if (!bytes.length || bytes.length > limit)
            return emptyReply(target.callRef);
        const handoff = {
            output,
            board: output.board ? board : null,
            boardConfirmed: false,
            id: randomUUID(),
            view,
            bytes,
            recall,
            begun: false,
            acknowledged: false,
            observationDeadlineMono: null,
            identity: null,
            active: null,
            eventRefs: new Set(),
            requestRefs: new Set(),
            reportStarted: false,
            poisoned: false,
            modeled: false,
        };
        target.handoff = handoff;
        this.#counts.ready++;
        return {
            version: LOCAL_VERSION,
            callRef: target.callRef,
            status: "READY",
            handoffRef: handoff.id,
            threadId: room.threadId,
            turnId: target.turnId,
            viewRef: view,
            deadlineAt: target.outputDeadline,
            digest: sha(bytes),
            byteLength: bytes.length,
            bodyBase64: bytes.toString("base64"),
        };
    }
    #acceptedRecall(room, target, response) {
        if (response?.status !== "OK" || response.result.outcome !== "READY" || !response.contribution)
            return null;
        const pack = response.result;
        const bytes = Buffer.from(response.contribution.bytes());
        const receiptRemaining = Date.parse(pack.receipt.expiresAt) - Date.now();
        if (bytes.length > (this.#settings.maxContextBytes ?? MAX_CONTEXT_BYTES) ||
            !Number.isFinite(receiptRemaining) ||
            receiptRemaining <= 0 ||
            pack.receipt.key.worldRef !== room.world ||
            pack.receipt.key.sessionRef !== room.sessionRef ||
            pack.receipt.key.targetTurnRef !== target.turnRef)
            return null;
        return { pack, bytes, receiptDeadlineMono: performance.now() + receiptRemaining };
    }
    #stateFile(room) {
        const folder = this.#settings.firstTopicsDirectory;
        if (!folder || !room.world)
            return null;
        return join(folder, sha(JSON.stringify([room.world, room.sessionRef, room.threadId])).slice(7));
    }
    async #save(file, value) {
        const temp = file + "." + randomUUID();
        try {
            await mkdir(this.#settings.firstTopicsDirectory, { recursive: true, mode: 0o700 });
            await writeFile(temp, value, { flag: "wx", mode: 0o600 });
            await rename(temp, file);
        }
        catch {
            this.#counts.unknown++;
            await rm(temp, { force: true }).catch(() => { });
        }
    }
    async #sourceRanges(room, target, view, binding, segments) {
        const remaining = Math.min(this.#settings.sourceRangeTimeoutMs ?? 500, this.#remaining(target));
        if (remaining < 1)
            return null;
        const sourceRef = "source:" + binding.sourceId;
        const [segment, ...extra] = segments;
        try {
            return await this.#client.sourceExclusionRanges({
                contractVersion: SOURCE_EXCLUSION_VERSION,
                ...this.#scope(room),
                viewRef: view,
                turnRef: target.turnRef,
                sourceRef,
                sourceVersion: binding.sourceVersion,
                firstLocator: segment.first.locator,
                firstTextDigest: segment.first.textDigest,
                lastLocator: segment.last.locator,
                lastTextDigest: segment.last.textDigest,
                ...(extra.length
                    ? {
                        additionalWindows: extra.map((s) => ({
                            firstLocator: s.first.locator,
                            firstTextDigest: s.first.textDigest,
                            lastLocator: s.last.locator,
                            lastTextDigest: s.last.textDigest,
                        })),
                    }
                    : {}),
                deadlineAt: new Date(Date.now() + remaining).toISOString(),
            }, { signal: target.controller.signal, timeoutMs: remaining });
        }
        catch {
            return null;
        }
    }
    async #carry(room, target, view, allowedTurnIds) {
        const proofs = allowedTurnIds
            ? [...room.proofs.values()].filter((p) => allowedTurnIds.has(p.turnId))
            : [...room.proofs.values()];
        if (!proofs.length)
            return { contributions: [], fullRefs: [] };
        try {
            const result = await this.#call("CARRY", {
                ...this.#scope(room),
                viewRef: view,
                observingTurnRef: target.turnRef,
                hostEventRef: "local-carry:" + randomUUID(),
                retained: proofs.map((p) => ({
                    modelProofRef: p.modelProofRef,
                    itemRef: p.member.itemRef,
                    projectionDigest: p.member.segmentDigest,
                })),
            }, Date.now() +
                Math.min(this.#settings.controlTimeoutMs ?? 5000, Math.max(1, Math.floor(this.#remaining(target) / 4))), target.controller.signal);
            if (!this.#within(room, target) ||
                room.view !== view ||
                (result.status !== "RECORDED" && result.status !== "IDEMPOTENT_REPLAY") ||
                result.members.length !== proofs.length)
                return { contributions: [], fullRefs: [] };
            const contributions = [];
            const fullRefs = [];
            for (let i = 0; i < proofs.length; i++) {
                const proof = proofs[i], m = result.members[i], old = proof.member;
                if (m.itemRef !== old.itemRef ||
                    m.revisionId !== old.revisionId ||
                    m.recordId !== old.recordId ||
                    m.bundleRef !== old.bundleRef ||
                    m.segmentDigest !== old.segmentDigest ||
                    m.segmentBytes !== old.segmentBytes ||
                    m.presentation !== old.presentation ||
                    m.coverage !== old.coverage ||
                    m.modelBasisProofRef !== proof.modelProofRef ||
                    sha(proof.projection) !== m.segmentDigest)
                    return { contributions: [], fullRefs: [] };
                const revisionRef = "revision:" + m.revisionId;
                contributions.push({
                    revisionRef,
                    bundleRef: m.bundleRef,
                    itemRef: m.itemRef,
                    visibleProjection: proof.projection,
                    projectionDigest: m.segmentDigest,
                    carryForwardProofRef: result.proofRef,
                });
                if (m.presentation === "FULL" && m.coverage === "FULL") {
                    fullRefs.push(revisionRef);
                }
            }
            this.#counts.carried++;
            return { contributions, fullRefs };
        }
        catch {
            this.#counts.unknown++;
            return { contributions: [], fullRefs: [] };
        }
    }
    async #write(room, ack) {
        const target = room.current, h = target?.handoff;
        const unknown = { version: LOCAL_VERSION, callRef: ack.callRef, status: "UNKNOWN" };
        if (!target || !h)
            return unknown;
        const recall = h.recall;
        const current = () => this.#live(room, target) &&
            target.handoff === h &&
            room.view === h.view &&
            Date.now() < target.outputDeadline &&
            performance.now() < target.outputMono &&
            (!recall ||
                (performance.now() < recall.receiptDeadlineMono &&
                    Date.now() < Date.parse(recall.pack.receipt.expiresAt))) &&
            !target.observationUnknown;
        if (!current() ||
            sha(h.bytes) !== h.output.digest ||
            ack.callRef !== target.callRef ||
            ack.handoffRef !== h.id ||
            ack.threadId !== room.threadId ||
            ack.turnId !== target.turnId ||
            ack.viewRef !== h.view ||
            ack.digest !== sha(h.bytes) ||
            ack.byteLength !== h.bytes.length)
            return unknown;
        if (ack.kind === "WRITE_BEGIN") {
            if (h.begun)
                return unknown;
            if (this.#settings.dynamicRooms) {
                // A room removed after build-up can lose its Core session before the Hook writes.
                try {
                    const handle = await this.#open(room.sessionRef, Math.min(ack.deadlineAt, target.outputDeadline, Date.now() + (this.#settings.admissionTimeoutMs ?? 1000)));
                    if (handle !== room.handle || h.begun || !current())
                        return unknown;
                }
                catch {
                    return unknown;
                }
            }
            h.begun = true;
            return { version: LOCAL_VERSION, callRef: ack.callRef, status: "WRITE_ALLOWED" };
        }
        if (!h.begun)
            return unknown;
        if (!h.acknowledged) {
            h.acknowledged = true;
            this.#counts.acknowledged++;
            const acknowledgedAt = performance.now();
            h.observationDeadlineMono = acknowledgedAt + this.#settings.modelObservationMs;
            if (recall && matches(h.output, h.output.n2, recall.bytes)) {
                // A signed N2 receipt can expire before the board's observation window.
                // Neither an ACK nor a wall-clock rollback can extend the original deadline.
                recall.receiptDeadlineMono = Math.min(recall.receiptDeadlineMono, h.observationDeadlineMono, acknowledgedAt + (Date.parse(recall.pack.receipt.expiresAt) - Date.now()));
                // Only the original N2 bytes belong to the Core recall receipt.
                try {
                    this.#emissions?.enqueue({
                        eventRef: randomUUID(),
                        retrievalRequestRef: target.requestRef,
                        ownerRef: this.#owner,
                        sessionHandleRef: room.handle,
                        viewRef: h.view,
                        turnRef: target.turnRef,
                        emittedAt: new Date().toISOString(),
                        digest: sha(recall.bytes),
                        body: recall.bytes,
                    });
                }
                catch {
                    /* Optional observation failure cannot invalidate a successful write. */
                }
            }
        }
        if (target.timer) {
            clearTimeout(target.timer);
            target.timer = null;
        }
        return { version: LOCAL_VERSION, callRef: ack.callRef, status: "ACKED" };
    }
    async #modelEvent(room, request, event, deadline) {
        const t = room.current;
        if (!t || t.turnId !== event.turnId || !this.#live(room, t))
            return emptyReply(request.callRef);
        const h = t.handoff;
        if (!h || !h.acknowledged) {
            t.observationUnknown = true;
            if (h)
                h.poisoned = true;
            return emptyReply(request.callRef);
        }
        if (!h.recall && !h.board)
            return emptyReply(request.callRef);
        const observationDeadline = h.observationDeadlineMono;
        if (room.view !== h.view ||
            observationDeadline === null ||
            performance.now() >= observationDeadline ||
            t.branchEpoch !== room.window.branchEpoch || sha(h.bytes) !== h.output.digest) {
            h.poisoned = true;
            return emptyReply(request.callRef);
        }
        if (h.modeled)
            return emptyReply(request.callRef);
        if (h.poisoned)
            return emptyReply(request.callRef);
        if (h.recall && Date.now() >= Date.parse(h.recall.pack.receipt.expiresAt)) {
            h.recall.receiptDeadlineMono = Math.min(h.recall.receiptDeadlineMono, performance.now());
        }
        const identity = modelIdentity(event.identity);
        const requestIdentity = modelRequestIdentity(event.requestIdentity);
        if (identity === null ||
            requestIdentity === null ||
            h.eventRefs.has(request.callRef) ||
            h.eventRefs.size >= 1024 ||
            h.reportStarted) {
            h.poisoned = true;
            return emptyReply(request.callRef);
        }
        h.eventRefs.add(request.callRef);
        if (event.kind === "PreModelRequest") {
            const requestRefs = Object.entries(requestIdentity).map(([field, value]) => JSON.stringify([field, value]));
            if (h.active !== null ||
                (h.identity !== null && JSON.stringify(h.identity) !== JSON.stringify(identity)) ||
                requestRefs.some((ref) => h.requestRefs.has(ref)))
                h.poisoned = true;
            else {
                h.identity = identity;
                h.active = { observationRef: randomUUID(), identity, requestIdentity };
                for (const ref of requestRefs)
                    h.requestRefs.add(ref);
            }
            return emptyReply(request.callRef);
        }
        const active = h.active;
        if (active === null ||
            JSON.stringify(active.identity) !== JSON.stringify(identity) ||
            JSON.stringify(active.requestIdentity) !== JSON.stringify(requestIdentity)) {
            h.poisoned = true;
            return emptyReply(request.callRef);
        }
        h.active = null;
        const outcome = event.outcome ?? (event.completed ? "completed" : "unknown");
        if (outcome === "failed" && !event.completed)
            return emptyReply(request.callRef);
        if (outcome !== "completed" || !event.completed) {
            h.poisoned = true;
            return emptyReply(request.callRef);
        }
        h.reportStarted = true;
        if (h.board && this.#settings.dynamicRooms) {
            try {
                const confirmMs = Math.min(2000, this.#settings.topicTimeoutMs ?? 1500);
                const handle = await this.#open(room.sessionRef, Math.min(deadline, Date.now() + confirmMs));
                if (handle !== room.handle || !this.#live(room, t) || room.view !== h.view ||
                    performance.now() >= observationDeadline || h.poisoned)
                    return emptyReply(request.callRef);
            }
            catch {
                // A failed grant refresh cannot create a board confirmation. Core still fences its own MODEL.
                h.board = null;
            }
        }
        if (!this.#live(room, t) || room.view !== h.view || h.poisoned ||
            performance.now() >= observationDeadline || t.branchEpoch !== room.window.branchEpoch)
            return emptyReply(request.callRef);
        if (h.board && matches(h.output, h.output.board, Buffer.from(h.board.text))) {
            h.boardConfirmed = true;
            room.board = h.board.confirmation;
            room.boardView = h.view;
            const file = this.#stateFile(room);
            if (file) {
                const value = JSON.stringify(room.board);
                const write = (this.#boardWrites.get(file) ?? Promise.resolve()).then(() => this.#save(file + ".board", value));
                this.#boardWrites.set(file, write);
                this.#background(write.finally(() => {
                    if (this.#boardWrites.get(file) === write)
                        this.#boardWrites.delete(file);
                }));
            }
            this.diagnostic?.("RECENT_TOPICS", "BOARD_CONFIRMED", 0);
        }
        if (!h.recall || !matches(h.output, h.output.n2, h.recall.bytes))
            return emptyReply(request.callRef);
        const { pack, bytes, receiptDeadlineMono } = h.recall;
        if (performance.now() >= receiptDeadlineMono || Date.now() >= Date.parse(pack.receipt.expiresAt))
            return emptyReply(request.callRef);
        // A post is claimed exactly once before IO. No native request ID/purpose is invented.
        const result = await this.#call("MODEL", {
            ...this.#scope(room),
            viewRef: h.view,
            observingTurnRef: t.turnRef,
            hostEventRef: "local-model-event:" + active.observationRef,
            hostModelRequestRef: "local-model-observation:" + active.observationRef,
            receipt: pack.receipt,
            visibleDigest: pack.visibleDigest,
        }, Math.min(deadline - this.#settings.exitReserveMs, Date.now() +
            Math.min(this.#settings.modelReceiptTimeoutMs ?? 5000, Math.floor(receiptDeadlineMono - performance.now()))));
        if (h.poisoned ||
            performance.now() >= receiptDeadlineMono ||
            Date.now() >= Date.parse(pack.receipt.expiresAt) ||
            !this.#live(room, t) ||
            room.view !== h.view ||
            t.branchEpoch !== room.window.branchEpoch ||
            (result.status !== "RECORDED" && result.status !== "IDEMPOTENT_REPLAY")) {
            this.#counts.unknown++;
            return emptyReply(request.callRef);
        }
        const memories = pack.segments.filter((s) => s.kind === "MEMORY");
        if (result.members.length !== memories.length)
            return emptyReply(request.callRef);
        const additions = [];
        for (let i = 0; i < memories.length; i++) {
            const s = memories[i], m = result.members[i];
            if (m.ordinal !== i ||
                m.itemRef !== s.itemRef ||
                "revision:" + m.revisionId !== s.revisionRef ||
                m.bundleRef !== pack.receipt.bundleRef ||
                m.segmentDigest !== s.digest ||
                m.segmentBytes !== s.byteLength ||
                m.presentation !== s.presentation ||
                m.coverage !== s.coverage ||
                m.modelBasisProofRef !== null)
                return emptyReply(request.callRef);
            if (m.presentation === "FULL" || m.presentation === "EXCERPT")
                additions.push({
                    turnId: t.turnId,
                    viewRef: h.view,
                    modelProofRef: result.proofRef,
                    member: m,
                    projection: bytes.subarray(s.byteOffset, s.byteOffset + s.byteLength).toString("utf8"),
                });
        }
        if (new Set([...room.proofs.keys(), ...additions.map((p) => p.member.revisionId)]).size > 128)
            return emptyReply(request.callRef);
        // A Core delivery observation allows one member per revision. Keep the last confirmed exact member.
        for (const proof of additions)
            room.proofs.set(proof.member.revisionId, proof);
        const state = this.#stateFile(room);
        let confirmedFull = false;
        for (const proof of additions) {
            if (proof.member.presentation === "FULL" && proof.member.coverage === "FULL") {
                const routed = room.window.recordConfirmation({
                    revisionRef: "revision:" + proof.member.revisionId,
                    turnId: t.turnId,
                    viewRef: h.view,
                    branchEpoch: t.branchEpoch,
                });
                if (routed !== "IGNORED")
                    confirmedFull = true;
            }
        }
        if (state && room.world && confirmedFull && !room.paused && t.branchEpoch === room.window.branchEpoch) {
            await room.windowStore.scheduleSave(state + ".confirmed", room.window.exportSnapshot({
                world: room.world,
                sessionRef: room.sessionRef,
                threadId: room.threadId,
                turn: t.turnId,
            }));
        }
        h.modeled = true;
        this.#counts.modeled++;
        return emptyReply(request.callRef);
    }
    resources() {
        const unpersistedPausedRooms = this.#pauseStore.unpersistedRooms();
        return {
            closed: this.#closed,
            rooms: this.#rooms.size,
            pending: this.#pending.size,
            timers: [...this.#rooms.values()].reduce((n, r) => n + (r.current?.timer ? 1 : 0), 0),
            counts: { ...this.#counts },
            pausedRooms: this.#pauseStore.list(),
            ...(unpersistedPausedRooms.length ? { unpersistedPausedRooms } : {}),
        };
    }
    pauseState(threadId) {
        return this.#pauseStore.get(threadId);
    }
    pausedRooms() {
        return this.#pauseStore.list();
    }
    modelObserved(threadId, turnId) {
        const target = this.#rooms.get(threadId)?.current;
        return target?.turnId === turnId && target.handoff?.modeled === true;
    }
    outputEvidence(threadId, turnId) {
        const target = this.#rooms.get(threadId)?.current;
        const h = target?.turnId === turnId ? target.handoff : null;
        if (!h)
            return null;
        const { digest, board, status, n2 } = h.output;
        return { digest, board: board && { ...board }, status: status && { ...status }, n2: n2 && { ...n2 },
            boardConfirmed: h.boardConfirmed, recallConfirmed: h.modeled };
    }
    nativeDelivery(threadId, turnId) {
        const target = this.#rooms.get(threadId)?.current;
        const recall = target?.turnId === turnId ? target.handoff?.recall : null;
        return recall ? structuredClone(recall.pack) : null;
    }
    windowState(threadId) {
        const room = this.#rooms.get(threadId);
        if (!room)
            return null;
        return {
            currentRevisions: room.window.currentRevisionRefs(),
            previousRevisions: room.window.previousRevisionRefs(),
            previousTrusted: room.window.previousTrusted,
            currentBoundaryId: room.window.currentBoundaryId,
            previousBoundaryId: room.window.previousBoundaryId,
            lastWrittenBytes: room.windowStore.lastWrittenBytes,
        };
    }
    async invalidateRoom(threadId) {
        this.#invalidatedRooms.add(threadId);
        const room = this.#rooms.get(threadId);
        if (!room || this.#closed)
            return;
        if (room.current)
            this.#revoke(room, room.current);
        room.current = null;
        room.view = null;
        room.boardView = undefined;
        room.proofs.clear();
        // Stop using current dedup credentials immediately, while preserving lightweight turn/boundary
        // continuity anchors in memory and on disk so the next turn (or restart) still detects rollback.
        room.window.invalidate();
        room.source?.observation.rotate();
        const state = this.#stateFile(room);
        if (state && room.world && room.window.hasPriorState()) {
            this.#background(room.windowStore.scheduleSave(state + ".confirmed", room.window.exportSnapshot({
                world: room.world,
                sessionRef: room.sessionRef,
                threadId: room.threadId,
            })));
        }
        try {
            await this.#serial(room, () => this.#observe(room, "UNKNOWN", null, Date.now() + 1000));
        }
        catch {
            room.broken = true;
        }
    }
    /**
     * Authoritative live room pause & binding check directly from this HookAdapter and its live
     * RoomPauseStore (covers both persisted pauses and in-memory unpersisted pause failures).
     * Never treats dynamicRooms=true as proof that an unadmitted or forgotten room is valid.
     * Re-verifies the exact live room object across the async pause-store read.
     */
    async inspectRoomLiveState(threadId) {
        if (this.#closed || !this.#settings.enabled || !this.#owner) {
            return {
                closed: this.#closed,
                enabled: this.#settings.enabled,
                pauseStatus: "NOT_PAUSED",
                pausePersisted: null,
                bindingValid: false,
                roomBindingEpoch: null,
                binding: null,
            };
        }
        const ownerBefore = this.#owner;
        const roomBefore = this.#rooms.get(threadId);
        const pauseCheck = await this.#pauseStore.check(threadId);
        if (this.#closed || !this.#settings.enabled || this.#owner !== ownerBefore) {
            return {
                closed: this.#closed,
                enabled: this.#settings.enabled,
                pauseStatus: "NOT_PAUSED",
                pausePersisted: null,
                bindingValid: false,
                roomBindingEpoch: null,
                binding: null,
            };
        }
        const room = this.#rooms.get(threadId);
        if (room?.paused || pauseCheck.status === "PAUSED") {
            if (room)
                this.#applyPausedRoom(room);
            const persisted = pauseCheck.status === "PAUSED" ? pauseCheck.persisted : this.#pauseStore.isPersisted(threadId);
            return {
                closed: false,
                enabled: true,
                pauseStatus: "PAUSED",
                pausePersisted: persisted,
                bindingValid: false,
                roomBindingEpoch: null,
                binding: null,
            };
        }
        if (pauseCheck.status === "UNREADABLE") {
            return {
                closed: false,
                enabled: true,
                pauseStatus: "UNREADABLE",
                pausePersisted: null,
                bindingValid: false,
                roomBindingEpoch: null,
                binding: null,
            };
        }
        if (!roomBefore ||
            room !== roomBefore ||
            room.broken ||
            room.paused ||
            !room.handle ||
            this.#invalidatedRooms.has(threadId)) {
            return {
                closed: false,
                enabled: true,
                pauseStatus: "NOT_PAUSED",
                pausePersisted: null,
                bindingValid: false,
                roomBindingEpoch: null,
                binding: null,
            };
        }
        const src = room.source?.binding;
        if (!src ||
            src.threadId !== threadId ||
            !src.worldRef ||
            !src.sourceId ||
            !src.sourceVersion ||
            !room.sessionRef) {
            return {
                closed: false,
                enabled: true,
                pauseStatus: "NOT_PAUSED",
                pausePersisted: null,
                bindingValid: false,
                roomBindingEpoch: null,
                binding: null,
            };
        }
        return {
            closed: false,
            enabled: true,
            pauseStatus: "NOT_PAUSED",
            pausePersisted: null,
            bindingValid: true,
            roomBindingEpoch: room.bindingEpoch,
            binding: {
                worldRef: src.worldRef,
                sessionRef: room.sessionRef,
                sourceId: src.sourceId,
                sourceVersion: src.sourceVersion,
            },
        };
    }
    async close() {
        if (this.#closed)
            return;
        this.#closed = true;
        this.#unsubscribePause();
        const flushes = [this.#pauseStore.flush()];
        for (const room of this.#rooms.values()) {
            if (room.current)
                this.#revoke(room, room.current);
            room.proofs.clear();
            flushes.push(room.windowStore.flush());
        }
        if (this.#owner)
            try {
                await this.#call("CLOSE_OWNER", { ownerRef: this.#owner }, Date.now() + 1000);
            }
            catch {
                this.#counts.unknown++;
            }
        await this.#client.close();
        await this.#emissions?.close();
        await Promise.allSettled([...this.#pending, ...flushes]);
        this.#rooms.clear();
    }
    toJSON() {
        return this.resources();
    }
}
//# sourceMappingURL=adapter.js.map