import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
function sha256Hex(value) {
    return createHash("sha256").update(value).digest("hex");
}
/**
 * Verifies the real Codex CLI binary on disk (SHA-256) and runs `--version` directly
 * (no shell, no network) so hostAppVersion is measured from the verified binary rather than
 * trusted from a config literal or default constant.
 */
export function verifyCodexBinaryAndVersion(executablePath, expectedSha256, expectedVersion) {
    const actualSha = sha256Hex(readFileSync(executablePath));
    const aBuf = Buffer.from(actualSha, "ascii");
    const eBuf = Buffer.from(expectedSha256.toLowerCase(), "ascii");
    if (aBuf.length !== eBuf.length || !timingSafeEqual(aBuf, eBuf)) {
        throw new Error("CODEX_BINARY_SHA256_MISMATCH");
    }
    const run = spawnSync(executablePath, ["--version"], {
        encoding: "utf8",
        timeout: 5000,
        windowsHide: true,
        shell: false,
    });
    if (run.status !== 0) {
        throw new Error("CODEX_BINARY_VERSION_PROBE_FAILED");
    }
    const out = `${run.stdout ?? ""} ${run.stderr ?? ""}`.trim();
    const match = /\bcodex-cli\s+([0-9]+\.[0-9]+\.[0-9]+(?:-[A-Za-z0-9.-]+)?)\b/.exec(out);
    if (!match || match[1] !== expectedVersion) {
        throw new Error("CODEX_BINARY_VERSION_MISMATCH");
    }
    return Object.freeze({
        executablePath,
        sha256: actualSha,
        appVersion: match[1],
    });
}
/**
 * In-memory per-daemon-epoch registry binding each controlled MCP child launch to this live
 * host daemon. Restarting the bridge/host clears all sessions and rotates hostEpoch.
 * Borrowing a session from a different PID or after revocation immediately fails and revokes it.
 */
export class LaunchSessionRegistry {
    hostEpoch;
    platform;
    verifiedAppVersion;
    verifiedBinarySha256;
    #sessions = new Map();
    #closed = false;
    constructor(hostEpoch, platform, verifiedAppVersion, verifiedBinarySha256 = null) {
        this.hostEpoch = hostEpoch;
        this.platform = platform;
        this.verifiedAppVersion = verifiedAppVersion;
        this.verifiedBinarySha256 = verifiedBinarySha256;
    }
    issueSession(options) {
        if (this.#closed)
            throw new Error("LAUNCH_REGISTRY_CLOSED");
        const launchSessionId = "ls-" + randomUUID();
        const launchProof = randomBytes(32).toString("hex");
        const launchProofSha256 = sha256Hex(launchProof);
        this.#sessions.set(launchSessionId, {
            launchSessionId,
            launchProofSha256,
            hostEpoch: this.hostEpoch,
            worldRef: options.worldRef,
            platform: this.platform,
            boundPid: options.expectedPid !== undefined && Number.isInteger(options.expectedPid) && options.expectedPid > 0
                ? options.expectedPid
                : null,
            revoked: false,
        });
        return Object.freeze({
            launchSessionId,
            launchProof,
            launchProofSha256,
            hostEpoch: this.hostEpoch,
            worldRef: options.worldRef,
            platform: this.platform,
        });
    }
    verifyAndBind(input) {
        if (this.#closed)
            return { ok: false, reason: "BRIDGE_CLOSED" };
        if (typeof input.launchSessionId !== "string" ||
            !input.launchSessionId.length ||
            typeof input.launchProof !== "string" ||
            input.launchProof.length < 32 ||
            input.launchProof.length > 256 ||
            !Number.isInteger(input.clientPid) ||
            input.clientPid <= 0) {
            return { ok: false, reason: "INVALID_LAUNCH_CREDENTIALS" };
        }
        const session = this.#sessions.get(input.launchSessionId);
        if (!session || session.revoked || session.hostEpoch !== this.hostEpoch) {
            return { ok: false, reason: "LAUNCH_SESSION_INVALID" };
        }
        const offeredDigest = Buffer.from(sha256Hex(input.launchProof), "ascii");
        const expectedDigest = Buffer.from(session.launchProofSha256, "ascii");
        if (offeredDigest.length !== expectedDigest.length || !timingSafeEqual(offeredDigest, expectedDigest)) {
            return { ok: false, reason: "LAUNCH_PROOF_MISMATCH" };
        }
        if (session.boundPid === null) {
            session.boundPid = input.clientPid;
        }
        else if (session.boundPid !== input.clientPid) {
            // Cross-process borrowing / process replacement detected: fail closed and revoke session.
            session.revoked = true;
            return { ok: false, reason: "LAUNCH_PID_MISMATCH" };
        }
        return { ok: true, worldRef: session.worldRef };
    }
    revokeSession(launchSessionId) {
        const session = this.#sessions.get(launchSessionId);
        if (session)
            session.revoked = true;
        this.#sessions.delete(launchSessionId);
    }
    revokeAll() {
        this.#closed = true;
        for (const s of this.#sessions.values())
            s.revoked = true;
        this.#sessions.clear();
    }
    activeCount() {
        let count = 0;
        for (const s of this.#sessions.values()) {
            if (!s.revoked)
                count++;
        }
        return count;
    }
}
//# sourceMappingURL=host-launch-guard.js.map