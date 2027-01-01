/** Default exception/JSON diagnostics contain fixed codes, never native error text. */
export class CodexHistoryError extends Error {
    code;
    #native;
    constructor(code, native) {
        super("CODEX_HISTORY_" + code);
        this.code = code;
        this.name = "CodexHistoryError";
        this.#native = native;
    }
    nativeFailure() {
        return this.#native === undefined ? undefined : structuredClone(this.#native);
    }
    toJSON() {
        return { code: this.code };
    }
}
export function record(value) {
    if (value === null || typeof value !== "object" || Array.isArray(value))
        throw new CodexHistoryError("PROTOCOL");
    return value;
}
/** JSON.parse alone silently accepts repeated keys. Scan all objects before decoding. */
export function strictJson(raw) {
    let i = 0;
    const bad = () => {
        throw new CodexHistoryError("PROTOCOL");
    };
    const ws = () => {
        while (/[\x20\t\r\n]/.test(raw[i] ?? "x"))
            i++;
    };
    const string = () => {
        const start = i++;
        while (i < raw.length) {
            const c = raw[i++];
            if (c === "\\") {
                i++;
                continue;
            }
            if (c === '"') {
                let value;
                try {
                    value = JSON.parse(raw.slice(start, i));
                }
                catch {
                    return bad();
                }
                if (Buffer.from(value).toString("utf8") !== value)
                    return bad();
                return value;
            }
        }
        return bad();
    };
    const value = (depth) => {
        if (depth > 64)
            bad();
        ws();
        if (raw[i] === '"') {
            string();
            return;
        }
        if (raw[i] === "{" || raw[i] === "[") {
            const object = raw[i++] === "{", end = object ? "}" : "]", keys = new Set();
            ws();
            if (raw[i] === end) {
                i++;
                return;
            }
            for (;;) {
                ws();
                if (object) {
                    if (raw[i] !== '"')
                        bad();
                    const key = string();
                    if (keys.has(key))
                        bad();
                    keys.add(key);
                    ws();
                    if (raw[i++] !== ":")
                        bad();
                }
                value(depth + 1);
                ws();
                if (raw[i] === end) {
                    i++;
                    return;
                }
                if (raw[i++] !== ",")
                    bad();
            }
        }
        const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(raw.slice(i));
        if (!token)
            bad();
        if (/^-?\d/.test(token[0]) && !Number.isFinite(Number(token[0])))
            bad();
        i += token[0].length;
    };
    try {
        value(0);
        ws();
        if (i !== raw.length)
            bad();
        return JSON.parse(raw);
    }
    catch {
        return bad();
    }
}
const validText = (v) => typeof v === "string" &&
    v.length > 0 &&
    !v.includes("\0") &&
    Buffer.from(v).toString("utf8") === v;
/** Only scalar public read fields; no caller object/accessor survives admission. */
export function freezeRead(method, input) {
    const fields = method === "thread/read"
        ? ["threadId", "includeTurns"]
        : method === "thread/turns/list"
            ? ["threadId", "cursor", "limit", "sortDirection", "itemsView"]
            : method === "thread/items/list"
                ? ["threadId", "cursor", "limit", "sortDirection", "turnId"]
                : null;
    if (!fields)
        throw new CodexHistoryError("METHOD_DENIED");
    if (!input || ![Object.prototype, null].includes(Object.getPrototypeOf(input)))
        throw new CodexHistoryError("INVALID_PARAMETERS");
    const copy = Object.create(null);
    for (const key of Reflect.ownKeys(input)) {
        const descriptor = Object.getOwnPropertyDescriptor(input, key);
        if (typeof key !== "string" || !fields.includes(key) || !("value" in descriptor))
            throw new CodexHistoryError("INVALID_PARAMETERS");
        copy[key] = descriptor.value;
    }
    const bad = () => {
        throw new CodexHistoryError("INVALID_PARAMETERS");
    };
    if (!validText(copy.threadId))
        bad();
    if (method === "thread/read" && copy.includeTurns !== false)
        bad();
    if ("cursor" in copy && copy.cursor !== null && typeof copy.cursor !== "string")
        bad();
    if (typeof copy.cursor === "string" && Buffer.from(copy.cursor).toString("utf8") !== copy.cursor)
        bad();
    if ("limit" in copy &&
        (!Number.isSafeInteger(copy.limit) ||
            copy.limit < 1 ||
            copy.limit > 128))
        bad();
    if ("sortDirection" in copy &&
        copy.sortDirection !== null &&
        (typeof copy.sortDirection !== "string" || !["asc", "desc"].includes(copy.sortDirection)))
        bad();
    if ("itemsView" in copy &&
        copy.itemsView !== null &&
        (typeof copy.itemsView !== "string" ||
            !["full", "notLoaded", "summary"].includes(copy.itemsView)))
        bad();
    if ("turnId" in copy && copy.turnId !== null && !validText(copy.turnId))
        bad();
    return Object.freeze(copy);
}
export function nativeFailure(value) {
    const e = record(value);
    if (!Number.isSafeInteger(e.code) || typeof e.message !== "string")
        throw new CodexHistoryError("PROTOCOL");
    const messageFits = Buffer.byteLength(e.message) <= 1024;
    const dataFits = e.data === undefined || Buffer.byteLength(JSON.stringify(e.data)) <= 4096;
    return Object.freeze({
        code: e.code,
        ...(messageFits ? { message: e.message } : {}),
        ...(dataFits && e.data !== undefined ? { data: e.data } : {}),
        detailsOmitted: !messageFits || !dataFits,
    });
}
//# sourceMappingURL=protocol.js.map