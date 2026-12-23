// Records each voice call as a session (see sessions.mjs).
//
// A session is one voice channel's captions. Captions are recorded in segments: a
// segment starts when captions are on while you're in the call, and stops when you turn
// them off or leave. Each segment is marked in the transcript with "captions started" and
// "captions stopped" events, so every session starts and ends with one.
//
// Segments of the same voice channel are merged into one session when you stop and start
// captions without leaving, or leave and rejoin within 10 minutes. Joining another channel,
// or 10 minutes away, ends the session. A Discord reload (the plugin reconnecting to the
// same call within a minute) doesn't count as leaving at all.
//
// The session folder is created at the first line (caption or chat message), and a
// segment's "started" event is written with it, so captions turned on and off in silence
// leave nothing behind.
import { EventEmitter } from "node:events";

import { TEST_SPEAKER } from "./service.mjs";
import { SessionStore } from "./sessions.mjs";

const RECONNECT_GRACE_MS = 60_000;
const MERGE_MS = 10 * 60_000;
const FLUSH_MS = 2000;

export class Recorder extends EventEmitter {
    constructor(service, root, { enabled = () => true, recordAudio = () => false, engineName = () => null, mergeMs = MERGE_MS, graceMs = RECONNECT_GRACE_MS } = {}) {
        super();
        this.store = new SessionStore(root);
        this.enabled = enabled;
        this.recordAudio = recordAudio;
        this.engineName = engineName;
        this.mergeMs = mergeMs;
        this.graceMs = graceMs;
        this.call = null; // { channel } for the call you're in
        this.captionsOn = service.state === "running";
        this.active = null; // the open session, once it has a line
        this.activeChannelId = null;
        this.segment = null; // { start, written } while captions are on in a call
        this.paused = null; // timer that ends the session if you don't come back
        this.pendingPresence = []; // joins and leaves in this call from before its session started
        this.graceTimer = null;
        this.flushTimer = setInterval(() => this.flush(), FLUSH_MS);

        service.on("discord", d => this.onDiscord(d));
        service.on("state", s => this.onState(s));
        service.on("caption", c => this.onCaption(c));
    }

    /** The open session, with recording: whether captions are being saved to it right now
     * (false while it waits for you to come back after stopping captions or leaving). */
    current() {
        return this.active ? { ...this.active.meta, recording: !!this.segment } : null;
    }

    onState({ state }) {
        const on = state === "running";
        if (on === this.captionsOn) return;
        this.captionsOn = on;
        if (on) this.openSegment();
        else this.closeSegment(Date.now());
    }

    onDiscord({ connected, channel }) {
        if (!connected) {
            // Wait a moment: Vesktop may just be reloading.
            if (this.call && !this.graceTimer) {
                const at = Date.now();
                this.graceTimer = setTimeout(() => {
                    this.graceTimer = null;
                    this.leave(at);
                }, this.graceMs);
            }
            return;
        }
        const id = channel?.id ?? null;
        if (this.graceTimer) {
            clearTimeout(this.graceTimer);
            this.graceTimer = null;
            if (this.call && id && this.call.channel?.id === id) return; // back in the same call
        }
        if (this.call && id && this.call.channel?.id === id) return;
        if (this.call) this.leave(Date.now());
        if (!channel) return;
        // Joining: continue the session if it's the channel you left less than 10 minutes ago.
        if (this.active && this.paused && this.activeChannelId === id) {
            clearTimeout(this.paused);
            this.paused = null;
        } else {
            this.endSession();
        }
        this.call = { channel };
        this.openSegment();
    }

    openSegment() {
        if (this.call && this.captionsOn && !this.segment) {
            this.segment = { start: Date.now(), written: false };
            if (this.active) this.emit("session", this.current());
        }
    }

    closeSegment(at) {
        if (!this.segment) return;
        if (this.segment.written && this.active) this.write(() => this.store.addEvent(this.active, { at, event: "stopped" }));
        this.segment = null;
        if (this.active) this.emit("session", this.current());
    }

    /** You left the call: the session waits 10 minutes for you to come back. */
    leave(at) {
        this.closeSegment(at);
        this.call = null;
        this.pendingPresence = [];
        if (this.active && !this.paused) {
            this.paused = setTimeout(() => this.endSession(), this.mergeMs);
            this.paused.unref?.();
        }
    }

