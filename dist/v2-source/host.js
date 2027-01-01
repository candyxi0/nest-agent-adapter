import { createHash } from "node:crypto";
import { Stop, digest, fingerprint, object, text, } from "./model.js";
export class HostCursorInvalid extends Error {
}
function time(v) {
    return typeof v === "number" && Number.isSafeInteger(v) && Math.abs(v) <= 8_640_000_000_000_000
        ? v
        : null;
}
function itemTime(entry, item, name) {
    const a = time(entry[name]), b = time(item[name]);
    if (a !== null && b !== null && a !== b)
        throw new Stop("CONTENT_CONFLICT");
    return a ?? b;
}
const terminal = (status) => ["completed", "failed", "interrupted"].includes(status);
const knownExcluded = new Set([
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
function agentCandidateSignature(scope, turn, entry, item, itemId) {
    if (item.phase !== null && item.phase !== "final_answer")
        return null;
    const completed = itemTime(entry, item, "completedAtMs");
    const started = itemTime(entry, item, "startedAtMs");
    if (completed === null ||
        typeof item.text !== "string" ||
        !item.text.length ||
        Buffer.from(item.text).toString("utf8") !== item.text ||
        item.text.includes("\0"))
        return null;
    const locator = JSON.stringify([scope.threadId, turn.id, itemId, 0]);
    if (Buffer.byteLength(locator) > 256)
        return null;
    const material = {
        locator,
        exactText: item.text,
        metadata: {
            actor: "assistant",
            frame: null,
            speakingAs: null,
            sourceTime: started === null ? null : new Date(started).toISOString(),
            originKind: "HOST_CONTENT",
            originRefs: [],
        },
    };
    return digest(JSON.stringify([itemId, "agentMessage", "interrupted-final-candidate", [fingerprint(material)]]));
}
function parseItem(scope, turn, raw) {
    const e = object(raw), item = object(e.item), type = text(item.type), itemId = text(item.id);
    if (e.turnId !== turn.id || (e.threadId !== undefined && e.threadId !== scope.threadId))
        throw new Stop("CONTENT_CONFLICT");
    if (knownExcluded.has(type))
        return {
            signature: digest(JSON.stringify([itemId, type])),
            materials: [],
            waiting: false,
            diagnostics: ["EXCLUDED_" + type],
        };
    if (type !== "userMessage" && type !== "agentMessage")
        return { signature: "", materials: [], waiting: true, diagnostics: ["UNKNOWN_ITEM"] };
    const actor = type === "userMessage" ? "user" : "assistant";
    if (item.role !== undefined && item.role !== actor)
        throw new Stop("CONTENT_CONFLICT");
    if (type === "agentMessage" && ["failed", "interrupted"].includes(turn.status)) {
        const candidateSignature = turn.status === "interrupted" ? agentCandidateSignature(scope, turn, e, item, itemId) : null;
        return {
            signature: candidateSignature ?? digest(JSON.stringify([itemId, type, "excluded-public-partial"])),
            materials: [],
            waiting: false,
            diagnostics: ["INCOMPLETE_ASSISTANT_EXCLUDED"],
        };
    }
    if (type === "agentMessage" && ["commentary", "partial_answer"].includes(String(item.phase)))
        return {
            signature: digest(JSON.stringify([itemId, type, "excluded-public-partial"])),
            materials: [],
            waiting: false,
            diagnostics: ["PARTIAL_ASSISTANT_EXCLUDED"],
        };
    const completed = itemTime(e, item, "completedAtMs"), started = itemTime(e, item, "startedAtMs");
    if (completed === null ||
        (type === "agentMessage" &&
            (turn.status !== "completed" || (item.phase !== null && item.phase !== "final_answer"))))
        return { signature: "", materials: [], waiting: true, diagnostics: ["COMPLETION_PENDING"] };
    const metadata = {
        actor,
        frame: null,
        speakingAs: null,
        sourceTime: started === null ? null : new Date(started).toISOString(),
        originKind: "HOST_CONTENT",
        originRefs: [],
    };
    const parts = [];
    if (type === "userMessage") {
        if (!Array.isArray(item.content))
            throw new Stop("INVALID_PROTOCOL");
        for (let i = 0; i < item.content.length; i++) {
            const p = object(item.content[i]);
            if (p.type === "text") {
                if (typeof p.text !== "string" ||
                    Buffer.from(p.text).toString("utf8") !== p.text ||
                    p.text.includes("\0"))
                    throw new Stop("INVALID_PROTOCOL");
                if (p.text.length)
                    parts.push({ index: i, exactText: p.text });
            }
            else if (!["image", "localImage", "skill", "mention"].includes(String(p.type)))
                return {
                    signature: "",
                    materials: [],
                    waiting: true,
                    diagnostics: ["UNKNOWN_CONTENT_PART"],
                };
        }
    }
    else {
        if (typeof item.text !== "string" ||
            Buffer.from(item.text).toString("utf8") !== item.text ||
            item.text.includes("\0"))
            throw new Stop("INVALID_PROTOCOL");
        if (item.text.length)
            parts.push({ index: 0, exactText: item.text });
    }
    const materials = parts.map((p) => {
        const locator = JSON.stringify([scope.threadId, turn.id, itemId, p.index]);
        if (Buffer.byteLength(locator) > 256)
            throw new Stop("LOCATOR_TOO_LONG");
        return { locator, exactText: p.exactText, metadata };
    });
    return {
        signature: digest(JSON.stringify([itemId, type, materials.map(fingerprint)])),
        materials,
        waiting: false,
        diagnostics: materials.length ? [] : ["KNOWN_NON_TEXT"],
    };
}
function candidateSignatureForCompletedAgent(turn, rawItem, itemId, parsed) {
    if (turn.status !== "completed" ||
        rawItem.type !== "agentMessage" ||
        parsed.waiting ||
        !parsed.materials.length)
        return null;
    return digest(JSON.stringify([
        itemId,
        "agentMessage",
        "interrupted-final-candidate",
        parsed.materials.map(fingerprint),
    ]));
}
function confirmedPrefix(scope, turn, signature) {
    const known = [];
    const transitionKnown = [];
    const hash = createHash("sha256").update("[");
    const transitionHash = createHash("sha256").update("[");
    const matches = () => hash.copy().update("]").digest("hex") === signature;
    const matchesTransition = () => transitionHash.copy().update("]").digest("hex") === signature;
    if (matches())
        return { known, hasTransition: false };
    // Cross-process Codex SQLite reads can transiently observe an unfinished turn as
    // status="interrupted" after a final agentMessage is written but before turn_completed lands.
    // Only promote when the prior anchor bound that exact interrupted final candidate (same id,
    // same content/metadata fingerprint, same order, unaccepted), never failed/commentary/partial
    // exclusions or edited text or legacy anchors lacking candidate proof.
    // Preserve the candidate record in active.known until the item is verified and accepted during
    // thread/items/list so budget exhaustion, pagination, restarts, or between-RPC mutations cannot
    // drop the candidate constraint before acceptance.
    let firstTransitionIndex = null;
    let transitionSafe = turn.status === "completed";
    for (const item of turn.items) {
        const parsed = parseItem(scope, turn, { turnId: turn.id, item });
        if (parsed.waiting)
            return null;
        const rawItem = object(item);
        const id = text(rawItem.id);
        const record = { id, signature: parsed.signature };
        const candidateSig = candidateSignatureForCompletedAgent(turn, rawItem, id, parsed);
        const isCompletedAgent = candidateSig !== null;
        const transitionRecord = isCompletedAgent ? { id, signature: candidateSig } : record;
        if (known.length) {
            hash.update(",");
            transitionHash.update(",");
        }
        hash.update(JSON.stringify(record));
        transitionHash.update(JSON.stringify(transitionRecord));
        if (isCompletedAgent && firstTransitionIndex === null) {
            firstTransitionIndex = known.length;
        }
        else if (firstTransitionIndex !== null && parsed.materials.length > 0 && !isCompletedAgent) {
            transitionSafe = false;
        }
        known.push(record);
        transitionKnown.push(transitionRecord);
        if (matches())
            return { known, hasTransition: false };
        if (transitionSafe && firstTransitionIndex !== null && matchesTransition()) {
            return { known: transitionKnown, hasTransition: true };
        }
    }
    return null;
}
function page(value) {
    const p = object(value);
    if (!Array.isArray(p.data) || (p.nextCursor !== null && typeof p.nextCursor !== "string"))
        throw new Stop("INVALID_PROTOCOL");
    return { data: p.data, nextCursor: p.nextCursor };
}
function turn(raw, allowSummary = false) {
    const t = object(raw);
    const validView = t.itemsView === "full" || (allowSummary && t.itemsView === "summary");
    if (!["completed", "inProgress", "failed", "interrupted"].includes(String(t.status)) ||
        !validView ||
        (t.itemsView === "full" && !Array.isArray(t.items)))
        throw new Stop("INVALID_PROTOCOL");
    return {
        id: text(t.id),
        status: t.status,
        items: Array.isArray(t.items) ? t.items : [],
    };
}
export class HostReader {
    rpc;
    scope;
    constructor(rpc, scope) {
        this.rpc = rpc;
        this.scope = scope;
    }
    async read(method, params, budget) {
        // Check immediately before every send, including retries and exact-position recovery.
        if (params.threadId !== this.scope.threadId)
            throw new Stop("SCOPE_MISMATCH");
        try {
            return await budget.run((signal) => this.rpc.request(method, params, { signal }), true);
        }
        catch (e) {
            if (e instanceof Stop || e instanceof HostCursorInvalid)
                throw e;
            throw new Stop("SOURCE_UNAVAILABLE");
        }
    }
    async identity(budget) {
        const r = object(await this.read("thread/read", { threadId: this.scope.threadId, includeTurns: false }, budget)), t = object(r.thread);
        if (t.id !== this.scope.threadId)
            throw new Stop("SCOPE_MISMATCH");
        if (t.historyMode !== "paginated")
            throw new Stop("INVALID_PROTOCOL");
    }
    async scan(start, budget, accept, observe) {
        const scan = structuredClone(start), materials = [], diagnostics = [];
        let reason = "IDLE", reset = false;
        const visited = new Set();
        const finish = () => ({
            scan,
            materials,
            diagnostics: [...new Set(diagnostics)],
            reason,
        });
        await this.identity(budget);
        // When relocating toward a recent turn (e.g., FROM_NOW binding on a long-lived thread),
        // search backward from the tail in lightweight summary pages first so we land within <=16
        // turns of the target in 1-2 RPCs without scanning hundreds of ancient turns.
        const relocateTargetId = scan.relocating ? (scan.active?.id ?? scan.anchor?.id ?? null) : null;
        if (relocateTargetId && budget.maximumPages >= 24 && budget.available(20)) {
            let descCursor = null;
            const seenDesc = new Set();
            for (let step = 0; step < 8 && budget.available(19); step++) {
                const key = JSON.stringify(descCursor);
                if (seenDesc.has(key))
                    break;
                seenDesc.add(key);
                let descPage;
                try {
                    descPage = page(await this.read("thread/turns/list", {
                        threadId: this.scope.threadId,
                        limit: 16,
                        sortDirection: "desc",
                        itemsView: "summary",
                        cursor: descCursor,
                    }, budget));
                }
                catch {
                    break;
                }
                if (!descPage.data.length)
                    break;
                const found = descPage.data.some((entry) => {
                    try {
                        return text(object(entry).id) === relocateTargetId;
                    }
                    catch {
                        return false;
                    }
                });
                if (found) {
                    // Only jump via desc.nextCursor when the server actually honored multi-item desc paging.
                    if (descPage.nextCursor === null) {
                        scan.turnCursor = null;
                        diagnostics.push("TAIL_RELOCATED");
                    }
                    else if (descPage.data.length > 1) {
                        scan.turnCursor = descPage.nextCursor;
                        diagnostics.push("TAIL_RELOCATED");
                    }
                    break;
                }
                if (descPage.data.length <= 1 || descPage.nextCursor === null)
                    break;
                descCursor = descPage.nextCursor;
            }
        }
        while (budget.available(2)) {
            const visit = JSON.stringify([
                scan.turnCursor,
                scan.active?.id,
                scan.active?.itemCursor,
                scan.active?.passIndex,
                scan.anchor?.id,
            ]);
            if (visited.has(visit)) {
                reason = "WAITING";
                diagnostics.push("REPEATED_PAGE");
                return finish();
            }
            visited.add(visit);
            const wantSummary = scan.relocating && Boolean(scan.active || scan.anchor);
            let turns;
            try {
                turns = page(await this.read("thread/turns/list", {
                    threadId: this.scope.threadId,
                    limit: 1,
                    sortDirection: "asc",
                    itemsView: wantSummary ? "summary" : "full",
                    cursor: scan.turnCursor,
                }, budget));
            }
            catch (e) {
                if (e instanceof HostCursorInvalid && !reset) {
                    scan.turnCursor = null;
                    scan.relocating = true;
                    scan.anchorPassed = false;
                    reset = true;
                    visited.clear();
                    diagnostics.push("CURSOR_RELOCATING");
                    continue;
                }
                throw e instanceof HostCursorInvalid ? new Stop("CURSOR_INVALID") : e;
            }
            if (!turns.data.length) {
                reason = scan.active || scan.anchor ? "WAITING" : "IDLE";
                return finish();
            }
            if (turns.data.length !== 1)
                throw new Stop("INVALID_PROTOCOL");
            let rawTurn = object(turns.data[0]);
            let t = turn(rawTurn, wantSummary);
            if (wantSummary &&
                rawTurn.itemsView !== "full" &&
                !scan.active &&
                scan.anchor &&
                t.id === scan.anchor.id) {
                // Re-fetch the matched anchor turn with itemsView="full" to verify confirmedPrefix.
                const fullTurns = page(await this.read("thread/turns/list", {
                    threadId: this.scope.threadId,
                    limit: 1,
                    sortDirection: "asc",
                    itemsView: "full",
                    cursor: scan.turnCursor,
                }, budget));
                if (fullTurns.data.length !== 1)
                    throw new Stop("INVALID_PROTOCOL");
                rawTurn = object(fullTurns.data[0]);
                t = turn(rawTurn, false);
                turns = fullTurns;
            }
            let knownPrefix = [];
            if (!scan.active && scan.anchor) {
                if (t.id === scan.anchor.id) {
                    if (!terminal(t.status))
                        throw new Stop("CONTENT_CONFLICT");
                    const confirmed = confirmedPrefix(this.scope, t, scan.anchor.signature);
                    if (confirmed === null && t.items.length)
                        throw new Stop("CONTENT_CONFLICT");
                    scan.relocating = false;
                    if (confirmed !== null &&
                        (confirmed.hasTransition || confirmed.known.length < t.items.length)) {
                        // A terminal turn can gain a final reply after the first capture, or promote a
                        // previously anchored interrupted final candidate. Keep the ordered signatures
                        // (including any unaccepted candidate digests) in active.known until accepted.
                        knownPrefix = confirmed.known;
                        diagnostics.push("CONFIRMED_ANCHOR_APPENDED");
                    }
                    else {
                        if (confirmed === null)
                            diagnostics.push("CONFIRMED_ANCHOR_BODY_UNAVAILABLE");
                        if (turns.nextCursor === null)
                            return finish();
                        scan.turnCursor = turns.nextCursor;
                        scan.anchorPassed = true;
                        continue;
                    }
                }
                else if (scan.relocating) {
                    // Opaque cursor expired: search by the deterministic last closed turn id.
                    if (turns.nextCursor === null)
                        throw new Stop("RECOVERY_GAP");
                    scan.turnCursor = turns.nextCursor;
                    continue;
                }
                else if (!scan.anchorPassed) {
                    throw new Stop("ORDER_CONFLICT");
                }
            }
            if (scan.active && t.id !== scan.active.id) {
                if (!scan.relocating)
                    throw new Stop("ORDER_CONFLICT");
                if (turns.nextCursor === null)
                    throw new Stop("RECOVERY_GAP");
                scan.turnCursor = turns.nextCursor;
                continue;
            }
            if (!scan.active) {
                scan.active = {
                    id: t.id,
                    itemCursor: null,
                    passIndex: 0,
                    known: knownPrefix,
                    partial: null,
                    waiting: null,
                };
                scan.anchor = null;
                scan.anchorPassed = false;
            }
            scan.relocating = false;
            const active = scan.active;
            const itemCursors = new Set();
            while (budget.available(2)) {
                const cursorKey = JSON.stringify(active.itemCursor);
                if (itemCursors.has(cursorKey)) {
                    reason = "WAITING";
                    diagnostics.push("REPEATED_PAGE");
                    return finish();
                }
                itemCursors.add(cursorKey);
                let items;
                try {
                    items = page(await this.read("thread/items/list", {
                        threadId: this.scope.threadId,
                        turnId: t.id,
                        limit: 128,
                        sortDirection: "asc",
                        cursor: active.itemCursor,
                    }, budget));
                }
                catch (e) {
                    if (e instanceof HostCursorInvalid && active.itemCursor !== null) {
                        active.itemCursor = null;
                        active.passIndex = 0;
                        itemCursors.clear();
                        diagnostics.push("ITEM_CURSOR_RELOCATING");
                        continue;
                    }
                    throw e instanceof HostCursorInvalid ? new Stop("CURSOR_INVALID") : e;
                }
                const pageStartPassIndex = active.passIndex;
                const staged = items.data.map((raw) => {
                    const entry = object(raw), rawItem = object(entry.item), itemId = text(rawItem.id), parsed = parseItem(this.scope, t, entry);
                    const knownIndex = active.known.findIndex((k) => k.id === itemId);
                    const candidateSig = knownIndex >= 0
                        ? candidateSignatureForCompletedAgent(t, rawItem, itemId, parsed)
                        : null;
                    const isCandidatePromotion = knownIndex >= 0 &&
                        active.known[knownIndex].signature !== parsed.signature &&
                        candidateSig !== null &&
                        active.known[knownIndex].signature === candidateSig;
                    return { entry, rawItem, itemId, parsed, isCandidatePromotion };
                });
                // Verify known-prefix and candidate alignment before observing new materials on this page
                // so conflicting pages (edited candidate, changed ID/metadata, or reordered items) never
                // pollute scan.observed or overwrite the checkpoint scan state.
                {
                    let simPass = active.passIndex;
                    let simWaiting = active.waiting;
                    const toObserve = [];
                    for (const { rawItem, itemId, parsed, isCandidatePromotion } of staged) {
                        if (parsed.waiting) {
                            if (active.known.some((k) => k.id === itemId))
                                throw new Stop("CONTENT_CONFLICT");
                            const type = text(rawItem.type);
                            if (simWaiting && (simWaiting.id !== itemId || simWaiting.type !== type))
                                throw new Stop("CONTENT_CONFLICT");
                            break;
                        }
                        const index = active.known.findIndex((k) => k.id === itemId);
                        if (index >= 0) {
                            if (active.known[index].signature !== parsed.signature && !isCandidatePromotion)
                                throw new Stop("CONTENT_CONFLICT");
                            if (index === simPass) {
                                simPass++;
                            }
                            else if (!isCandidatePromotion && index === simPass - 1) {
                                continue;
                            }
                            else {
                                throw new Stop("ORDER_CONFLICT");
                            }
                            if (isCandidatePromotion) {
                                toObserve.push(...parsed.materials.slice(active.partial?.id === itemId ? active.partial.acceptedParts : 0));
                            }
                            continue;
                        }
                        if (simWaiting) {
                            if (simWaiting.id !== itemId) {
                                if (["failed", "interrupted"].includes(t.status) &&
                                    simWaiting.type === "agentMessage") {
                                    simWaiting = null;
                                }
                                else {
                                    break;
                                }
                            }
                            else {
                                if (simWaiting.type !== text(rawItem.type))
                                    throw new Stop("CONTENT_CONFLICT");
                                simWaiting = null;
                            }
                        }
                        if (simPass !== active.known.length)
                            throw new Stop("ORDER_CONFLICT");
                        toObserve.push(...parsed.materials.slice(active.partial?.id === itemId ? active.partial.acceptedParts : 0));
                    }
                    if (toObserve.length)
                        observe(toObserve, scan);
                }
                for (const { rawItem, itemId, parsed, isCandidatePromotion } of staged) {
                    diagnostics.push(...parsed.diagnostics);
                    if (parsed.waiting) {
                        if (active.known.some((k) => k.id === itemId))
                            throw new Stop("CONTENT_CONFLICT");
                        const type = text(rawItem.type);
                        if (active.waiting && (active.waiting.id !== itemId || active.waiting.type !== type))
                            throw new Stop("CONTENT_CONFLICT");
                        active.waiting = { id: itemId, type };
                        active.itemCursor = null;
                        active.passIndex = 0;
                        reason = "WAITING";
                        return finish();
                    }
                    const index = active.known.findIndex((k) => k.id === itemId);
                    if (index >= 0) {
                        if (active.known[index].signature !== parsed.signature && !isCandidatePromotion)
                            throw new Stop("CONTENT_CONFLICT");
                        if (isCandidatePromotion) {
                            if (index !== active.passIndex)
                                throw new Stop("ORDER_CONFLICT");
                            if (active.partial &&
                                (active.partial.id !== itemId || active.partial.signature !== parsed.signature))
                                throw new Stop("CONTENT_CONFLICT");
                            for (let part = active.partial?.acceptedParts ?? 0; part < parsed.materials.length; part++) {
                                const material = parsed.materials[part];
                                if (!accept(material, scan)) {
                                    active.passIndex = pageStartPassIndex;
                                    reason = "BUDGET_EXHAUSTED";
                                    return finish();
                                }
                                materials.push(material);
                                active.partial = {
                                    id: itemId,
                                    signature: parsed.signature,
                                    acceptedParts: part + 1,
                                };
                            }
                            active.partial = null;
                            active.known[index] = { id: itemId, signature: parsed.signature };
                            active.passIndex++;
                            continue;
                        }
                        if (index === active.passIndex) {
                            active.passIndex++;
                        }
                        else if (index !== active.passIndex - 1)
                            throw new Stop("ORDER_CONFLICT");
                        continue;
                    }
                    if (active.waiting) {
                        if (active.waiting.id !== itemId) {
                            if (["failed", "interrupted"].includes(t.status) &&
                                active.waiting.type === "agentMessage") {
                                active.waiting = null;
                                diagnostics.push("INCOMPLETE_ASSISTANT_EXCLUDED");
                            }
                            else {
                                active.itemCursor = null;
                                active.passIndex = 0;
                                reason = "WAITING";
                                diagnostics.push("WAITING_ITEM_MISSING");
                                return finish();
                            }
                        }
                        else {
                            if (active.waiting.type !== text(rawItem.type))
                                throw new Stop("CONTENT_CONFLICT");
                            active.waiting = null;
                        }
                    }
                    if (active.passIndex !== active.known.length)
                        throw new Stop("ORDER_CONFLICT");
                    // One item can have many content parts; accept a prefix without skipping its remainder.
                    if (active.partial &&
                        (active.partial.id !== itemId || active.partial.signature !== parsed.signature))
                        throw new Stop("CONTENT_CONFLICT");
                    for (let part = active.partial?.acceptedParts ?? 0; part < parsed.materials.length; part++) {
                        const material = parsed.materials[part];
                        if (!accept(material, scan)) {
                            active.passIndex = pageStartPassIndex;
                            reason = "BUDGET_EXHAUSTED";
                            return finish();
                        }
                        materials.push(material);
                        active.partial = { id: itemId, signature: parsed.signature, acceptedParts: part + 1 };
                    }
                    active.partial = null;
                    active.known.push({ id: itemId, signature: parsed.signature });
                    active.passIndex++;
                }
                if (items.nextCursor !== null) {
                    if (items.nextCursor === active.itemCursor) {
                        reason = "WAITING";
                        diagnostics.push("REPEATED_PAGE");
                        return finish();
                    }
                    active.itemCursor = items.nextCursor;
                    continue;
                }
                if (!items.data.length && !terminal(t.status)) {
                    active.itemCursor = null;
                    active.passIndex = 0;
                    reason = "WAITING";
                    diagnostics.push("IN_PROGRESS_EMPTY_RECHECK");
                    return finish();
                }
                if (active.passIndex < active.known.length)
                    throw new Stop("CONTENT_CONFLICT");
                if (active.waiting) {
                    if (["failed", "interrupted"].includes(t.status) &&
                        active.waiting.type === "agentMessage") {
                        active.waiting = null;
                        diagnostics.push("INCOMPLETE_ASSISTANT_EXCLUDED");
                    }
                    else {
                        active.itemCursor = null;
                        active.passIndex = 0;
                        reason = "WAITING";
                        diagnostics.push("WAITING_ITEM_MISSING");
                        return finish();
                    }
                }
                if (!terminal(t.status)) {
                    active.itemCursor = null;
                    active.passIndex = 0;
                    reason = "WAITING";
                    if (!items.data.length)
                        diagnostics.push("IN_PROGRESS_EMPTY_RECHECK");
                    return finish();
                }
                if (scan.observed.length)
                    throw new Stop("CONTENT_CONFLICT");
                const signature = digest(JSON.stringify(active.known));
                scan.active = null;
                scan.anchor = { id: t.id, signature };
                scan.anchorPassed = false;
                return finish();
            }
        }
        reason = "BUDGET_EXHAUSTED";
        return finish();
    }
    async rebuild(locators, budget, startCursor = null, onCursor) {
        await this.identity(budget);
        const wanted = new Map(), turnIds = [
            ...new Set(locators.map((l) => {
                const v = JSON.parse(l);
                if (!Array.isArray(v) ||
                    v.length !== 4 ||
                    v[0] !== this.scope.threadId ||
                    typeof v[1] !== "string")
                    throw new Stop("SCOPE_MISMATCH");
                return v[1];
            })),
        ];
        // Locate the original turns in host order; never sort ids or interpret cursors.
        let cursor = startCursor;
        const seen = new Set();
        let reset = false;
        while (turnIds.length) {
            if (seen.has(JSON.stringify(cursor)))
                throw new Stop("CURSOR_INVALID");
            seen.add(JSON.stringify(cursor));
            let turns;
            try {
                turns = page(await this.read("thread/turns/list", {
                    threadId: this.scope.threadId,
                    limit: 1,
                    sortDirection: "asc",
                    itemsView: "full",
                    cursor,
                }, budget));
            }
            catch (e) {
                if (e instanceof HostCursorInvalid && !reset) {
                    cursor = null;
                    reset = true;
                    seen.clear();
                    await onCursor?.(null);
                    continue;
                }
                throw e instanceof HostCursorInvalid ? new Stop("CURSOR_INVALID") : e;
            }
            for (const raw of turns.data) {
                const t = turn(raw), index = turnIds.indexOf(t.id);
                if (index < 0)
                    continue;
                for (const item of t.items) {
                    const p = parseItem(this.scope, t, { turnId: t.id, item });
                    for (const m of p.materials)
                        if (locators.includes(m.locator))
                            wanted.set(m.locator, m);
                }
                turnIds.splice(index, 1);
            }
            if (turns.nextCursor === null)
                break;
            cursor = turns.nextCursor;
            if (turnIds.length)
                await onCursor?.(cursor);
        }
        return locators.map((l) => {
            const m = wanted.get(l);
            if (!m)
                throw new Stop("RECOVERY_GAP");
            return m;
        });
    }
}
//# sourceMappingURL=host.js.map