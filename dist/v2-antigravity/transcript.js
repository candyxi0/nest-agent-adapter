import { readFile, lstat, realpath } from "node:fs/promises";
import { resolve, join, dirname } from "node:path";
export function turnsFromSteps(steps) {
    const turns = [];
    let current;
    let nextIndex = 0;
    let lastDialogueAtMs = null;
    for (const step of steps) {
        const id = "ag-step-" + step.step_index;
        const at = Date.parse(step.created_at);
        if (!Number.isSafeInteger(step.step_index) || step.step_index < 0 || !Number.isFinite(at))
            throw Error("AG_TRANSCRIPT_INVALID");
        // Text filtering loses step gaps and reply boundaries. Track time on the original sequence.
        if (step.step_index !== nextIndex)
            lastDialogueAtMs = null;
        nextIndex = step.step_index + 1;
        if (step.type === "USER_INPUT") {
            if (current)
                current.status = "completed";
            const human = step.source === "USER_EXPLICIT";
            current = {
                id,
                status: "inProgress",
                itemsView: "full",
                items: [],
                previousDialogueAtMs: human ? lastDialogueAtMs : null,
            };
            turns.push(current);
            lastDialogueAtMs = human && step.status === "DONE" ? at : null;
        }
        else if (step.type === "PLANNER_RESPONSE") {
            if (step.status !== "DONE")
                lastDialogueAtMs = null;
            else if (!step.tool_calls?.length)
                lastDialogueAtMs = typeof step.content === "string" && step.content.length > 0 ? at : null;
        }
        else if (!["SYSTEM_MESSAGE", "CHECKPOINT", "TOOL_CALL", "TOOL_RESULT"].includes(step.type)) {
            lastDialogueAtMs = null;
        }
        if (!current)
            continue;
        const time = { id, startedAtMs: at, completedAtMs: at };
        if (step.type === "USER_INPUT" && typeof step.content === "string") {
            current.items.push({
                ...time,
                type: "userMessage",
                content: [{ type: "text", text: step.content }],
            });
        }
        else if (step.type === "PLANNER_RESPONSE" &&
            step.status === "DONE" &&
            !step.tool_calls?.length &&
            typeof step.content === "string" &&
            !step.truncated_fields?.includes("content")) {
            current.items.push({
                ...time,
                type: "agentMessage",
                phase: "final_answer",
                text: step.content,
            });
            current.status = "completed";
        }
        else {
            current.items.push({
                ...time,
                type: step.type === "CHECKPOINT" ? "contextCompaction" : "hookPrompt",
            });
        }
    }
    return turns;
}
export async function readSteps(brain, id, file) {
    if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id))
        throw Error("AG_ID_INVALID");
    const expected = resolve(brain, id, ".system_generated/logs/transcript_full.jsonl");
    if (resolve(file) !== expected)
        throw Error("AG_TRANSCRIPT_SCOPE");
    const stat = await lstat(expected);
    if (!stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > 32 * 1024 * 1024 ||
        resolve(await realpath(expected)) !== expected)
        throw Error("AG_TRANSCRIPT_SCOPE");
    const raw = await readFile(expected, "utf8");
    const rows = new Map();
    for (const line of raw.split("\n").slice(0, -1)) {
        if (!line.trim())
            continue;
        const step = JSON.parse(line);
        if (!Number.isSafeInteger(step.step_index))
            throw Error("AG_TRANSCRIPT_INVALID");
        rows.set(step.step_index, step);
    }
    if (rows.size > 100000)
        throw Error("AG_TRANSCRIPT_CAPACITY");
    return [...rows.values()].sort((a, b) => a.step_index - b.step_index);
}
/** Native Antigravity transcripts normalized into the shared host-history read port. */
export class AntigravityHistory {
    brain;
    bindings = new Map();
    constructor(brain) {
        this.brain = brain;
    }
    async steps(id) {
        const b = this.bindings.get(id);
        if (!b)
            throw Error("AG_ROOM_UNKNOWN");
        return readSteps(this.brain, id, b.file);
    }
    async request(method, params, options) {
        options.signal.throwIfAborted();
        const id = String(params.threadId), b = this.bindings.get(id);
        if (!b)
            throw Error("AG_ROOM_UNKNOWN");
        if (method === "thread/read")
            return {
                thread: {
                    id,
                    source: "antigravity",
                    historyMode: "paginated",
                    ephemeral: false,
                    cwd: b.cwd || dirname(join(this.brain, id, "index")),
                    createdAt: b.createdAt ? Math.floor(Date.parse(b.createdAt) / 1000) : undefined,
                },
            };
        const turns = turnsFromSteps(await this.steps(id));
        options.signal.throwIfAborted();
        if (method === "thread/turns/list") {
            if (params.sortDirection === "desc")
                turns.reverse();
            const start = params.cursor == null ? 0 : turns.findIndex((t) => t.id === params.cursor);
            if (start < 0)
                throw Error("AG_CURSOR_INVALID");
            const limit = typeof params.limit === "number" ? params.limit : 32;
            return {
                data: turns.slice(start, start + limit),
                nextCursor: turns[start + limit]?.id ?? null,
            };
        }
        const turn = turns.find((t) => t.id === params.turnId);
        if (!turn)
            throw Error("AG_TURN_UNKNOWN");
        const start = params.cursor == null ? 0 : turn.items.findIndex((t) => t.id === params.cursor);
        if (start < 0)
            throw Error("AG_CURSOR_INVALID");
        const limit = typeof params.limit === "number" ? params.limit : 128;
        return {
            data: turn.items.slice(start, start + limit).map((item) => ({ turnId: turn.id, item })),
            nextCursor: turn.items[start + limit]?.id ?? null,
        };
    }
}
const prefix = "The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\nThe following system message was injected by a PreInvocation hook:\n";
const suffix = "\n</SYSTEM_MESSAGE>";
/** Only a complete native message or its exact known envelope is admissible. */
export function witnessedBody(steps, initial, accepts) {
    let injected = null;
    let expected = initial;
    for (const step of steps) {
        if (step.step_index < initial)
            continue;
        if (step.step_index !== expected++)
            return null;
        if (step.type === "USER_INPUT" || step.type === "CHECKPOINT")
            return null;
        if (step.type === "SYSTEM_MESSAGE" && step.status === "DONE" && typeof step.content === "string" &&
            !step.truncated_fields?.includes("content")) {
            const value = step.content;
            if (accepts(value))
                injected = value;
            else if (value.startsWith(prefix) && value.endsWith(suffix)) {
                const inner = value.slice(prefix.length, -suffix.length);
                if (accepts(inner))
                    injected = inner;
            }
        }
        if (step.type === "PLANNER_RESPONSE")
            return step.status === "DONE" ? injected : null;
    }
    return null;
}
export function modelWitness(steps, initial, body) {
    return witnessedBody(steps, initial, value => value === body) !== null;
}
//# sourceMappingURL=transcript.js.map