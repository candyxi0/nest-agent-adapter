/** Fixed diagnostics: never attach native exceptions, headers, input, token paths, or peer text. */
export class HostClientError extends Error {
    code;
    disposition;
    constructor(code, disposition) {
        super("NEST_HOST_" + code);
        this.code = code;
        this.disposition = disposition;
        this.name = "HostClientError";
    }
    toJSON() {
        return { code: this.code, disposition: this.disposition };
    }
}
//# sourceMappingURL=errors.js.map