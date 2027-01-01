import { request } from "node:http";
import { credential, port } from "../v2-host-hook/local.js";
/** One endpoint, original Host credential, bounded IO; no chat reads or protocol authority. */
export class EmissionQueue {
    #token;
    #port;
    #queue = [];
    #bytes = 0;
    #closed = false;
    #active;
    #inFlight = false;
    #running;
    #counts = { submitted: 0, saved: 0, notSaved: 0, expired: 0, dropped: 0, unavailable: 0 };
    constructor(core) {
        this.#port = port(core.origin);
        this.#token = credential(core.tokenFile);
    }
    enqueue(event) {
        const size = event.body.byteLength;
        if (this.#closed ||
            size < 1 ||
            size > 65536 ||
            this.#queue.length + (this.#inFlight ? 1 : 0) >= 64 ||
            this.#bytes + size > 1024 * 1024) {
            this.#counts.dropped++;
            return false;
        }
        const copy = { ...event, body: Uint8Array.from(event.body) };
        this.#queue.push(copy);
        this.#bytes += size;
        this.#kick();
        return true;
    }
    #kick() {
        if (!this.#running && !this.#closed && this.#queue.length) {
            this.#running = Promise.resolve()
                .then(() => this.#drain())
                .finally(() => {
                this.#running = undefined;
                this.#kick();
            });
        }
    }
    async #drain() {
        for (let event = this.#queue.shift(); event; event = this.#queue.shift()) {
            this.#inFlight = true;
            if (!this.#closed)
                await this.#send(event);
            this.#bytes -= event.body.byteLength;
            this.#inFlight = false;
        }
    }
    #send(event) {
        this.#counts.submitted++;
        const body = Buffer.from(JSON.stringify({
            version: "nest.host.emission.v1",
            eventRef: event.eventRef,
            retrievalRequestRef: event.retrievalRequestRef,
            ownerRef: event.ownerRef,
            sessionHandleRef: event.sessionHandleRef,
            viewRef: event.viewRef,
            turnRef: event.turnRef,
            emittedAt: event.emittedAt,
            digest: event.digest,
            bytes: event.body.byteLength,
            bodyBase64: Buffer.from(event.body).toString("base64"),
        }));
        return new Promise((resolve) => {
            let done = false;
            let timer;
            const finish = (outcome) => {
                if (done)
                    return;
                done = true;
                if (timer)
                    clearTimeout(timer);
                this.#counts[outcome]++;
                const active = this.#active;
                this.#active = undefined;
                active?.destroy();
                resolve();
            };
            try {
                const req = request({
                    hostname: "127.0.0.1",
                    port: this.#port,
                    path: "/internal/v2/host/emissions",
                    method: "POST",
                    agent: false,
                    maxHeaderSize: 8192,
                    headers: {
                        Authorization: "Bearer " + this.#token,
                        "Content-Type": "application/json",
                        "Content-Length": body.length,
                        Connection: "close",
                    },
                }, (res) => {
                    let received = 0;
                    const chunks = [];
                    res.on("data", (chunk) => {
                        received += chunk.length;
                        if (received > 4096)
                            finish("unavailable");
                        else
                            chunks.push(chunk);
                    });
                    res.on("error", () => finish("unavailable"));
                    res.on("end", () => {
                        try {
                            const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
                            if (!value || typeof value !== "object")
                                throw Error();
                            const r = value;
                            if ((res.statusCode !== 200 && res.statusCode !== 201) ||
                                r.version !== "nest.host.emission.v1" ||
                                r.eventRef !== event.eventRef)
                                throw Error();
                            finish(r.status === "SAVED"
                                ? "saved"
                                : r.status === "NOT_SAVED"
                                    ? "notSaved"
                                    : r.status === "EXPIRED"
                                        ? "expired"
                                        : "unavailable");
                        }
                        catch {
                            finish("unavailable");
                        }
                    });
                });
                this.#active = req;
                req.on("error", () => finish("unavailable"));
                timer = setTimeout(() => finish("unavailable"), 3000);
                req.end(body);
            }
            catch {
                finish("unavailable");
            }
        });
    }
    async close() {
        if (this.#closed)
            return;
        this.#closed = true;
        for (const event of this.#queue.splice(0)) {
            this.#bytes -= event.body.byteLength;
            this.#counts.dropped++;
        }
        this.#active?.destroy();
        await this.#running;
    }
    resources() {
        return {
            closed: this.#closed,
            queued: this.#queue.length,
            retainedBytes: this.#bytes,
            active: !!this.#active,
            counts: { ...this.#counts },
        };
    }
}
//# sourceMappingURL=client.js.map