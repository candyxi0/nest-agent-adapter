/** Receives only completed native turns and IDs accepted by this room's prompt hook. */
export class SourceObservation {
    #observed = new Set();
    #fingerprints = new Map();
    #segment = null;
    #lastWindow = [];
    #marker = null;
    generation = 0;
    accept(turnId) {
        this.#observed.add(turnId);
    }
    rotate() {
        this.generation++;
        this.#observed.clear();
        this.#fingerprints.clear();
        this.#segment = null;
        this.#lastWindow = [];
    }
    update(snapshot) {
        if (snapshot?.compaction && snapshot.compaction !== this.#marker) {
            this.#marker = snapshot.compaction;
            this.rotate();
            return null;
        }
        const previous = this.#segment;
        const lastWindow = this.#lastWindow;
        this.#segment = null;
        this.#lastWindow = [];
        if (!snapshot?.valid)
            return null;
        let start = snapshot.turns.length;
        while (start > 0 && this.#observed.has(snapshot.turns[start - 1].id))
            start--;
        const observed = snapshot.turns.slice(start);
        const nextWindow = observed.map((turn) => turn.id);
        const wasVisible = lastWindow.filter((id) => nextWindow.includes(id));
        const stillVisible = nextWindow.filter((id) => lastWindow.includes(id));
        if (wasVisible.some((id, index) => id !== stillVisible[index]))
            return null;
        for (const turn of observed) {
            const known = this.#fingerprints.get(turn.id);
            if (known !== undefined && known !== turn.signature) {
                // This turn no longer establishes a continuous segment in this generation.
                this.#observed.delete(turn.id);
                return null;
            }
        }
        const material = observed.filter((turn) => turn.anchors.length > 0);
        const head = material[0], tail = material.at(-1);
        if (!head || !tail)
            return null;
        const overlap = previous && material.find((turn) => turn.id === previous.tailTurn);
        const retainHead = overlap &&
            overlap.anchors.at(-1)?.locator === previous.last.locator &&
            overlap.anchors.at(-1)?.textDigest === previous.last.textDigest;
        for (const turn of observed)
            this.#fingerprints.set(turn.id, turn.signature);
        this.#lastWindow = nextWindow;
        this.#segment = {
            first: retainHead ? previous.first : head.anchors[0],
            last: tail.anchors.at(-1),
            tailTurn: tail.id,
        };
        return this.#segment;
    }
}
//# sourceMappingURL=source-exclusion.js.map