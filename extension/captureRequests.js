// SPDX-License-Identifier: GPL-2.0-or-later

// screenshot-taken carries only a file, not the save request that produced
// it. If two saves overlap, neither can safely be attributed to a choice.
export class CaptureRequests {
    constructor() {
        this._pending = new Set();
    }

    begin(owner, edit) {
        const request = {owner, edit, ambiguous: this._pending.size !== 0};
        for (const pending of this._pending)
            pending.ambiguous = true;
        this._pending.add(request);
        return request;
    }

    end(request) {
        this._pending.delete(request);
    }

    shouldOpen(owner) {
        if (this._pending.size !== 1)
            return false;
        const request = this._pending.values().next().value;
        if (request.owner !== owner || request.ambiguous || !request.edit)
            return false;

        // A save emits at most one screenshot-taken signal.
        request.edit = false;
        return true;
    }
}
