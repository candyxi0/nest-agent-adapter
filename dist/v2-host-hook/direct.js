import { boundedFile } from "./local.js";
import { decode, text } from "./protocol.js";
// Compare a copy only. No folding of quotes, internal whitespace or punctuation.
function key(value) {
    const trimmed = value.trim();
    let end = trimmed.length;
    while (end && ".!?。！？…".includes(trimmed[end - 1]))
        end--;
    return trimmed.slice(0, end).trimEnd();
}
export function loadDirectMatcher(file) {
    if (file === undefined)
        return () => false;
    try {
        if (typeof file !== "string" || /^[\\/]{2}/u.test(file))
            throw Error();
        const values = decode(boundedFile(file, 65536));
        if (!Array.isArray(values))
            throw Error();
        const phrases = new Set();
        for (const value of values) {
            const phrase = key(text(value, 65536));
            if (!/[\p{L}\p{N}]/u.test(phrase))
                throw Error();
            phrases.add(phrase);
        }
        return (prompt) => phrases.has(key(prompt));
    }
    catch {
        // Parsing errors can contain private material. Never log the cause or path.
        process.stderr.write("NEST_DIRECT_PHRASES_DISABLED\n");
        return () => false;
    }
}
//# sourceMappingURL=direct.js.map