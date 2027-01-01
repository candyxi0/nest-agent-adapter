import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";
const MAX_ENTRIES = 128;
const MAX_BOUNDARIES = 16;
const REVISION_RE = /^revision:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function validRevision(value) {
    return typeof value === "string" && REVISION_RE.test(value);
}
function validTurn(value) {
    return typeof value === "string" && value.length > 0 && value.length <= 160;
}
function dedupeEntries(entries) {
    const seen = new Set();
    const out = [];
    for (const entry of entries) {
        if (!validRevision(entry.revisionRef) || !validTurn(entry.turnId))
            continue;
        const key = entry.revisionRef + "\0" + entry.turnId;
        if (seen.has(key))
            continue;
        seen.add(key);
        out.push({
            revisionRef: entry.revisionRef,
            turnId: entry.turnId,
            viewRef: entry.viewRef ?? null,
        });
    }
    return out.length > MAX_ENTRIES ? out.slice(-MAX_ENTRIES) : out;
}
/**
 * Per-room two-segment (C = current, B = previous, A+ = evicted) rolling dedup window.
 *
 * Invariants:
 * - Only confirmed FULL deliveries enter C; never search/read/unconfirmed/late observations.
 * - B is soft-hint only and strictly disjoint from C.
 * - Recovery & rollback verify actual ancestor turns and boundary-chain continuity rather than
 *   comparing turn numbers or matching only the latest boundary ID.
 * - Duplicate boundary notifications or late older boundaries never roll the window twice.
 */
