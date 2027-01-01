import { setTimeout as delay } from "node:timers/promises";
import { Budget } from "./budget.js";
import { CheckpointFile } from "./checkpoint.js";
import { CoreClient, matchReceipt } from "./core.js";
import { HostReader } from "./host.js";
import { MAX_BYTES, MAX_UNITS, RETENTION_MS, Stop, body, digest, equal, fingerprint, fresh, next, scope, uuid, wireUnit, } from "./model.js";
function canonicalUtc(ms) {
    return new Date(ms)
        .toISOString()
        .replace(/\.000Z$/, "Z")
        .replace(/:00Z$/, "Z");
}
export class SourceCollector {
    options;
    scope;
    core;
    host;
    running = false;
    constructor(options) {
        this.scope = scope(options.scope);
        this.options = { ...options, scope: this.scope };
        for (const n of [
            options.intervalMs ?? 30_000,
            options.maxRequests ?? 64,
            options.maxPages ?? 32,
            options.ioTimeoutMs ?? 30_000,
            options.maxBatchBytes ?? MAX_BYTES,
            options.maxUnits ?? MAX_UNITS,
        ])
            if (!Number.isSafeInteger(n) || n < 1)
                throw new Stop("INVALID_PROTOCOL");
        if ((options.maxBatchBytes ?? MAX_BYTES) > MAX_BYTES ||
            (options.maxUnits ?? MAX_UNITS) > MAX_UNITS)
            throw new Stop("INVALID_PROTOCOL");
        this.core = new CoreClient(options.coreOrigin, options.tokenFile, this.scope);
        this.host = new HostReader(options.host, this.scope);
    }
    now() {
        const n = (this.options.now?.() ?? new Date()).getTime();
        if (!Number.isSafeInteger(n))
            throw new Stop("INVALID_PROTOCOL");
        return n;
    }
    align(cp, state, existed) {
        if (!existed && state.acceptedThrough !== null)
            throw new Stop("RECOVERY_GAP");
        if (cp.notificationSequence !== state.notificationSequence ||
            !equal(cp.acceptedThrough, state.acceptedThrough))
            throw new Stop("STATE_MISMATCH");
    }
    selectBinding(state, firstObtained) {
        if (state.pending) {
            if (Date.parse(state.pending.readBinding.expiresAt) <= this.now())
                throw new Stop("BINDING_EXPIRED");
            return state.pending.readBinding;
        }
        if (firstObtained + RETENTION_MS <= this.now())
            throw new Stop("BINDING_EXPIRED");
        return {
            kind: "BOUNDED_SNAPSHOT",
            reference: "codex-snapshot:" + uuid(),
            version: "v1",
            expiresAt: canonicalUtc(firstObtained + RETENTION_MS),
        };
    }
    plan(cp, state, units, materials, afterScan, captureId = uuid(), seal = true) {
        const times = units.map((u) => Date.parse(u.obtainedAt)), first = Math.min(...times), last = Math.max(...times);
        const readBinding = this.selectBinding(state, first);
        const expires = first + RETENTION_MS;
        const p = {
            captureId,
            notificationSequence: next(cp.notificationSequence),
            fromExclusive: cp.acceptedThrough,
            readBinding,
            obtainedAt: new Date(last).toISOString(),
            expiresAt: Date.parse(readBinding.expiresAt) < expires ? readBinding.expiresAt : canonicalUtc(expires),
            units,
            httpDigest: "",
            afterScan,
        };
        if (Date.parse(p.expiresAt) <= last)
            throw new Stop("BINDING_EXPIRED");
        if (seal)
            p.httpDigest = digest(body(p, materials));
        return p;
    }
    async confirm(cp, p, r, file) {
        matchReceipt(r, p, this.scope);
        cp.notificationSequence = r.notificationSequence;
        cp.acceptedThrough = r.toInclusive;
        cp.lastReceipt = r;
        cp.scan = p.afterScan;
        cp.prepared = null;
        cp.recovery = null;
        await file.write(cp);
    }
    reconstruct(p, materials) {
        if (materials.length !== p.units.length)
            throw new Stop("RECOVERY_GAP");
        for (let i = 0; i < materials.length; i++) {
            const m = materials[i], u = p.units[i];
            if (m.locator !== u.locator ||
                fingerprint(m) !== u.fingerprint ||
                digest(m.exactText) !== u.textDigest ||
                !equal(m.metadata, u.metadata))
                throw new Stop("CONTENT_CONFLICT");
        }
        const encoded = body(p, materials);
        if (digest(encoded) !== p.httpDigest)
            throw new Stop("CONTENT_CONFLICT");
        return encoded;
    }
    async send(cp, materials, file, budget) {
        for (let attempt = 0; attempt < 2; attempt++) {
            const p = cp.prepared;
            if (Date.parse(p.expiresAt) <= this.now() ||
                Date.parse(p.readBinding.expiresAt) <= this.now())
                throw new Stop("BINDING_EXPIRED");
            const response = await this.core.post(this.reconstruct(p, materials), budget);
            if (response.kind === "SUCCESS") {
                await this.confirm(cp, p, response.receipt, file);
                return "ACCEPTED";
            }
            if (response.kind === "UNKNOWN") {
                try {
                    const receipt = await this.core.receipt(p.captureId, budget);
                    if (receipt) {
                        await this.confirm(cp, p, receipt, file);
                        return "RECOVERED";
                    }
                }
                catch (e) {
                    if (e instanceof Stop &&
                        ["RECEIPT_MISMATCH", "AUTH_FAILED", "CANCELLED"].includes(e.code))
                        throw e;
                }
                return "UNCERTAIN";
            }
            if (response.reason === "EXPIRED")
                throw new Stop("BINDING_EXPIRED");
            if (response.reason === "IDENTITY")
                throw new Stop("SCOPE_MISMATCH");
            if (attempt === 0 && ["INCOMPLETE", "CONFLICT"].includes(response.reason)) {
                const state = await this.core.state(budget);
                this.align(cp, state, true);
                const replacement = this.plan(cp, state, p.units, materials, p.afterScan);
                if (equal(replacement.readBinding, p.readBinding))
                    return "REJECTED";
                cp.prepared = replacement;
                await file.write(cp);
                continue;
            }
            return "REJECTED";
        }
        return "REJECTED";
    }
    async collectOnce(signal) {
        let cp = null, acquired = false;
        const diagnostics = [];
        const file = new CheckpointFile(this.options.checkpointFile, this.scope);
        const result = (code, acceptedUnits = 0) => ({
            code,
            acceptedUnits,
            notificationSequence: cp?.notificationSequence ?? 0,
            diagnostics,
        });
        try {
            if (signal?.aborted)
                return result("CANCELLED");
            await file.acquire();
            acquired = true;
            const existing = await file.read();
            cp = existing ?? fresh(this.scope);
            if (!existing && this.options.firstWritableTurn) {
                // Persist the lower bound before any network I/O. Relocation skips older turns,
                // including when this Hook runs before the submitted turn appears in history.
                cp.scan.relocating = true;
                cp.scan.active = {
                    id: this.options.firstWritableTurn,
                    itemCursor: null,
                    passIndex: 0,
                    known: [],
                    partial: null,
                    waiting: null,
                };
                await file.write(cp);
            }
            const budget = new Budget(this.options.maxRequests ?? 64, this.options.maxPages ?? 32, this.options.ioTimeoutMs ?? 30_000, signal);
            if (cp.prepared) {
                const prepared = cp.prepared;
                const receipt = await this.core.receipt(prepared.captureId, budget);
                if (receipt) {
                    await this.confirm(cp, prepared, receipt, file);
                    return result("RECOVERED", prepared.units.length);
                }
                const state = await this.core.state(budget);
                this.align(cp, state, true);
                const materials = await this.host.rebuild(prepared.units.map((u) => u.locator), budget, cp.recovery ? cp.recovery.turnCursor : prepared.afterScan.turnCursor, async (cursor) => {
                    cp.recovery = { turnCursor: cursor };
                    await file.write(cp);
                });
                const code = await this.send(cp, materials, file, budget);
                return result(code, cp.prepared ? 0 : prepared.units.length);
            }
            const state = await this.core.state(budget);
            this.align(cp, state, existing !== null);
            if (state.pending && Date.parse(state.pending.readBinding.expiresAt) <= this.now())
                throw new Stop("BINDING_EXPIRED");
            const units = [], materials = [];
            let draft = structuredClone(cp.scan), oversized = false;
            const captureId = uuid();
            let unitBytes = 0;
            let scan;
            try {
                scan = await this.host.scan(cp.scan, budget, (material, scan) => {
                    draft = scan;
                    const fp = fingerprint(material), prior = scan.observed.find((o) => o.locator === material.locator);
                    if (prior && prior.fingerprint !== fp)
                        throw new Stop("CONTENT_CONFLICT");
                    if (!prior)
                        throw new Stop("CHECKPOINT_INVALID");
                    const obtained = prior.obtainedAt;
                    if (units.length >= (this.options.maxUnits ?? MAX_UNITS))
                        return false;
                    const unit = {
                        sequence: next((cp.acceptedThrough?.sequence ?? 0) + units.length),
                        cursor: material.locator,
                        locator: material.locator,
                        metadata: material.metadata,
                        obtainedAt: obtained,
                        textDigest: digest(material.exactText),
                        fingerprint: fp,
                    };
                    const test = this.plan(cp, state, [...units, unit], [...materials, material], scan, captureId, false);
                    const addedBytes = Buffer.byteLength(JSON.stringify(wireUnit(unit, material)));
                    const bytes = Buffer.byteLength(body({ ...test, units: [] }, [])) +
                        unitBytes +
                        addedBytes +
                        units.length;
                    if (bytes > (this.options.maxBatchBytes ?? MAX_BYTES)) {
                        oversized = units.length === 0;
                        return false;
                    }
                    units.push(unit);
                    materials.push(material);
                    unitBytes += addedBytes;
                    scan.observed = scan.observed.filter((o) => o.locator !== material.locator);
                    return true;
                }, (materials, scan) => {
                    draft = scan;
                    const obtainedAt = new Date(this.now()).toISOString();
                    for (const material of materials) {
                        const fp = fingerprint(material), prior = scan.observed.find((o) => o.locator === material.locator);
                        if (prior && prior.fingerprint !== fp)
                            throw new Stop("CONTENT_CONFLICT");
                        if (!prior)
                            scan.observed.push({ locator: material.locator, fingerprint: fp, obtainedAt });
                    }
                });
            }
            catch (e) {
                // A bounded read can end after a useful prefix was first obtained. Seal it
                // before returning, so the next round reconstructs its original timestamps.
                if (units.length) {
                    cp.prepared = this.plan(cp, state, units, materials, draft, captureId);
                    await file.write(cp);
                }
                else if (!equal(cp.scan, draft)) {
                    cp.scan = draft;
                    await file.write(cp);
                }
                throw e;
            }
            draft = scan.scan;
            diagnostics.push(...scan.diagnostics);
            if (!units.length) {
                cp.scan = draft;
                await file.write(cp);
                return result(oversized ? "UNIT_TOO_LARGE" : scan.reason);
            }
            const p = this.plan(cp, state, units, materials, draft, captureId);
            if (Buffer.byteLength(body(p, materials)) > (this.options.maxBatchBytes ?? MAX_BYTES))
                throw new Stop("UNIT_TOO_LARGE");
            cp.prepared = p;
            await file.write(cp); // Durable body-free PREPARED precedes every POST.
            const code = await this.send(cp, materials, file, budget);
            return result(code, cp.prepared ? 0 : units.length);
        }
        catch (e) {
            if (e instanceof Stop)
                return result(e.code);
            return result("INVALID_PROTOCOL");
        }
        finally {
            if (acquired)
                await file.release();
        }
    }
    /** Serialized: the delay starts only after the preceding round has finished. */
    async run(signal, onResult) {
        if (this.running)
            throw new Stop("ALREADY_RUNNING");
        this.running = true;
        try {
            while (!signal.aborted) {
                const result = await this.collectOnce(signal);
                await onResult?.(result);
                if (signal.aborted)
                    break;
                try {
                    await delay(this.options.intervalMs ?? 30_000, undefined, { signal });
                }
                catch (e) {
                    if (!signal.aborted)
                        throw e;
                }
            }
        }
        finally {
            this.running = false;
        }
    }
}
export async function collectOnce(options, signal) {
    return new SourceCollector(options).collectOnce(signal);
}
//# sourceMappingURL=collector.js.map