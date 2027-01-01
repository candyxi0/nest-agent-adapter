import { readFile, writeFile, mkdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { sha } from "../v2-host-hook/protocol.js";
import { witnessedBody, turnsFromSteps } from "./transcript.js";
/** Local state is a hint; native bytes witness presence and Core rechecks exact source/emitted facts. */
export class AntigravityPresence {
    directory;
    world;
    history;
    constructor(directory, world, history) {
        this.directory = directory;
        this.world = world;
        this.history = history;
    }
    states = new Map();
    file(id) {
        return join(this.directory, sha(JSON.stringify([this.world, id])).slice(7) + ".json");
    }
    async save(state) {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        const path = this.file(state.thread), temp = path + "." + randomUUID();
        await writeFile(temp, JSON.stringify(state), { flag: "wx", mode: 0o600 });
        await rename(temp, path);
    }
    async resolved(id, turn, room) {
        if (!["READ_WRITE", "RECALL_ONLY"].includes(room.mode)) {
            this.states.delete(id);
            return;
        }
        let state = this.states.get(id);
        let rebound = false;
        if (!state) {
            const raw = await readFile(this.file(id), "utf8").catch((e) => {
                if (e.code === "ENOENT")
                    return null;
                throw e;
            });
            if (raw && Buffer.byteLength(raw) > 4 * 1024 * 1024)
                throw Error("AG_PRESENCE_CAPACITY");
            if (raw) {
                const parsed = JSON.parse(raw);
                if (parsed.version !== 1 ||
                    parsed.world !== this.world ||
                    parsed.thread !== id ||
                    typeof parsed.session !== "string" ||
                    typeof parsed.sourceId !== "string" ||
                    typeof parsed.sourceVersion !== "string" ||
                    !Array.isArray(parsed.deliveries) ||
                    parsed.deliveries.length > 64 ||
                    (parsed.captureStartTurn !== null && !/^ag-step-\d+$/.test(parsed.captureStartTurn)))
                    throw Error("AG_PRESENCE_SCOPE");
                if (parsed.session === room.sessionRef &&
                    parsed.sourceId === room.sourceId &&
                    parsed.sourceVersion === room.sourceVersion) {
                    state = parsed;
                    this.states.set(id, state);
                }
                else {
                    // Room was unbound/deleted and re-bound with a new authoritative session/source.
                    // Discard prior binding's deliveries and capture floor; never inherit across bindings.
                    rebound = true;
                }
            }
        }
        else if (state.session !== room.sessionRef ||
            state.sourceId !== room.sourceId ||
            state.sourceVersion !== room.sourceVersion) {
            state = undefined;
            rebound = true;
        }
        if (!state) {
            state = {
                version: 1,
                world: this.world,
                thread: id,
                session: room.sessionRef,
                sourceId: room.sourceId,
                sourceVersion: room.sourceVersion,
                captureStartTurn: null,
                deliveries: [],
            };
            this.states.set(id, state);
            if (rebound)
                await this.save(state);
        }
        if (room.mode === "READ_WRITE" && state.captureStartTurn === null) {
            state.captureStartTurn = turn;
            await this.save(state); // Before the first collector can begin.
        }
    }
    async prepared(id, initial, body, pack, n2Slice) {
        if (!pack)
            return;
        const state = this.states.get(id);
        const bodyBytes = Buffer.from(body, "utf8");
        const packBytes = Buffer.from(pack.bodyBase64, "base64");
        const offset = n2Slice ? n2Slice.byteOffset : 0;
        const length = n2Slice ? n2Slice.byteLength : bodyBytes.length;
        if (!state ||
            pack.receipt.key.worldRef !== state.world ||
            pack.receipt.key.sessionRef !== state.session ||
            !Number.isSafeInteger(offset) ||
            !Number.isSafeInteger(length) ||
            offset < 0 ||
            length < 1 ||
            offset + length > bodyBytes.length ||
            length !== pack.visibleBytes ||
            packBytes.length !== pack.visibleBytes ||
            sha(packBytes) !== pack.visibleDigest ||
            sha(bodyBytes.subarray(offset, offset + length)) !== pack.visibleDigest)
            throw Error("AG_PRESENCE_SCOPE");
        state.deliveries = state.deliveries.filter((d) => d.initial !== initial);
        state.deliveries.push({
            initial,
            bodyDigest: sha(body),
            n2ByteOffset: offset,
            n2ByteLength: length,
            pack,
        });
        state.deliveries = state.deliveries.slice(-64);
        await this.save(state); // A process restart after stdout cannot erase the prepared identity.
    }
    async read(id, turn) {
        const state = this.states.get(id);
        const result = {
            retainedBundles: [],
            fullRevisions: [],
            previousSegmentRetainedBundles: [],
            previousSegmentFullRevisions: [],
            sourceSegments: [],
        };
        if (!state)
            return result;
        const steps = await this.history.steps(id), current = Number(turn.replace(/^ag-step-/, ""));
        if (!Number.isSafeInteger(current) ||
            !steps.some((s) => s.step_index === current && s.type === "USER_INPUT"))
            return result;
        const checkpoints = steps
            .filter((s) => s.type === "CHECKPOINT" && s.step_index < current)
            .map((s) => s.step_index);
        const checkpoint = checkpoints.at(-1) ?? -1;
        const prevCheckpoint = checkpoints.length >= 2 ? checkpoints.at(-2) : -1;
        const currentSteps = steps.filter((s) => s.step_index > checkpoint && s.step_index < current);
        const previousSteps = checkpoints.length >= 1
            ? steps.filter((s) => s.step_index > prevCheckpoint && s.step_index < checkpoint)
            : [];
        // An unrelated missing export row does not erase an exact, completed delivery.
        // Only witnessed native checkpoints roll C -> B -> A+:
        // - (checkpoint, current): C segment (hard dedup eligible)
        // - (prevCheckpoint, checkpoint): B segment (soft hint only, never hard dedup)
        // - <= prevCheckpoint: A+ (evicted, restored to ordinary candidate eligibility)
        for (const d of state.deliveries) {
            const body = witnessedBody(d.initial > checkpoint ? currentSteps : previousSteps, d.initial, value => sha(value) === d.bodyDigest);
            if (!body)
                continue;
            const bodyBytes = Buffer.from(body, "utf8");
            const packBytes = Buffer.from(d.pack.bodyBase64, "base64");
            const offset = d.n2ByteOffset ?? 0;
            const length = d.n2ByteLength ?? bodyBytes.length;
            if (!Number.isSafeInteger(d.initial) ||
                d.initial >= current ||
                !Number.isSafeInteger(offset) ||
                !Number.isSafeInteger(length) ||
                offset < 0 ||
                length < 1 ||
                offset + length > bodyBytes.length ||
                length !== d.pack.visibleBytes ||
                packBytes.length !== d.pack.visibleBytes ||
                d.pack.receipt.key.worldRef !== state.world ||
                d.pack.receipt.key.sessionRef !== state.session ||
                sha(packBytes) !== d.pack.visibleDigest ||
                sha(bodyBytes.subarray(offset, offset + length)) !== d.pack.visibleDigest)
                continue;
            if (d.initial > checkpoint) {
                if (!result.retainedBundles.some((b) => b.bundleRef === d.pack.receipt.bundleRef))
                    result.retainedBundles.push({
                        bundleRef: d.pack.receipt.bundleRef,
                        visibleDigest: d.pack.visibleDigest,
                    });
                for (const s of d.pack.segments)
                    if (s.kind === "MEMORY" && s.presentation === "FULL" && s.coverage === "FULL")
                        result.fullRevisions.push(s.revisionRef);
            }
            else if (checkpoints.length >= 1 && d.initial > prevCheckpoint && d.initial < checkpoint) {
                if (!result.previousSegmentRetainedBundles.some((b) => b.bundleRef === d.pack.receipt.bundleRef))
                    result.previousSegmentRetainedBundles.push({
                        bundleRef: d.pack.receipt.bundleRef,
                        visibleDigest: d.pack.visibleDigest,
                    });
                for (const s of d.pack.segments)
                    if (s.kind === "MEMORY" && s.presentation === "FULL" && s.coverage === "FULL")
                        result.previousSegmentFullRevisions.push(s.revisionRef);
            }
        }
        result.fullRevisions = [...new Set(result.fullRevisions)];
        const currentSet = new Set(result.fullRevisions);
        result.previousSegmentFullRevisions = [...new Set(result.previousSegmentFullRevisions)].filter((ref) => !currentSet.has(ref));
        const currentBundleSet = new Set(result.retainedBundles.map((b) => b.bundleRef));
        result.previousSegmentRetainedBundles = result.previousSegmentRetainedBundles.filter((b) => !currentBundleSet.has(b.bundleRef));
        if (state.captureStartTurn === null)
            return result;
        const floor = Math.max(Number(state.captureStartTurn.replace("ag-step-", "")), checkpoint + 1);
        const active = steps.filter((s) => s.step_index >= floor && s.step_index < current);
        const runs = [];
        let run = [];
        for (const step of active) {
            if (step.truncated_fields?.includes("content") ||
                (run.length && step.step_index !== run.at(-1).step_index + 1)) {
                if (run.length)
                    runs.push(run);
                run = [];
            }
            if (!step.truncated_fields?.includes("content"))
                run.push(step);
        }
        if (run.length)
            runs.push(run);
        for (const run of runs) {
            const turns = turnsFromSteps(run), anchors = [];
            for (const t of turns)
                for (const item of t.items) {
                    const text = item.type === "userMessage"
                        ? item.content[0]?.text
                        : item.type === "agentMessage"
                            ? item.text
                            : null;
                    if (text)
                        anchors.push({
                            locator: JSON.stringify([id, t.id, item.id, 0]),
                            textDigest: sha(text),
                        });
                }
            if (anchors.length)
                result.sourceSegments.push({
                    first: anchors[0],
                    last: anchors.at(-1),
                    tailTurn: turns.at(-1).id,
                });
        }
        if (result.sourceSegments.length === 1)
            result.sourceSegment = result.sourceSegments[0];
        return result;
    }
}
//# sourceMappingURL=presence.js.map