export class RoomSegmentWindow {
    #branchEpoch = 0;
    #currentBoundaryId = null;
    #previousBoundaryId = null;
    #seenBoundaries = [];
    #currentViewRef = null;
    #previousViewRef = null;
    #current = [];
    #previous = [];
    #previousTrusted = false;
    #awaitingPostCompactView = false;
    #pendingBoundaryBinding = false;
    #hydrated = false;
    #anchorTurnId = null;
    #anchorBoundaryId = null;
    #retainedCheckTurns = [];
    #retainedBoundaryId = null;
    get branchEpoch() {
        return this.#branchEpoch;
    }
    get currentBoundaryId() {
        return this.#currentBoundaryId;
    }
    get previousBoundaryId() {
        return this.#previousBoundaryId;
    }
    get currentViewRef() {
        return this.#currentViewRef;
    }
    get previousViewRef() {
        return this.#previousViewRef;
    }
    get previousTrusted() {
        return this.#previousTrusted;
    }
    get hydrated() {
        return this.#hydrated;
    }
    get anchorTurnId() {
        return this.#anchorTurnId;
    }
    hasPriorState() {
        return (this.#current.length > 0 ||
            this.#previous.length > 0 ||
            this.#currentBoundaryId !== null ||
            this.#previousBoundaryId !== null ||
            this.#anchorTurnId !== null ||
            this.#retainedCheckTurns.length > 0 ||
            this.#retainedBoundaryId !== null);
    }
    markHydrated() {
        this.#hydrated = true;
    }
    /** Activate a new live Host view for the current segment (clears post-compact duplicate guard). */
    enterView(viewRef) {
        if (!viewRef)
            return;
        if (this.#currentViewRef !== viewRef) {
            this.#currentViewRef = viewRef;
            this.#awaitingPostCompactView = false;
        }
    }
    /**
     * Record a confirmed FULL delivery bound to its originating (turnId, viewRef, branchEpoch).
     * Returns "CURRENT", "PREVIOUS", or "IGNORED".
     */
    recordConfirmation(input) {
        if (!validRevision(input.revisionRef) || !validTurn(input.turnId))
            return "IGNORED";
        if (input.branchEpoch !== undefined && input.branchEpoch !== this.#branchEpoch) {
            return "IGNORED";
        }
        const entry = {
            revisionRef: input.revisionRef,
            turnId: input.turnId,
            viewRef: input.viewRef ?? null,
        };
        if (input.viewRef === null ||
            this.#currentViewRef === null ||
            input.viewRef === this.#currentViewRef) {
            if (input.viewRef !== null && this.#currentViewRef === null) {
                this.#currentViewRef = input.viewRef;
            }
            this.#awaitingPostCompactView = false;
            this.#current = dedupeEntries([...this.#current, entry]);
            this.#anchorTurnId = input.turnId;
            this.#anchorBoundaryId = this.#currentBoundaryId;
            return "CURRENT";
        }
        if (this.#previousTrusted &&
            this.#previousViewRef !== null &&
            input.viewRef === this.#previousViewRef) {
            // Late confirmation belonging to the immediately preceding segment: route to B, never pollute C.
            this.#previous = dedupeEntries([...this.#previous, entry]);
            return "PREVIOUS";
        }
        return "IGNORED";
    }
    /**
     * Roll C -> B and drop A+. Idempotent for duplicate boundary notifications and immune to
     * stale-branch or late older-boundary notifications.
     */
    compact(input = {}) {
        if (input.sourceBranchEpoch !== undefined && input.sourceBranchEpoch !== this.#branchEpoch) {
            return false;
        }
        if (input.sourceViewRef !== undefined &&
            input.sourceViewRef !== null &&
            this.#currentViewRef !== null &&
            input.sourceViewRef !== this.#currentViewRef) {
            return false;
        }
        const boundaryId = input.boundaryId ?? null;
        if (boundaryId !== null) {
            if (this.#seenBoundaries.includes(boundaryId) || this.#currentBoundaryId === boundaryId) {
                return false;
            }
            this.#recordSeenBoundary(boundaryId);
        }
        else if (this.#awaitingPostCompactView &&
            this.#current.length === 0 &&
            this.#currentViewRef === null) {
            // Duplicate bare SessionStart(compact: true) before a new post-compact view started.
            return false;
        }
        this.#previous = dedupeEntries(this.#current);
        this.#previousViewRef = this.#currentViewRef;
        this.#previousBoundaryId = this.#currentBoundaryId;
        this.#previousTrusted = this.#previous.length > 0 || this.#previousViewRef !== null;
        this.#current = [];
        this.#currentViewRef = null;
        this.#currentBoundaryId = boundaryId;
        this.#awaitingPostCompactView = true;
        this.#pendingBoundaryBinding = boundaryId === null;
        return true;
    }
    /**
     * Explicit branch rollback / view reset: advance branch epoch so in-flight confirmations or
     * compactions from the abandoned branch cannot mutate the new branch.
     */
    rollbackToAncestors(survivingCurrentTurns, survivingPreviousTurns) {
        this.#branchEpoch++;
        const currentSet = new Set(survivingCurrentTurns);
        this.#current = this.#current.filter((e) => currentSet.has(e.turnId));
        if (survivingPreviousTurns !== undefined) {
            const prevSet = new Set(survivingPreviousTurns);
            this.#previous = this.#previous.filter((e) => prevSet.has(e.turnId));
        }
        else {
            this.#previous = [];
            this.#previousTrusted = false;
            this.#previousViewRef = null;
            this.#previousBoundaryId = null;
        }
        this.#currentViewRef = null;
        this.#awaitingPostCompactView = false;
        this.#pendingBoundaryBinding = false;
    }
    /**
     * Reset all unproven in-memory dedup credentials when a room is temporarily invalidated or loses
     * its session view. Advances branchEpoch so stale in-flight events are rejected, while preserving
     * lightweight turn/boundary continuity anchors strictly for next-turn divergence verification
     * (never used for deduplication).
     */
    invalidate() {
        this.#branchEpoch++;
        const retained = new Set(this.#retainedCheckTurns);
        for (const entry of this.#current)
            retained.add(entry.turnId);
        if (this.#anchorTurnId)
            retained.add(this.#anchorTurnId);
        this.#retainedCheckTurns = [...retained].slice(-16);
        if (this.#anchorTurnId === null && this.#current.length > 0) {
            this.#anchorTurnId = this.#current.at(-1).turnId;
            this.#anchorBoundaryId = this.#currentBoundaryId;
        }
        if (this.#currentBoundaryId !== null) {
            this.#retainedBoundaryId = this.#currentBoundaryId;
        }
        this.#current = [];
        this.#previous = [];
        this.#previousTrusted = false;
        this.#currentViewRef = null;
        this.#previousViewRef = null;
        this.#currentBoundaryId = null;
        this.#previousBoundaryId = null;
        this.#awaitingPostCompactView = false;
        this.#pendingBoundaryBinding = false;
    }
    /** Clear all state including continuity anchors when a room is permanently paused. */
    clearForPause() {
        this.#branchEpoch++;
        this.#current = [];
        this.#previous = [];
        this.#previousTrusted = false;
        this.#currentViewRef = null;
        this.#previousViewRef = null;
        this.#currentBoundaryId = null;
        this.#previousBoundaryId = null;
        this.#anchorTurnId = null;
        this.#anchorBoundaryId = null;
        this.#retainedCheckTurns = [];
        this.#retainedBoundaryId = null;
        this.#awaitingPostCompactView = false;
        this.#pendingBoundaryBinding = false;
    }
    /**
     * Reconcile in-memory / hydrated state against live authoritative host history.
     *
     * - Never compares numeric turn IDs; checks exact membership in observed ancestor chains.
     * - Detects missed intermediate boundaries ("same latest boundary, different history"): if an
     *   unseen compaction boundary precedes the latest boundary, revokes untrusted B soft marks
     *   while retaining verified C entries.
     * - Late older boundaries already present earlier in `compactionMarkers` are absorbed into
     *   `seenBoundaries` without rolling again.
     */
    reconcile(evidence) {
        let droppedCurrentCount = 0;
        let droppedPreviousCount = 0;
        let revokedPreviousSoftMark = false;
        let rolledToNewBoundary = false;
        let anchorUpdated = false;
        let divergenceReason = null;
        if (!evidence.nativeMain) {
            droppedCurrentCount = this.#current.length;
            droppedPreviousCount = this.#previous.length;
            if (this.#previous.length > 0 || this.#previousTrusted)
                revokedPreviousSoftMark = true;
            this.#current = [];
            this.#previous = [];
            this.#previousTrusted = false;
            this.#previousViewRef = null;
            return {
                droppedCurrentCount,
                droppedPreviousCount,
                revokedPreviousSoftMark,
                rolledToNewBoundary,
                anchorUpdated,
                divergenceReason,
            };
        }
        const markers = evidence.compactionMarkers;
        const latestMarker = markers.length > 0 ? markers[markers.length - 1] : null;
        const secondLatestMarker = markers.length >= 2 ? markers[markers.length - 2] : null;
        const currentSet = new Set([
            ...evidence.currentSegmentTurns,
            ...(evidence.presentCurrentTurns ?? []),
        ]);
        const previousSet = new Set([
            ...evidence.previousSegmentTurns,
            ...(evidence.presentPreviousTurns ?? []),
        ]);
        const knownBoundary = this.#currentBoundaryId ?? this.#retainedBoundaryId;
        // Detect strictly proven history divergence (rollback) BEFORE mutating #current/#previous:
        // 1. A previously witnessed compaction boundary vanished from complete thread history.
        // 2. Complete uncompacted history (markers=[], historyComplete=true) is missing any confirmed
        //    delivery turn, lightweight verified ancestor anchor, or retained post-invalidation anchor.
        // 3. Same post-compaction segment (knownBoundary === latestMarker) is missing a current-segment
        //    confirmed turn or same-segment verified anchor.
        // 4. Single-compaction complete previous segment is missing a trusted previous-segment turn
        //    or pre-compaction verified anchor.
        // Long paginated history (>32 turns, historyComplete=false), normal failed/interrupted turns,
        // and normal compaction NEVER trigger this.
        const sameSegmentAnchorMissing = (this.#anchorTurnId !== null &&
            this.#anchorBoundaryId === latestMarker &&
            !currentSet.has(this.#anchorTurnId)) ||
            (this.#anchorBoundaryId === latestMarker &&
                this.#retainedCheckTurns.some((tid) => !currentSet.has(tid)));
        if (knownBoundary !== null && evidence.historyComplete && !markers.includes(knownBoundary)) {
            divergenceReason = "COMPACTION_BOUNDARY_REMOVED";
        }
        else if (markers.length === 0 &&
            evidence.historyComplete &&
            (this.#current.some((e) => !currentSet.has(e.turnId)) ||
                this.#previous.some((e) => !currentSet.has(e.turnId)) ||
                (this.#anchorTurnId !== null && !currentSet.has(this.#anchorTurnId)) ||
                this.#retainedCheckTurns.some((tid) => !currentSet.has(tid)))) {
            divergenceReason = "ANCHOR_REMOVED";
        }
        else if (latestMarker !== null &&
            knownBoundary === latestMarker &&
            (this.#current.some((e) => !currentSet.has(e.turnId)) || sameSegmentAnchorMissing)) {
            divergenceReason = "ANCHOR_REMOVED";
        }
        else if (markers.length === 1 &&
            evidence.previousSegmentComplete &&
            ((this.#previousTrusted &&
                this.#previous.some((e) => !previousSet.has(e.turnId) && !currentSet.has(e.turnId))) ||
                (this.#anchorTurnId !== null &&
                    this.#anchorBoundaryId === null &&
                    !previousSet.has(this.#anchorTurnId) &&
                    !currentSet.has(this.#anchorTurnId)) ||
                (this.#anchorBoundaryId === null &&
                    this.#retainedCheckTurns.some((tid) => !previousSet.has(tid) && !currentSet.has(tid))))) {
            divergenceReason = "ANCHOR_REMOVED";
        }
        // Absorb all observed markers into seenBoundaries so a late arrival of an older boundary
        // (e.g. boundary 2 arriving after boundary 3) can never trigger a spurious roll.
        for (const marker of markers) {
            this.#recordSeenBoundary(marker);
        }
        // Detect an unobserved compaction (e.g. compaction occurred in host history without a prior
        // SessionStart notification, or SessionStart arrived without boundaryId).
        if (latestMarker !== null) {
            if (this.#currentBoundaryId === null) {
                if ((this.#awaitingPostCompactView || this.#pendingBoundaryBinding) && this.#current.length === 0) {
                    // A bare SessionStart(compact) already rolled C -> B; bind it to this concrete boundary.
                    this.#currentBoundaryId = latestMarker;
                    this.#pendingBoundaryBinding = false;
                    if (markers.length >= 2 && this.#previousBoundaryId !== secondLatestMarker) {
                        // Missed an intermediate compaction boundary before latestMarker -> B continuity unprovable!
                        if (this.#previous.length > 0 || this.#previousTrusted)
                            revokedPreviousSoftMark = true;
                        droppedPreviousCount += this.#previous.length;
                        this.#previous = [];
                        this.#previousTrusted = false;
                        this.#previousViewRef = null;
                        this.#previousBoundaryId = secondLatestMarker;
                    }
                }
                else {
                    // Compaction happened without a prior bare SessionStart notification.
                    if (markers.length === 1) {
                        // Single observed compaction: entries that belong to previousSegmentTurns roll cleanly to B.
                        const rolled = this.#current.filter((e) => previousSet.has(e.turnId));
                        droppedCurrentCount += this.#current.length - rolled.length;
                        this.#previous = dedupeEntries(rolled);
                        this.#previousViewRef = this.#currentViewRef;
                        this.#previousBoundaryId = null;
                        this.#previousTrusted = true;
                        this.#current = this.#current.filter((e) => currentSet.has(e.turnId));
                        this.#currentBoundaryId = latestMarker;
                        rolledToNewBoundary = true;
                    }
                    else {
                        // Two or more compactions elapsed without notification: only entries directly witnessed
                        // in previousSegmentTurns can be trusted for B; older entries drop to A+.
                        const prevFromAny = [...this.#previous, ...this.#current].filter((e) => previousSet.has(e.turnId));
                        const curFromAny = this.#current.filter((e) => currentSet.has(e.turnId));
                        droppedCurrentCount += this.#current.length - curFromAny.length;
                        droppedPreviousCount += this.#previous.length;
                        this.#current = dedupeEntries(curFromAny);
                        this.#previous = dedupeEntries(prevFromAny);
                        this.#previousBoundaryId = secondLatestMarker;
                        this.#currentBoundaryId = latestMarker;
                        this.#previousTrusted = evidence.previousSegmentComplete || prevFromAny.length > 0;
                        rolledToNewBoundary = true;
                    }
                }
            }
            else if (this.#currentBoundaryId !== latestMarker) {
                // Check how many boundaries elapsed since our known currentBoundaryId.
                const prevIdx = markers.indexOf(this.#currentBoundaryId);
                if (prevIdx >= 0 && prevIdx === markers.length - 2) {
                    // Exactly one new boundary elapsed since currentBoundaryId.
                    this.#previous = dedupeEntries(this.#current);
                    this.#previousViewRef = this.#currentViewRef;
                    this.#previousBoundaryId = this.#currentBoundaryId;
                    this.#previousTrusted = true;
                    this.#current = [];
                    this.#currentBoundaryId = latestMarker;
                    rolledToNewBoundary = true;
                }
                else {
                    // Either 2+ boundaries elapsed, or currentBoundaryId disappeared (branch rollback / view change).
                    const hadPrev = this.#previous.length > 0 || this.#previousTrusted;
                    droppedCurrentCount += this.#current.length;
                    droppedPreviousCount += this.#previous.length;
                    this.#current = this.#current.filter((e) => currentSet.has(e.turnId));
                    this.#previous = [];
                    this.#previousTrusted = false;
                    this.#previousViewRef = null;
                    this.#previousBoundaryId = secondLatestMarker;
                    this.#currentBoundaryId = latestMarker;
                    if (hadPrev)
                        revokedPreviousSoftMark = true;
                    rolledToNewBoundary = true;
                }
            }
            else {
                // latestMarker === this.#currentBoundaryId:
                // Critical anti-counterexample check ("same latest boundary, different history"):
                // If actual history has a preceding boundary (secondLatestMarker) that does not match
                // our recorded previousBoundaryId, we missed an intermediate compaction -> revoke B!
                if (secondLatestMarker !== null && this.#previousBoundaryId !== secondLatestMarker) {
                    if (this.#previous.length > 0 || this.#previousTrusted)
                        revokedPreviousSoftMark = true;
                    droppedPreviousCount += this.#previous.length;
                    this.#previous = [];
                    this.#previousTrusted = false;
                    this.#previousViewRef = null;
                    this.#previousBoundaryId = secondLatestMarker;
                }
            }
        }
        else {
            // No compaction observed in visible history.
            if (this.#currentBoundaryId !== null) {
                if (evidence.historyComplete) {
                    // Full thread history has zero compactions -> saved boundary belongs to an abandoned branch.
                    if (this.#previous.length > 0 || this.#previousTrusted)
                        revokedPreviousSoftMark = true;
                    droppedPreviousCount += this.#previous.length;
                    this.#previous = [];
                    this.#previousTrusted = false;
                    this.#previousViewRef = null;
                    this.#currentBoundaryId = null;
                    this.#previousBoundaryId = null;
                }
                else {
                    // History page truncated before reaching the boundary: cannot verify B continuity safely.
                    if (this.#previous.length > 0 || this.#previousTrusted)
                        revokedPreviousSoftMark = true;
                    droppedPreviousCount += this.#previous.length;
                    this.#previous = [];
                    this.#previousTrusted = false;
                    this.#previousViewRef = null;
                }
            }
        }
        const currentSegmentComplete = markers.length > 0 || evidence.historyComplete;
        // Verify C entries against observed current-segment ancestor turns (never numeric <=).
        // Disk-hydrated entries (viewRef === null) always require positive ancestor verification.
        // Live in-memory same-view entries are only pruned when the current segment scan is complete
        // (either a compaction boundary was reached or full thread history back to start was scanned);
        // bounded history truncation without any compaction marker never proves rollback.
        const beforeC = this.#current.length;
        this.#current = this.#current.filter((e) => currentSet.has(e.turnId) ||
            (!currentSegmentComplete &&
                e.viewRef !== null &&
                this.#currentViewRef !== null &&
                e.viewRef === this.#currentViewRef));
        droppedCurrentCount += beforeC - this.#current.length;
        // Verify B entries strictly against observed previous-segment ancestor turns.
        if (!this.#previousTrusted || latestMarker === null) {
            if (this.#previous.length > 0) {
                droppedPreviousCount += this.#previous.length;
                revokedPreviousSoftMark = true;
            }
            this.#previous = [];
            this.#previousTrusted = false;
        }
        else {
            const beforeB = this.#previous.length;
            // Only entries whose turnId is directly verified in previousSegmentTurns survive.
            // If the previous segment was truncated beyond the RPC window, unverified entries are
            // dropped rather than guessing from turn numbers or stale boundaries.
            this.#previous = this.#previous.filter((e) => previousSet.has(e.turnId));
            const droppedB = beforeB - this.#previous.length;
            droppedPreviousCount += droppedB;
            if (droppedB > 0 && this.#previous.length === 0) {
                revokedPreviousSoftMark = true;
            }
            if (!evidence.previousSegmentComplete && this.#previous.length === 0) {
                this.#previousTrusted = false;
            }
        }
        // Advance lightweight verified continuity anchor when no divergence was detected and the scan
        // was not interrupted mid-page by an unexpanded turn.
        if (divergenceReason === null && !evidence.pageInterrupted) {
            const newestCompleted = evidence.currentSegmentTurns[0] ?? null;
            if (newestCompleted !== null) {
                if (this.#anchorTurnId !== newestCompleted ||
                    this.#anchorBoundaryId !== latestMarker ||
                    this.#retainedCheckTurns.length > 0 ||
                    this.#retainedBoundaryId !== null) {
                    this.#anchorTurnId = newestCompleted;
                    this.#anchorBoundaryId = latestMarker;
                    this.#retainedCheckTurns = [];
                    this.#retainedBoundaryId = null;
                    anchorUpdated = true;
                }
            }
            else if (latestMarker !== null &&
                (this.#retainedCheckTurns.length > 0 || this.#retainedBoundaryId !== null)) {
                // Post-compaction segment has no completed turn yet, and prior checks passed against
                // previousSegmentTurns/markers; clear temporary post-invalidation check list while
                // keeping #currentBoundaryId as the active boundary anchor.
                this.#retainedCheckTurns = [];
                this.#retainedBoundaryId = null;
                anchorUpdated = true;
            }
        }
        return {
            droppedCurrentCount,
            droppedPreviousCount,
            revokedPreviousSoftMark,
            rolledToNewBoundary,
            anchorUpdated,
            divergenceReason,
        };
    }
    /** Current segment (C) confirmed revision refs — eligible for hard dedup. */
    currentRevisionRefs() {
        return [...new Set(this.#current.map((e) => e.revisionRef))];
    }
    /**
     * Previous segment (B) confirmed revision refs — soft-hint only, strictly disjoint from C.
     */
    previousRevisionRefs() {
        if (!this.#previousTrusted)
            return [];
        const cur = new Set(this.#current.map((e) => e.revisionRef));
        const out = [];
        for (const e of this.#previous) {
            if (!cur.has(e.revisionRef) && !out.includes(e.revisionRef))
                out.push(e.revisionRef);
        }
        return out;
    }
    currentEntries() {
        return this.#current;
    }
    previousEntries() {
        return this.#previousTrusted ? this.#previous : [];
    }
    exportSnapshot(scope) {
        const currentRefs = this.currentRevisionRefs();
        const latestTurn = scope.turn ?? this.#current.at(-1)?.turnId ?? null;
        return {
            version: 2,
            turn: latestTurn,
            refs: currentRefs,
            world: scope.world,
            sessionRef: scope.sessionRef,
            threadId: scope.threadId,
            branchEpoch: this.#branchEpoch,
            currentBoundaryId: this.#currentBoundaryId,
            previousBoundaryId: this.#previousBoundaryId,
            seenBoundaries: [...this.#seenBoundaries],
            current: this.#current.map((e) => ({ revisionRef: e.revisionRef, turnId: e.turnId })),
            previous: this.#previousTrusted
                ? this.#previous.map((e) => ({ revisionRef: e.revisionRef, turnId: e.turnId }))
                : [],
            previousTrusted: this.#previousTrusted,
            anchorTurnId: this.#anchorTurnId,
            anchorBoundaryId: this.#anchorBoundaryId,
            retainedCheckTurns: [...this.#retainedCheckTurns],
            retainedBoundaryId: this.#retainedBoundaryId,
        };
    }
    /** Hydrate from persisted snapshot; MUST be followed by reconcile(evidence) before trusting. */
    hydrateSnapshot(raw, expected) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
            return false;
        const s = raw;
        if (s.version !== 2 ||
            s.world !== expected.world ||
            s.sessionRef !== expected.sessionRef ||
            s.threadId !== expected.threadId ||
            !Number.isSafeInteger(s.branchEpoch) ||
            s.branchEpoch < 0 ||
            (s.currentBoundaryId !== null && typeof s.currentBoundaryId !== "string") ||
            (s.previousBoundaryId !== null && typeof s.previousBoundaryId !== "string") ||
            !Array.isArray(s.seenBoundaries) ||
            s.seenBoundaries.length > MAX_BOUNDARIES ||
            !s.seenBoundaries.every((b) => typeof b === "string" && b.length > 0 && b.length <= 512) ||
            !Array.isArray(s.current) ||
            s.current.length > MAX_ENTRIES ||
            !Array.isArray(s.previous) ||
            s.previous.length > MAX_ENTRIES ||
            typeof s.previousTrusted !== "boolean") {
            return false;
        }
        const parseEntries = (items) => {
            const out = [];
            for (const item of items) {
                if (!item || typeof item !== "object" || Array.isArray(item))
                    return null;
                const r = item;
                if (!validRevision(r.revisionRef) || !validTurn(r.turnId))
                    return null;
                out.push({ revisionRef: r.revisionRef, turnId: r.turnId, viewRef: null });
            }
            return dedupeEntries(out);
        };
        const cur = parseEntries(s.current);
        const prev = parseEntries(s.previous);
        if (!cur || !prev)
            return false;
        const anchorTurnId = s.anchorTurnId === undefined || s.anchorTurnId === null
            ? null
            : validTurn(s.anchorTurnId)
                ? s.anchorTurnId
                : undefined;
        const anchorBoundaryId = s.anchorBoundaryId === undefined || s.anchorBoundaryId === null
            ? null
            : typeof s.anchorBoundaryId === "string" && s.anchorBoundaryId.length <= 512
                ? s.anchorBoundaryId
                : undefined;
        const retainedBoundaryId = s.retainedBoundaryId === undefined || s.retainedBoundaryId === null
            ? null
            : typeof s.retainedBoundaryId === "string" && s.retainedBoundaryId.length <= 512
                ? s.retainedBoundaryId
                : undefined;
        let retainedCheckTurns = [];
        if (s.retainedCheckTurns !== undefined) {
            if (!Array.isArray(s.retainedCheckTurns) ||
                s.retainedCheckTurns.length > 32 ||
                !s.retainedCheckTurns.every((t) => validTurn(t))) {
                return false;
            }
            retainedCheckTurns = [...new Set(s.retainedCheckTurns)].slice(-16);
        }
        if (anchorTurnId === undefined || anchorBoundaryId === undefined || retainedBoundaryId === undefined) {
            return false;
        }
        this.#branchEpoch = s.branchEpoch;
        this.#currentBoundaryId = s.currentBoundaryId;
        this.#previousBoundaryId = s.previousBoundaryId;
        this.#seenBoundaries = [...s.seenBoundaries];
        this.#current = cur;
        this.#previous = s.previousTrusted ? prev : [];
        this.#previousTrusted = s.previousTrusted;
        this.#anchorTurnId = anchorTurnId ?? cur.at(-1)?.turnId ?? null;
        this.#anchorBoundaryId =
            anchorTurnId !== null ? anchorBoundaryId : (this.#currentBoundaryId ?? null);
        this.#retainedCheckTurns = retainedCheckTurns;
        this.#retainedBoundaryId = retainedBoundaryId;
        this.#currentViewRef = null;
        this.#previousViewRef = null;
        this.#awaitingPostCompactView = false;
        this.#hydrated = true;
        return true;
    }
    /** Backward-compatible hydration for legacy `.confirmed` files (`{ turn, refs }`). */
    hydrateLegacyConfirmed(raw) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw))
            return false;
        const s = raw;
        if (!validTurn(s.turn) || !Array.isArray(s.refs) || s.refs.length > MAX_ENTRIES)
            return false;
        const entries = [];
        for (const ref of s.refs) {
            if (!validRevision(ref))
                continue;
            entries.push({ revisionRef: ref, turnId: s.turn, viewRef: null });
        }
        this.#current = dedupeEntries(entries);
        this.#previous = [];
        this.#previousTrusted = false;
        this.#currentBoundaryId = null;
        this.#previousBoundaryId = null;
        this.#anchorTurnId = s.turn;
        this.#anchorBoundaryId = null;
        this.#retainedCheckTurns = [];
        this.#retainedBoundaryId = null;
        this.#hydrated = true;
        return true;
    }
    #recordSeenBoundary(boundaryId) {
        if (!boundaryId || this.#seenBoundaries.includes(boundaryId))
            return;
        this.#seenBoundaries.push(boundaryId);
        if (this.#seenBoundaries.length > MAX_BOUNDARIES) {
            this.#seenBoundaries = this.#seenBoundaries.slice(-MAX_BOUNDARIES);
        }
    }
}
/**
 * Serialized, monotonic-sequence asynchronous persistence for a single room's window file.
 *
 * - Next turn reads live memory immediately (0 ms wait for disk).
 * - Stale/slow older writes are skipped or strictly ordered behind newer sequence numbers,
 *   guaranteeing an older write can never overwrite a newer state.
 */
export class SegmentWindowStore {
    writer;
    #latestSeq = 0;
    #chain = Promise.resolve();
    #lastBytes = 0;
    constructor(writer = defaultAtomicWrite) {
        this.writer = writer;
    }
    get lastWrittenBytes() {
        return this.#lastBytes;
    }
    scheduleSave(path, snapshot) {
        const seq = ++this.#latestSeq;
        const payload = JSON.stringify(snapshot);
        this.#lastBytes = Buffer.byteLength(payload, "utf8");
        const task = this.#chain
            .catch(() => { })
            .then(async () => {
            if (seq < this.#latestSeq)
                return; // Superseded by a newer state; never overwrite.
            await this.writer(path, payload);
        })
            .catch(() => {
            // Persistence failure never corrupts in-memory state; restart will degrade honestly.
        });
        this.#chain = task;
        return task;
    }
    scheduleRemove(path) {
        const seq = ++this.#latestSeq;
        const task = this.#chain
            .catch(() => { })
            .then(async () => {
            if (seq < this.#latestSeq)
                return;
            await rm(path, { force: true }).catch(() => { });
        });
        this.#chain = task;
        return task;
    }
    async load(path) {
        await this.#chain.catch(() => { });
        try {
            return JSON.parse(await readFile(path, "utf8"));
        }
        catch {
            return null;
        }
    }
    flush() {
        return this.#chain.catch(() => { });
    }
}
async function defaultAtomicWrite(file, value) {
    const temp = file + "." + randomUUID();
    try {
        await mkdir(dirname(file), { recursive: true, mode: 0o700 });
        await writeFile(temp, value, { flag: "wx", mode: 0o600 });
        await rename(temp, file);
    }
    catch (error) {
        await rm(temp, { force: true }).catch(() => { });
        throw error;
    }
}
//# sourceMappingURL=segment-window.js.map