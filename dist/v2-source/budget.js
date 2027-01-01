import { Stop } from "./model.js";
export class Budget {
    maximumRequests;
    maximumPages;
    signal;
    requests = 0;
    pages = 0;
    end;
    constructor(maximumRequests, maximumPages, timeoutMs, signal) {
        this.maximumRequests = maximumRequests;
        this.maximumPages = maximumPages;
        this.signal = signal;
        for (const n of [maximumRequests, maximumPages, timeoutMs])
            if (!Number.isSafeInteger(n) || n < 1)
                throw new Stop("INVALID_PROTOCOL");
        this.end = Date.now() + timeoutMs;
    }
    available(reserve = 0) {
        return (this.requests + reserve < this.maximumRequests &&
            this.pages < this.maximumPages &&
            Date.now() < this.end &&
            !this.signal?.aborted);
    }
    async run(call, page = false) {
        if (this.signal?.aborted)
            throw new Stop("CANCELLED");
        if (this.requests >= this.maximumRequests ||
            Date.now() >= this.end ||
            (page && this.pages >= this.maximumPages))
            throw new Stop("BUDGET_EXHAUSTED");
        this.requests++;
        if (page)
            this.pages++;
        const controller = new AbortController();
        const cancel = () => controller.abort(new Stop("CANCELLED"));
        this.signal?.addEventListener("abort", cancel, { once: true });
        const timer = setTimeout(() => controller.abort(new Stop("BUDGET_EXHAUSTED")), Math.max(1, this.end - Date.now()));
        let rejectAbort;
        try {
            return await Promise.race([
                call(controller.signal),
                new Promise((_, reject) => {
                    rejectAbort = () => reject(controller.signal.reason);
                    controller.signal.addEventListener("abort", rejectAbort, { once: true });
                    if (controller.signal.aborted)
                        rejectAbort();
                }),
            ]);
        }
        finally {
            clearTimeout(timer);
            this.signal?.removeEventListener("abort", cancel);
            if (rejectAbort)
                controller.signal.removeEventListener("abort", rejectAbort);
        }
    }
}
//# sourceMappingURL=budget.js.map