    /** The session for a new line, its folder created and its segment marked as started. */
    ensureSession(at) {
        if (!this.segment) {
            // Older plugins don't report the call or captions state: record an unnamed call.
            this.call ??= { channel: null };
            this.segment = { start: at, written: false };
        }
        if (!this.active) {
            this.active = this.store.create({ channel: this.call?.channel ?? null, start: this.segment.start, engine: this.engineName() });
            this.activeChannelId = this.call?.channel?.id ?? null;
            this.emit("session", this.current());
        }
        // Joins and leaves from before captions started (yours, when you joined) come first.
        for (const p of this.pendingPresence.splice(0)) this.store.addLine(this.active, p);
        if (!this.segment.written) {
            this.store.addEvent(this.active, { at: this.segment.start, event: "started" });
            this.segment.written = true;
            this.emit("event", { session: this.active.meta.id, t: this.segment.start, event: "started" });
        }
        return this.active;
    }

    onCaption(c) {
        if (!c.final || c.userId === TEST_SPEAKER || !this.enabled()) return;
        this.write(() => {
            const session = this.ensureSession(c.at);
            this.store.addLine(session, c);
            this.emit("line", { session: session.meta.id, t: c.at, userId: c.userId, name: c.name, text: c.text });
        });
    }

    /**
     * A chat message shown in the plugin's Live tab. Saved while captions are recording
     * (in a call with captions on). Returns whether it was saved.
     */
    addMessage({ at, userId, name, text, avatar, message }) {
        if (!this.enabled() || !this.call || !this.captionsOn) return false;
        let saved = false;
        this.write(() => {
            const session = this.ensureSession(at);
            this.store.addLine(session, { at, userId, name, text, avatar, message });
            saved = true;
        });
        return saved;
    }

    /**
     * Someone joined or left the call (self: you did). Saved with the call's session; from
     * before the session starts (you joined, then turned captions on), kept until it does,
     * and dropped if captions never record in this call. Returns whether it was kept.
     */
    addPresence({ at, userId, name, avatar, presence, self }) {
        if (!this.enabled() || !this.call) return false;
        const line = { at, userId, name, avatar, presence, self, text: "" };
        if (this.active) {
            let saved = false;
            this.write(() => { this.store.addLine(this.active, line); saved = true; });
            return saved;
        }
        this.pendingPresence.push(line);
        if (this.pendingPresence.length > 200) this.pendingPresence.shift();
        return true;
    }

    /**
     * A recorded utterance (an .ogg file's bytes), when recording voice is on: saved with the
     * call while captions record. One that finishes just after captions stop still belongs to
     * the call. Returns { session, userId, start, end, file }, or null if it wasn't kept.
     */
    addClip({ userId, start, end, data, fromSample, samples }) {
        if (!this.enabled() || !this.recordAudio() || !this.call || !(this.captionsOn || this.active)) return null;
        let out = null;
        this.write(() => {
            const session = this.active ?? this.ensureSession(start);
            out = { session: session.meta.id, ...this.store.addClip(session, { userId, start, end, data, fromSample, samples }) };
        });
        return out;
    }

    /** Everything up to this time has been read in the plugin. */
    markRead(t) {
        if (!this.active || !Number.isFinite(t)) return false;
        const meta = this.active.meta;
        if (meta.readUpTo && meta.readUpTo >= t) return true;
        meta.readUpTo = t;
        this.active.dirty = true;
        return true;
    }

    write(fn) {
        try { fn(); } catch (e) { this.emit("error", e); }
    }

    flush() {
        if (!this.active) return;
        this.write(() => this.store.flush(this.active));
    }

    endSession() {
        if (this.paused) clearTimeout(this.paused);
        this.paused = null;
        if (this.active) {
            const meta = this.active.meta;
            this.write(() => this.store.end(this.active, meta.lastStopped ?? Date.now()));
            this.active = null;
            this.activeChannelId = null;
            this.emit("session", null);
        }
    }

    close() {
        clearInterval(this.flushTimer);
        clearTimeout(this.graceTimer);
        this.closeSegment(Date.now());
        this.endSession();
    }
}
