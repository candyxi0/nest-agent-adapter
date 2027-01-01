import { open, readFile, rename, unlink, lstat, mkdir } from "node:fs/promises";
import { dirname, isAbsolute } from "node:path";
import { createServer } from "node:net";
import { parseReceipt } from "./core.js";
import { Stop, binding, boundary, digest, equal, fields, id, integer, scope, text, timestamp, uuid, } from "./model.js";
function hash(v) {
    const h = text(v);
    if (!/^[0-9a-f]{64}$/.test(h))
        throw new Stop("CHECKPOINT_INVALID");
    return h;
}
function nullableText(v) {
    return v === null ? null : text(v);
}
function scan(v) {
    const s = fields(v, ["turnCursor", "relocating", "anchorPassed", "anchor", "active", "observed"]);
    if (typeof s.relocating !== "boolean" || typeof s.anchorPassed !== "boolean")
        throw new Stop("CHECKPOINT_INVALID");
    let anchor = null, active = null;
    if (s.anchor !== null) {
        const a = fields(s.anchor, ["id", "signature"]);
        anchor = { id: text(a.id), signature: hash(a.signature) };
    }
    if (s.active !== null) {
        const a = fields(s.active, ["id", "itemCursor", "passIndex", "known", "partial", "waiting"]);
        if (!Array.isArray(a.known))
            throw new Stop("CHECKPOINT_INVALID");
        const known = a.known.map((v) => {
            const k = fields(v, ["id", "signature"]);
            return { id: text(k.id), signature: hash(k.signature) };
        });
        if (new Set(known.map((k) => k.id)).size !== known.length)
            throw new Stop("CHECKPOINT_INVALID");
        const passIndex = integer(a.passIndex);
        if (passIndex > known.length)
            throw new Stop("CHECKPOINT_INVALID");
        let partial = null;
        if (a.partial !== null) {
            const p = fields(a.partial, ["id", "signature", "acceptedParts"]);
            partial = {
                id: text(p.id),
                signature: hash(p.signature),
                acceptedParts: integer(p.acceptedParts, 1),
            };
        }
        let waiting = null;
        if (a.waiting !== null) {
            const w = fields(a.waiting, ["id", "type"]);
            waiting = { id: text(w.id), type: text(w.type) };
        }
        active = {
            id: text(a.id),
            itemCursor: nullableText(a.itemCursor),
            passIndex,
            known,
            partial,
            waiting,
        };
    }
    if (!Array.isArray(s.observed))
        throw new Stop("CHECKPOINT_INVALID");
    const observed = s.observed.map((v) => {
        const d = fields(v, ["locator", "fingerprint", "obtainedAt"]);
        return {
            locator: text(d.locator),
            fingerprint: hash(d.fingerprint),
            obtainedAt: timestamp(d.obtainedAt),
        };
    });
    if (new Set(observed.map((o) => o.locator)).size !== observed.length)
        throw new Stop("CHECKPOINT_INVALID");
    return {
        turnCursor: nullableText(s.turnCursor),
        relocating: s.relocating,
        anchorPassed: s.anchorPassed,
        anchor,
        active,
        observed,
    };
}
function unit(v) {
    const u = fields(v, [
        "sequence",
        "cursor",
        "locator",
        "metadata",
        "obtainedAt",
        "textDigest",
        "fingerprint",
    ]);
    const m = fields(u.metadata, [
        "actor",
        "frame",
        "speakingAs",
        "sourceTime",
        "originKind",
        "originRefs",
    ]);
    if (!["user", "assistant"].includes(String(m.actor)) ||
        m.frame !== null ||
        m.speakingAs !== null ||
        m.originKind !== "HOST_CONTENT" ||
        !Array.isArray(m.originRefs) ||
        m.originRefs.length)
        throw new Stop("CHECKPOINT_INVALID");
    const metadata = {
        actor: m.actor,
        frame: null,
        speakingAs: null,
        sourceTime: m.sourceTime === null ? null : timestamp(m.sourceTime),
        originKind: "HOST_CONTENT",
        originRefs: [],
    };
    const locator = text(u.locator), cursor = text(u.cursor);
    if (locator !== cursor || Buffer.byteLength(locator) > 256)
        throw new Stop("CHECKPOINT_INVALID");
    return {
        sequence: integer(u.sequence, 1),
        cursor,
        locator,
        metadata,
        obtainedAt: timestamp(u.obtainedAt),
        textDigest: hash(u.textDigest),
        fingerprint: hash(u.fingerprint),
    };
}
function prepared(v, s) {
    if (v === null)
        return null;
    const p = fields(v, [
        "captureId",
        "notificationSequence",
        "fromExclusive",
        "readBinding",
        "obtainedAt",
        "expiresAt",
        "units",
        "httpDigest",
        "afterScan",
    ]);
    if (!Array.isArray(p.units) || !p.units.length || p.units.length > 4096)
        throw new Stop("CHECKPOINT_INVALID");
    const from = boundary(p.fromExclusive, s.sourceVersion), units = p.units.map(unit);
    for (let i = 0; i < units.length; i++)
        if (units[i].sequence !== (from?.sequence ?? 0) + i + 1)
            throw new Stop("CHECKPOINT_INVALID");
    return {
        captureId: id(p.captureId),
        notificationSequence: integer(p.notificationSequence, 1),
        fromExclusive: from,
        readBinding: binding(p.readBinding),
        obtainedAt: timestamp(p.obtainedAt),
        expiresAt: timestamp(p.expiresAt),
        units,
        httpDigest: hash(p.httpDigest),
        afterScan: scan(p.afterScan),
    };
}
function decode(raw, expected) {
    const c = fields(JSON.parse(raw), [
        "format",
        "scope",
        "notificationSequence",
        "acceptedThrough",
        "lastReceipt",
        "scan",
        "prepared",
        "recovery",
    ]);
    if (c.format !== "nest.codex-source.v1")
        throw new Stop("CHECKPOINT_INVALID");
    const s = scope(c.scope);
    if (!equal(s, expected))
        throw new Stop("SCOPE_MISMATCH");
    const cp = {
        format: c.format,
        scope: s,
        notificationSequence: integer(c.notificationSequence),
        acceptedThrough: boundary(c.acceptedThrough, s.sourceVersion),
        lastReceipt: c.lastReceipt === null ? null : parseReceipt(c.lastReceipt, s),
        scan: scan(c.scan),
        prepared: prepared(c.prepared, s),
        recovery: c.recovery === null
            ? null
            : { turnCursor: nullableText(fields(c.recovery, ["turnCursor"]).turnCursor) },
    };
    if ((cp.notificationSequence === 0) !== (cp.acceptedThrough === null) ||
        (cp.lastReceipt === null) !== (cp.acceptedThrough === null))
        throw new Stop("CHECKPOINT_INVALID");
    if (cp.lastReceipt &&
        (!equal(cp.lastReceipt.toInclusive, cp.acceptedThrough) ||
            cp.lastReceipt.notificationSequence !== cp.notificationSequence))
        throw new Stop("CHECKPOINT_INVALID");
    if (cp.prepared &&
        (!equal(cp.prepared.fromExclusive, cp.acceptedThrough) ||
            cp.prepared.notificationSequence !== cp.notificationSequence + 1))
        throw new Stop("CHECKPOINT_INVALID");
    if (cp.recovery !== null && cp.prepared === null)
        throw new Stop("CHECKPOINT_INVALID");
    return cp;
}
const errno = (e, code) => !!e && typeof e === "object" && "code" in e && e.code === code;
/** Windows pipe identity is independent of checkpoint path and temporary directory. */
export function sourceLockAddress(scope, platform = process.platform) {
    if (platform !== "win32")
        throw new Stop("INVALID_PROTOCOL");
    return ("\\\\.\\pipe\\hide-nest-codex-source-" +
        digest(JSON.stringify([scope.worldRef, scope.sourceId])));
}
async function closeServer(server) {
    await new Promise((resolve, reject) => server.close((error) => {
        if (error && !errno(error, "ERR_SERVER_NOT_RUNNING"))
            reject(new Stop("CHECKPOINT_INVALID"));
        else
            resolve();
    }));
}
export class CheckpointFile {
    path;
    scope;
    lock = null;
    lockFault = false;
    constructor(path, scope) {
        this.path = path;
        this.scope = scope;
        if (!isAbsolute(path))
            throw new Stop("CHECKPOINT_INVALID");
    }
    async acquire() {
        if (this.lock)
            throw new Stop("ALREADY_RUNNING");
        const address = sourceLockAddress(this.scope);
        // No pathname lock, PID probing, stale-owner takeover, or static reaper guard.
        // A connection has no authority to release the listening server's mutex.
        const server = createServer((socket) => socket.destroy());
        let fault = false;
        server.on("error", () => {
            fault = true;
        });
        try {
            await new Promise((resolve, reject) => {
                const failed = (error) => {
                    server.removeListener("listening", held);
                    reject(error);
                };
                const held = () => {
                    server.removeListener("error", failed);
                    resolve();
                };
                server.once("error", failed);
                server.once("listening", held);
                server.listen({ path: address, exclusive: true });
            });
            await mkdir(dirname(this.path), { recursive: true });
        }
        catch (e) {
            await closeServer(server);
            throw new Stop(errno(e, "EADDRINUSE") ? "ALREADY_RUNNING" : "CHECKPOINT_INVALID");
        }
        this.lock = server;
        this.lockFault = fault;
        server.on("error", () => {
            this.lockFault = true;
        });
    }
    async read() {
        try {
            const stat = await lstat(this.path);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 4 * 1024 * 1024)
                throw new Stop("CHECKPOINT_INVALID");
            return decode(await readFile(this.path, "utf8"), this.scope);
        }
        catch (e) {
            if (errno(e, "ENOENT"))
                return null;
            if (e instanceof Stop && e.code === "SCOPE_MISMATCH")
                throw e;
            throw new Stop("CHECKPOINT_INVALID");
        }
    }
    async write(cp) {
        if (!this.lock?.listening || this.lockFault)
            throw new Stop("ALREADY_RUNNING");
        const encoded = JSON.stringify(cp) + "\n";
        if (Buffer.byteLength(encoded) > 4 * 1024 * 1024)
            throw new Stop("CHECKPOINT_CAPACITY");
        decode(encoded, this.scope);
        const temp = this.path + "." + uuid() + ".tmp";
        const file = await open(temp, "wx", 0o600);
        let failure;
        try {
            try {
                await file.writeFile(encoded, "utf8");
                await file.sync();
            }
            finally {
                await file.close();
            }
            await rename(temp, this.path);
            // POSIX directory fsync makes replacement durable. Windows denies directory handles.
            if (process.platform !== "win32") {
                const dir = await open(dirname(this.path), "r");
                try {
                    await dir.sync();
                }
                finally {
                    await dir.close();
                }
            }
        }
        catch (e) {
            failure = e;
        }
        try {
            await unlink(temp);
        }
        catch (e) {
            if (!errno(e, "ENOENT"))
                failure ??= e;
        }
        if (failure)
            throw failure;
    }
    async release() {
        const lock = this.lock;
        if (!lock)
            return;
        await closeServer(lock);
        this.lock = null;
        this.lockFault = false;
    }
}
//# sourceMappingURL=checkpoint.js.map