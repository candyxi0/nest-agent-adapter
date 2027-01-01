import { record, text, reference, sha, turnReference } from "./protocol.js";
import { isMissingSourceRolloutError } from "./room-pause.js";
const excluded = new Set([
    "reasoning",
    "hookPrompt",
    "mcpToolCall",
    "functionCallOutput",
    "contextCompaction",
    "commandExecution",
    "fileChange",
    "webSearch",
    "imageView",
    "imageGeneration",
    "collabAgentToolCall",
    "enteredReviewMode",
    "exitedReviewMode",
    "plan",
]);
function instant(value) {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value < 253402214400000
        ? value : null;
}
// Use the host's offset at the event (including DST), never the deadline or the database clock.
export function turnMeta(received, submitted, previous) {
    const native = instant(submitted), prior = instant(previous);
    const at = native ?? received;
    const offset = -new Date(at).getTimezoneOffset();
    const pad = (n) => String(n).padStart(2, "0");
    const local = new Date(at + offset * 60000).toISOString().slice(0, -1);
    return {
        now: local + (offset < 0 ? "-" : "+") + pad(Math.floor(Math.abs(offset) / 60)) + ":" + pad(Math.abs(offset) % 60),
        nowSource: native === null ? "HOST_RECEIVED" : "NATIVE_SUBMIT",
        gapMinutes: prior === null || prior > at ? null : Math.floor((at - prior) / 60000),
    };
}
function splitTurnCompactions(turnId, items) {
    const beforePrompt = [];
    const afterPrompt = [];
    let sawUser = false;
    for (const rawItem of items) {
        if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem))
            continue;
        const item = rawItem;
        if (item.type === "userMessage") {
            sawUser = true;
        }
        else if (item.type === "contextCompaction") {
            const marker = JSON.stringify([turnId, text(item.id, 160)]);
            if (sawUser)
                afterPrompt.push(marker);
            else
                beforePrompt.push(marker);
        }
    }
    if (!sawUser)
        return { beforePrompt: [], afterPrompt: beforePrompt };
    return { beforePrompt, afterPrompt };
}
export const unknownPages = () => [
    { pageRef: "context-page:initial", kind: "INITIAL", messages: [], coverageBefore: "UNKNOWN" },
];
/** Bounded read-only RPC snapshot. A missing current boundary never authorizes using another turn. */
export async function nearby(rpc, threadId, currentTurnId, beforeMs, signal, sourceSnapshot, onMainThread, onWindowHistory, onContinuity, onTime) {
    const proof = [];
    const proofItemIds = new Set();
    let compaction = null;
    let markerIndex = Infinity;
    let proofValid = true;
    let continuityReported = false;
    let threadReadSucceeded = false;
    let turnsListVerified = false;
    let resolvedNativeMain = false;
    const reportContinuity = (outcome) => {
        if (continuityReported)
            return;
        continuityReported = true;
        onContinuity?.(outcome);
    };
    const report = () => sourceSnapshot?.({ turns: proof.reverse(), compaction, valid: proofValid });
    const mark = (index, turn, item) => {
        if (index > markerIndex)
            return;
        markerIndex = index;
        compaction = JSON.stringify([turn, item]);
    };
    try {
        const identity = record(record(await rpc.request("thread/read", { threadId, includeTurns: false }, { signal }))
            .thread);
        if (identity.id !== threadId || identity.historyMode !== "paginated") {
            reportContinuity({ status: "UNVERIFIED", reason: "INVALID_RESPONSE" });
            return unknownPages();
        }
        threadReadSucceeded = true;
        if (identity.forkedFromId != null || identity.parentThreadId != null) {
            reportContinuity({ status: "DIVERGED", reason: "FORKED_THREAD" });
            return unknownPages();
        }
        const nativeMain = identity.ephemeral === false &&
            identity.parentThreadId == null &&
            identity.forkedFromId == null &&
            typeof identity.source === "string" &&
            ["appServer", "vscode", "cli", "antigravity"].includes(identity.source);
        resolvedNativeMain = nativeMain;
        const page = record(await rpc.request("thread/turns/list", { threadId, limit: 32, sortDirection: "desc", itemsView: "full", cursor: null }, { signal }));
        if (!Array.isArray(page.data) ||
            page.data.length > 32 ||
            (page.nextCursor !== null && typeof page.nextCursor !== "string")) {
            reportContinuity({ status: "UNVERIFIED", reason: "INVALID_RESPONSE" });
            return unknownPages();
        }
        const turns = page.data.map(record), ids = turns.map((t) => text(t.id, 160));
        if (new Set(ids).size !== ids.length ||
            turns.some((t) => t.threadId !== undefined && t.threadId !== threadId)) {
            reportContinuity({ status: "UNVERIFIED", reason: "INVALID_RESPONSE" });
            return unknownPages();
        }
        const boundary = ids.indexOf(currentTurnId);
        const current = turns[0];
        const explicit = boundary === 0 && nativeMain && current.itemsView === "full" && Array.isArray(current.items)
            ? current.items.filter((item) => item?.type === "userMessage") : [];
        const submitted = explicit.length === 1 ? instant(explicit[0].startedAtMs) ?? instant(explicit[0].completedAtMs)
            : null;
        const adjacent = boundary === 0 && nativeMain && current.itemsView === "full" &&
            Array.isArray(current.items) && explicit.length <= 1;
        let previous = null;
        // Antigravity proves adjacency before filtering transcript text. A null there is final.
        const nativeSteps = identity.source === "antigravity";
        if (boundary === 0 && nativeMain)
            onTime?.(submitted, nativeSteps && adjacent ? instant(current.previousDialogueAtMs) : null);
        turnsListVerified = true;
        if (!signal.aborted && nativeMain) {
            // Full native turns can prove continuity even when individual message timestamps
            // are unavailable, or the pending Hook turn has not been persisted yet.
            const continuous = [];
            if (boundary <= 0) {
                for (const [i, turn] of turns.entries()) {
                    if (turn.itemsView !== "full" || (turn.items !== undefined && !Array.isArray(turn.items)))
                        break;
                    const items = Array.isArray(turn.items) ? turn.items : [];
                    const { beforePrompt, afterPrompt } = splitTurnCompactions(ids[i], items);
                    if (i === boundary) {
                        if (beforePrompt.length || afterPrompt.length)
                            break;
                        continue;
                    }
                    if (afterPrompt.length)
                        break;
                    if (turn.status === "completed")
                        continuous.push(ids[i]);
                    if (beforePrompt.length)
                        break;
                }
            }
            onMainThread?.(continuous);
        }
        if (!signal.aborted && onWindowHistory && boundary <= 0) {
            // Extract ordered compaction markers and C/B ancestor turn sets from the same bounded page
            // (zero extra RPC calls). `turns` is descending (index 0 = newest).
            const markersDesc = [];
            const currentSegmentTurns = [];
            const presentCurrentTurns = [];
            const previousSegmentTurns = [];
            const presentPreviousTurns = [];
            let segmentIndex = 0; // 0 = C, 1 = B, 2+ = A+
            let scanComplete = page.nextCursor === null;
            let sawSecondBoundary = false;
            let pageInterrupted = false;
            for (const [i, turn] of turns.entries()) {
                if (i === boundary) {
                    if (turn.itemsView === "full" && Array.isArray(turn.items)) {
                        const { beforePrompt } = splitTurnCompactions(ids[i], turn.items);
                        for (let m = beforePrompt.length - 1; m >= 0; m--) {
                            markersDesc.push(beforePrompt[m]);
                            segmentIndex++;
                            if (segmentIndex >= 2)
                                sawSecondBoundary = true;
                        }
                    }
                    continue;
                }
                if (turn.itemsView !== "full" || (turn.items !== undefined && !Array.isArray(turn.items))) {
                    scanComplete = false;
                    pageInterrupted = true;
                    break;
                }
                const items = Array.isArray(turn.items) ? turn.items : [];
                const { beforePrompt, afterPrompt } = splitTurnCompactions(ids[i], items);
                // Markers occurring at/after this turn's prompt (or standalone compact turns) separate
                // newer turns from this turn. Markers strictly before this turn's userMessage (Codex
                // pre-prompt auto-compaction) separate this turn from older turns.
                for (let m = afterPrompt.length - 1; m >= 0; m--) {
                    markersDesc.push(afterPrompt[m]);
                    segmentIndex++;
                    if (segmentIndex >= 2)
                        sawSecondBoundary = true;
                }
                // Keep turn-list ancestor presence decoupled from nearby-context eligibility:
                // failed/interrupted/inProgress full-view turns are not added as completed context turns,
                // but they MUST NOT truncate ancestor scanning or mark complete history incomplete.
                if (turn.status === "completed") {
                    if (segmentIndex === 0)
                        currentSegmentTurns.push(ids[i]);
                    else if (segmentIndex === 1)
                        previousSegmentTurns.push(ids[i]);
                }
                else {
                    if (segmentIndex === 0)
                        presentCurrentTurns.push(ids[i]);
                    else if (segmentIndex === 1)
                        presentPreviousTurns.push(ids[i]);
                }
                for (let m = beforePrompt.length - 1; m >= 0; m--) {
                    markersDesc.push(beforePrompt[m]);
                    segmentIndex++;
                    if (segmentIndex >= 2)
                        sawSecondBoundary = true;
                }
            }
            onWindowHistory({
                nativeMain,
                historyComplete: scanComplete,
                compactionMarkers: markersDesc.reverse(),
                currentSegmentTurns,
                previousSegmentTurns,
                previousSegmentComplete: sawSecondBoundary || (markersDesc.length >= 1 && scanComplete),
                ...(presentCurrentTurns.length ? { presentCurrentTurns } : {}),
                ...(presentPreviousTurns.length ? { presentPreviousTurns } : {}),
                ...(pageInterrupted ? { pageInterrupted: true } : {}),
            });
        }
        if (boundary < 0) {
            reportContinuity(signal.aborted
                ? { status: "UNVERIFIED", reason: "ABORTED" }
                : { status: "VERIFIED", nativeMain });
            return unknownPages();
        }
        if (sourceSnapshot) {
            // Full turn-list responses can already contain the marker, even outside the 6+6 prompt pages.
            for (const [index, turn] of turns.entries()) {
                if (!Array.isArray(turn.items))
                    continue;
                for (const value of turn.items) {
                    if (!value || typeof value !== "object" || Array.isArray(value))
                        continue;
                    const item = value;
                    if (item.type === "contextCompaction")
                        mark(index, ids[index], text(item.id, 160));
                }
                if (compaction)
                    break;
            }
        }
        let messages = [];
        let coverage = page.nextCursor === null ? "COMPLETE" : "UNKNOWN";
        const older = turns.slice(boundary + 1);
        for (let n = 0; n < older.length; n++) {
            const turn = older[n], turnId = text(turn.id, 160);
            if (turn.status !== "completed" || turn.itemsView !== "full") {
                coverage = "UNKNOWN";
                proofValid = false;
                break;
            }
            let items;
            try {
                items = record(await rpc.request("thread/items/list", { threadId, turnId, limit: 128, sortDirection: "asc", cursor: null }, { signal }));
            }
            catch (itemError) {
                if (!signal.aborted && isMissingSourceRolloutError(itemError)) {
                    // Codex native app-server returns -32600 missing source rollout on thread/items/list
                    // for healthy rotated multi-rollout old threads even when thread/turns/list succeeded
                    // with full items. Fall back to the full turn.items already returned by turns/list
                    // without pausing the room, while keeping proofValid conservative.
                    proofValid = false;
                    if (Array.isArray(turn.items) && turn.items.length <= 128) {
                        items = {
                            data: turn.items.map((item) => ({ turnId, threadId, item })),
                            nextCursor: null,
                        };
                    }
                    else {
                        coverage = "UNKNOWN";
                        break;
                    }
                }
                else {
                    throw itemError;
                }
            }
            if (!Array.isArray(items.data) || items.data.length > 128 || items.nextCursor !== null) {
                coverage = "UNKNOWN";
                proofValid = false;
                break;
            }
            const group = [], seen = new Set();
            const anchors = [], signature = [];
            let lastDialogue = null;
            for (const raw of items.data) {
                const entry = record(raw), item = record(entry.item), type = text(item.type, 64), id = text(item.id, 160);
                if (entry.turnId !== turnId ||
                    (entry.threadId !== undefined && entry.threadId !== threadId) ||
                    seen.has(id))
                    throw Error();
                seen.add(id);
                if (sourceSnapshot) {
                    if (proofItemIds.has(id))
                        proofValid = false;
                    proofItemIds.add(id);
                }
                if (sourceSnapshot && type === "contextCompaction")
                    mark(boundary + 1 + n, turnId, id);
                if (excluded.has(type) ||
                    (type === "agentMessage" && ["commentary", "partial_answer"].includes(String(item.phase)))) {
                    if (sourceSnapshot)
                        signature.push([id, type, item.phase ?? null]);
                    continue;
                }
                if (type !== "userMessage" && type !== "agentMessage")
                    throw Error();
                const at = entry.completedAtMs ?? item.completedAtMs;
                if (!Number.isSafeInteger(at) ||
                    at > beforeMs ||
                    (entry.completedAtMs != null &&
                        item.completedAtMs != null &&
                        entry.completedAtMs !== item.completedAtMs))
                    throw Error();
                if (type === "agentMessage" && item.phase !== null && item.phase !== "final_answer")
                    throw Error();
                const role = type === "userMessage" ? "USER" : "ASSISTANT";
                lastDialogue = at;
                if (item.role !== undefined && item.role !== (role === "USER" ? "user" : "assistant"))
                    throw Error();
                let parts;
                if (type === "userMessage") {
                    if (!Array.isArray(item.content))
                        throw Error();
                    parts = [];
                    for (const [index, part] of item.content.entries()) {
                        const p = record(part);
                        if (p.type === "text") {
                            if (p.text !== "")
                                parts.push({ body: text(p.text, 32768), index });
                        }
                        else if (!["image", "localImage", "skill", "mention"].includes(String(p.type)))
                            throw Error();
                    }
                }
                else
                    parts = item.text === "" ? [] : [{ body: text(item.text, 32768), index: 0 }];
                if (sourceSnapshot) {
                    const itemAnchors = parts.map(({ body, index }) => ({
                        locator: JSON.stringify([threadId, turnId, id, index]),
                        textDigest: sha(body),
                    }));
                    if (itemAnchors.some((anchor) => Buffer.byteLength(anchor.locator) > 256))
                        proofValid = false;
                    anchors.push(...itemAnchors);
                    signature.push([id, type, itemAnchors]);
                }
                parts.forEach(({ body }, i) => group.push({
                    materialRef: reference("material", threadId, turnId, id, String(i)),
                    turnRef: turnReference(threadId, turnId),
                    role,
                    text: body,
                    truncated: false,
                    completed: true,
                }));
            }
            if (!nativeSteps && adjacent && previous === null && lastDialogue !== null) {
                previous = lastDialogue;
                onTime?.(submitted, previous);
            }
            if (sourceSnapshot && boundary + 1 + n < markerIndex)
                proof.push({ id: turnId, signature: sha(JSON.stringify(signature)), anchors });
            messages = [...group, ...messages];
            if (messages.length > 12) {
                coverage = "MORE_AVAILABLE";
                break;
            }
        }
        if (signal.aborted) {
            reportContinuity({ status: "UNVERIFIED", reason: "ABORTED" });
            return unknownPages();
        }
        reportContinuity({ status: "VERIFIED", nativeMain });
        report();
        messages = messages.slice(-12);
        // True text can escape to more bytes than its UTF-8 size. Leave room for the original prompt,
        // known delivered fragments, and the rest of the B3/Task envelope without slicing messages.
        while (Buffer.byteLength(JSON.stringify(messages)) > 1024 * 1024) {
            messages.shift();
            coverage = "MORE_AVAILABLE";
        }
        const initial = {
            pageRef: "context-page:initial",
            kind: "INITIAL",
            messages: messages.slice(-6),
            coverageBefore: messages.length > 6 ? "MORE_AVAILABLE" : coverage,
        };
        return messages.length > 6
            ? [
                initial,
                {
                    pageRef: "context-page:deferred",
                    kind: "DEFERRED",
                    messages: messages.slice(0, -6),
                    coverageBefore: coverage,
                },
            ]
            : [initial];
    }
    catch (error) {
        if (compaction && !signal.aborted)
            sourceSnapshot?.({ turns: [], compaction, valid: false });
        if (signal.aborted) {
            reportContinuity({ status: "UNVERIFIED", reason: "ABORTED" });
        }
        else if (!turnsListVerified && threadReadSucceeded && isMissingSourceRolloutError(error)) {
            // Authoritative missing-source-rollout error on thread/turns/list after thread/read succeeded.
            onContinuity?.({ status: "DIVERGED", reason: "MISSING_SOURCE_ROLLOUT" });
        }
        else if (turnsListVerified) {
            // Turns list already succeeded; an items/list error only degrades contextPages.
            reportContinuity({ status: "VERIFIED", nativeMain: resolvedNativeMain });
        }
        else {
            reportContinuity({ status: "UNVERIFIED", reason: "TRANSIENT_READ_FAILED" });
        }
        return unknownPages();
    }
}
//# sourceMappingURL=nearby.js.map