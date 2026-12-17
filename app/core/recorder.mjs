// Records each voice call as a session (see sessions.mjs).
//
// A session starts when you join a call and ends when you leave it, switch
// calls, or Discord closes. Its folder is created at the first caption, so
// calls with captions off don't leave empty folders. If Discord reconnects to
// the same call within a minute (e.g. Vesktop reloads), the session continues.
import { EventEmitter } from "node:events";

import { TEST_SPEAKER } from "./service.mjs";
import { SessionStore } from "./sessions.mjs";

const RECONNECT_GRACE_MS = 60_000;
const FLUSH_MS = 2000;

export class Recorder extends EventEmitter {
    constructor(service, root, { enabled = () => true, engineName = () => null } = {}) {
        super();
        this.store = new SessionStore(root);
        this.enabled = enabled;
        this.engineName = engineName;
        this.call = null; // { channel, start } for the call you're in
        this.active = null; // open session, once it has a line
        this.graceTimer = null;
        this.flushTimer = setInterval(() => this.flush(), FLUSH_MS);

        service.on("discord", d => this.onDiscord(d));
        service.on("caption", c => this.onCaption(c));
    }

    current() {
        return this.active ? { ...this.active.meta } : null;
    }

    onDiscord({ connected, channel }) {
        if (!connected) {
            // Wait a moment before ending: Vesktop may just be reloading.
            if (this.call && !this.graceTimer) {
                this.graceTimer = setTimeout(() => {
                    this.graceTimer = null;
                    this.endCall();
                }, RECONNECT_GRACE_MS);
            }
            return;
        }
        const sameCall = this.call && channel && this.call.channel?.id === channel.id;
        if (this.graceTimer && (sameCall || !channel)) {
            clearTimeout(this.graceTimer);
            this.graceTimer = null;
            if (sameCall) return;
        }
        if (sameCall) return;
        this.endCall();
        if (channel) this.call = { channel, start: Date.now() };
    }

    onCaption(c) {
        if (!c.final || c.userId === TEST_SPEAKER || !this.enabled()) return;
        if (!this.active) {
            // Older plugins don't report the call; record it as an unnamed call.
            this.call ??= { channel: null, start: c.at };
            this.active = this.store.create({ channel: this.call.channel, start: this.call.start, engine: this.engineName() });
            this.emit("session", this.current());
        }
        this.store.addLine(this.active, c);
        this.emit("line", { session: this.active.meta.id, t: c.at, userId: c.userId, name: c.name, text: c.text });
    }

    flush() {
        if (!this.active) return;
        try {
            this.store.flush(this.active);
        } catch (e) {
            this.emit("error", e);
        }
    }

    endCall() {
        if (this.active) {
            try { this.store.end(this.active); } catch (e) { this.emit("error", e); }
            this.active = null;
            this.emit("session", null);
        }
        this.call = null;
    }

    close() {
        clearInterval(this.flushTimer);
        clearTimeout(this.graceTimer);
        this.endCall();
    }
}
