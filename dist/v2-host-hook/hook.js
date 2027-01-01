import { randomUUID } from "node:crypto";
import { decode, nativeEvent, LOCAL_VERSION, MAX_CONTEXT_BYTES, sha } from "./protocol.js";
export async function runHook(raw, transport, deadlineAt, write, originalDeadlineMono) {
    const deadlineMono = originalDeadlineMono ?? performance.now() + Math.max(0, deadlineAt - Date.now());
    try {
        const event = nativeEvent(decode(raw));
        const callRef = randomUUID();
        const reply = await transport.send({
            version: LOCAL_VERSION,
            kind: "EVENT",
            callRef,
            deadlineAt,
            event,
        }, Math.floor(deadlineMono - performance.now()));
        if (event.kind !== "UserPromptSubmit" ||
            reply.status !== "READY" ||
            reply.threadId !== event.threadId ||
            reply.turnId !== event.turnId ||
            typeof reply.deadlineAt !== "number" ||
            Date.now() >= reply.deadlineAt ||
            performance.now() >= deadlineMono ||
            reply.deadlineAt > deadlineAt ||
            typeof reply.bodyBase64 !== "string" ||
            !reply.handoffRef ||
            !reply.viewRef)
            return;
        const bytes = Buffer.from(reply.bodyBase64, "base64");
        if (!bytes.length ||
            bytes.length > MAX_CONTEXT_BYTES ||
            bytes.length !== reply.byteLength ||
            bytes.toString("base64") !== reply.bodyBase64 ||
            sha(bytes) !== reply.digest)
            return;
        const context = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
        // The checked native Windows seam reads this JSON safely across shell code pages.
        // Escapes affect the envelope encoding only. Decoding additionalContext yields the original N2.
        const output = Buffer.from(JSON.stringify({
            hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: context },
        }).replace(/[\u0080-\uffff]/g, (unit) => "\\u" + unit.charCodeAt(0).toString(16).padStart(4, "0")), "ascii");
        const handoff = {
            version: LOCAL_VERSION,
            callRef,
            deadlineAt,
            handoffRef: reply.handoffRef,
            threadId: event.threadId,
            turnId: event.turnId,
            viewRef: reply.viewRef,
            digest: sha(bytes),
            byteLength: bytes.length,
        };
        const outputDeadline = reply.deadlineAt;
        const remaining = () => Math.floor(Math.min(outputDeadline - Date.now(), deadlineMono - performance.now()));
        const allowed = await transport.send({ ...handoff, kind: "WRITE_BEGIN" }, remaining());
        if (allowed.status !== "WRITE_ALLOWED" || remaining() < 1)
            return;
        await write(output, performance.now() + remaining());
        if (remaining() < 1)
            return;
        await transport.send({ ...handoff, kind: "WRITE_ACK" }, remaining());
    }
    catch {
        /* fail open for the chat; no raw errors or payloads on stderr */
    }
}
//# sourceMappingURL=hook.js.map