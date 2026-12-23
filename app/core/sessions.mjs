// Recorded voice-call sessions.
//
// Each call is a folder you can browse by hand:
//
//   sessions/
//     2026/
//       2026-12-17/
//         14-32-05 My Server - general/
//           transcript.txt     readable transcript
//           transcript.jsonl   one line per caption, chat message or "captions
//                              started/stopped" event (what the app reads)
//           session.json       when, where, who, and how many lines
//
// Lines are appended as they arrive, and session.json is replaced atomically,
// so a crash loses at most the line being written. Sessions left open by a
// crash are closed on the next start.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { Worker } from "node:worker_threads";

import { writeFileAtomic } from "./fsutil.mjs";

const pad = n => String(n).padStart(2, "0");

/** Removes characters Windows doesn't allow in folder names. */
function safeName(text, max = 60) {
    const clean = String(text ?? "")
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/[. ]+$/, "");
    return clean.slice(0, max).trim() || "Call";
}

/** What each kind of join, leave or voice change in a call reads as, after the name. */
export const PRESENCE_TEXT = {
    joined: "joined the call",
    left: "left the call",
    muted: "muted",
    unmuted: "unmuted",
    deafened: "deafened",
    undeafened: "undeafened",
    streaming: "started streaming",
    "stream-ended": "stopped streaming",
    "camera-on": "turned on their camera",
    "camera-off": "turned off their camera",
};

/** "turned on their camera", or for you "turned on your camera". */
export const presenceText = (presence, self) => (PRESENCE_TEXT[presence] ?? presence).replace("their", self ? "your" : "their");

export function describeChannel(channel) {
    if (!channel) return "Voice call";
    if (channel.guildName && channel.name) return `${channel.guildName} - ${channel.name}`;
    return channel.name || channel.guildName || "Voice call";
}

/** A clip's file name: when it started, and whose it is. */
const CLIP_FILE = /^\d{10,16}-\d{1,20}\.ogg$/;

function writeJsonAtomic(file, data) {
    writeFileAtomic(file, JSON.stringify(data, null, 2));
}

export class SessionStore {
    constructor(root) {
        this.root = root;
        mkdirSync(root, { recursive: true });
        this.cache = null; // id -> meta, read from disk once
        this.searchWorker = null;
    }

    idFor(dir) {
        return relative(this.root, dir).split(sep).join("/");
    }

    dirFor(id) {
        const parts = String(id).split("/");
        if (parts.some(p => !p || p === "." || p === "..")) throw new Error("Bad session id");
        return join(this.root, ...parts);
    }

    /** Creates the folder for a call. `start` is when you joined. */
    create({ channel, start = Date.now(), engine = null }) {
        const d = new Date(start);
        const day = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
        const time = `${pad(d.getHours())}-${pad(d.getMinutes())}-${pad(d.getSeconds())}`;
        let dir = join(this.root, String(d.getFullYear()), day, `${time} ${safeName(describeChannel(channel))}`);
        for (let n = 2; existsSync(dir); n++) dir = `${dir.replace(/ \(\d+\)$/, "")} (${n})`;
        mkdirSync(dir, { recursive: true });

        const meta = {
            version: 1,
            id: this.idFor(dir),
            title: describeChannel(channel),
            channel: channel ?? null,
            start,
            end: null,
            engine,
            lines: 0,
            participants: {},
        };
        writeJsonAtomic(join(dir, "session.json"), meta);
        writeFileSync(join(dir, "transcript.txt"), `${meta.title}\nStarted ${d.toLocaleString()}\n\n`);
        this.cache?.set(meta.id, meta);
        return { dir, meta, dirty: false };
    }

    /**
     * A caption, or (with message) a chat message from a watched channel:
     * message = { id, channelId, guildId, channelName, attachments: [{ name, url, image }] },
     * or (with presence, one of PRESENCE_TEXT's keys) someone joining, leaving, muting,
     * streaming... in the call (self: you).
     */
    addLine(session, { at, userId, name, text, avatar, message, presence, self, from, to }) {
        const { dir, meta } = session;
        const line = { t: at, userId, name, text };
        // Where a caption is in the speaker's audio (samples), to play just this line of a recording.
        if (Number.isFinite(from) && Number.isFinite(to)) { line.from = from; line.to = to; }
        if (message) line.message = message;
        const time = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        if (presence) {
            line.presence = presence;
            if (self) line.self = true;
            appendFileSync(join(dir, "transcript.jsonl"), JSON.stringify(line) + "\n");
            appendFileSync(join(dir, "transcript.txt"), `[${time}] ${self ? "You" : name} ${presenceText(presence, self)}\n`);
            if (avatar) (meta.avatars ??= {})[userId] = avatar;
            session.dirty = true;
            return;
        }
        appendFileSync(join(dir, "transcript.jsonl"), JSON.stringify(line) + "\n");
        const files = message?.attachments?.length ? ` [${message.attachments.map(a => a.name).join(", ")}]` : "";
        appendFileSync(join(dir, "transcript.txt"), message
            ? `[${time}] ${name} in ${message.channelName}: ${text}${files}\n`
            : `[${time}] ${name}: ${text}\n`);
        meta.lines++;
        meta.participants[userId] = name;
        if (avatar) (meta.avatars ??= {})[userId] = avatar;
        meta.lastLine = at;
        session.dirty = true;
    }

    /** "Captions started" or "Captions stopped": where captions were turned on or off. */
    addEvent(session, { at, event }) {
        const { dir, meta } = session;
        appendFileSync(join(dir, "transcript.jsonl"), JSON.stringify({ t: at, event }) + "\n");
        const time = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        appendFileSync(join(dir, "transcript.txt"), `\n~~~ Captions ${event} at ${time} ~~~\n\n`);
        if (event === "stopped") meta.lastStopped = at;
        session.dirty = true;
    }

    /** Saves session.json if lines were added since the last save. */
    flush(session) {
        if (!session.dirty) return;
        writeJsonAtomic(join(session.dir, "session.json"), session.meta);
        this.cache?.set(session.meta.id, session.meta);
        session.dirty = false;
    }

    end(session, at = Date.now()) {
        session.meta.end = at;
        session.dirty = true;
        this.flush(session);
        appendFileSync(join(session.dir, "transcript.txt"), `\nEnded ${new Date(at).toLocaleString()}\n`);
    }

    /** All sessions, newest first. Read from disk the first time (or with refresh). */
    list({ refresh = false } = {}) {
        if (!this.cache || refresh) this.cache = new Map(this.scan().map(m => [m.id, m]));
        return [...this.cache.values()].map(m => ({ ...m })).sort((a, b) => b.start - a.start);
    }

    scan() {
        const out = [];
        const walk = (dir, depth) => {
            let entries;
            try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
            for (const e of entries) {
                if (!e.isDirectory()) continue;
                const child = join(dir, e.name);
                if (depth < 2) walk(child, depth + 1);
                else {
                    const meta = this.readMeta(child);
                    if (meta) out.push(meta);
                }
            }
        };
        walk(this.root, 0);
        return out;
    }

    readMeta(dir) {
        try {
            const meta = JSON.parse(readFileSync(join(dir, "session.json"), "utf8"));
            meta.id = this.idFor(dir);
            return meta;
        } catch {
            return null;
        }
    }

    /*
     * Recorded voice (opt-in): one Ogg Opus clip per utterance in the call's audio/ folder,
     * listed in clips.jsonl as { userId, start, end, file }. Caption lines aren't changed: the
     * plugin matches a line to the clip of the same person that it falls in or just after.
     */

    /** Saves a clip (an .ogg file's bytes) with a session. Returns its entry. */
    addClip(session, { userId, start, end, data, fromSample, samples }) {
        const dir = join(session.dir, "audio");
        mkdirSync(dir, { recursive: true });
        const file = `${start}-${userId}.ogg`;
        writeFileSync(join(dir, file), data);
        const entry = { userId, start, end, file };
        // Where the clip is in the speaker's audio (samples), matching caption lines' from/to.
        if (Number.isInteger(fromSample) && Number.isInteger(samples)) { entry.fromSample = fromSample; entry.samples = samples; }
        appendFileSync(join(session.dir, "clips.jsonl"), JSON.stringify(entry) + "\n");
        session.meta.audio = true;
        session.dirty = true;
        return entry;
    }

    /** A session's clips, oldest first, leaving out any whose file is gone. */
    readClips(id) {
        const dir = this.dirFor(id);
        let raw;
        try { raw = readFileSync(join(dir, "clips.jsonl"), "utf8"); } catch { return []; }
        const clips = [];
        for (const line of raw.split("\n")) {
            if (!line.trim()) continue;
            try {
                const c = JSON.parse(line);
                if (CLIP_FILE.test(c.file) && existsSync(join(dir, "audio", c.file))) clips.push(c);
            } catch { /* partial write */ }
        }
        return clips;
    }

    /** One clip's bytes. */
    readClip(id, file) {
        if (!CLIP_FILE.test(String(file))) throw new Error("Bad clip");
        return readFileSync(join(this.dirFor(id), "audio", file));
    }

    /** How much recorded audio a session holds, in bytes. */
    audioBytes(id) {
        const dir = join(this.dirFor(id), "audio");
        let total = 0;
        try { for (const f of readdirSync(dir)) total += statSync(join(dir, f)).size; } catch { /* none */ }
        return total;
    }

    /** Deletes a session's recorded audio (its captions stay). */
    deleteAudio(id) {
        const dir = this.dirFor(id);
        rmSync(join(dir, "audio"), { recursive: true, force: true });
        rmSync(join(dir, "clips.jsonl"), { force: true });
        const meta = this.cache?.get(id);
        if (meta) delete meta.audio;
        try {
            const saved = JSON.parse(readFileSync(join(dir, "session.json"), "utf8"));
            if (saved.audio) { delete saved.audio; writeJsonAtomic(join(dir, "session.json"), saved); }
        } catch { /* no meta */ }
        return true;
    }

    /**
     * Keeps recorded audio within limits: deletes it from calls older than keepDays, then
     * from the oldest calls until the rest fit in maxBytes. The call in progress (keep) is
     * left alone. Returns how many calls' audio was deleted.
     */
    pruneAudio({ keepDays, maxBytes, keep = null, now = Date.now() }) {
        const withAudio = this.list({ refresh: true })
            .filter(m => m.id !== keep && existsSync(join(this.dirFor(m.id), "audio")))
            .sort((a, b) => a.start - b.start);
        let removed = 0;
        let total = withAudio.reduce((n, m) => n + (m.bytes = this.audioBytes(m.id)), keep ? this.audioBytes(keep) : 0);
        for (const m of withAudio) {
            const old = keepDays > 0 && now - (m.end ?? m.start) > keepDays * 86_400_000;
            if (!old && !(maxBytes > 0 && total > maxBytes)) continue;
            this.deleteAudio(m.id);
            total -= m.bytes;
            removed++;
        }
        return removed;
    }

    /**
     * A call's saved recap (recap.json, written by the plugin's Recap), or null. Its points
     * name lines by their position in the transcript, which only grows.
     */
    readRecap(id) {
        try { return JSON.parse(readFileSync(join(this.dirFor(id), "recap.json"), "utf8")); } catch { return null; }
    }

    /** Saves a call's recap, checked and trimmed, with a readable recap.txt beside it. */
    saveRecap(id, recap) {
        const dir = this.dirFor(id);
        if (!existsSync(join(dir, "session.json"))) throw new Error("That session isn't there any more.");
        const str = (v, max) => String(v ?? "").slice(0, max);
        const time = t => Number.isFinite(t) ? t : null;
        const parts = (Array.isArray(recap?.parts) ? recap.parts : []).slice(0, 50).map(p => ({
            from: time(p?.from),
            to: time(p?.to),
            bullets: (Array.isArray(p?.bullets) ? p.bullets : []).slice(0, 20).map(b => ({
                text: str(b?.text, 600),
                keys: (Array.isArray(b?.keys) ? b.keys : []).filter(k => Number.isInteger(k) && k >= 0).slice(0, 20),
            })).filter(b => b.text.trim()),
        }));
        if (!parts.length) throw new Error("There's no recap to save.");
        const clean = {
            style: recap?.style === "detailed" ? "detailed" : "brief",
            title: str(recap?.title, 100),
            covered: Number.isInteger(recap?.covered) ? recap.covered : 0,
            total: Number.isInteger(recap?.total) ? recap.total : 0,
            saved: Date.now(),
            parts,
        };
        writeJsonAtomic(join(dir, "recap.json"), clean);
        const hm = t => t ? new Date(t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }) : "?";
        writeFileAtomic(join(dir, "recap.txt"), `Recap\n\n${parts.map(p => (parts.length > 1 ? `${hm(p.from)} - ${hm(p.to)}\n` : "") + p.bullets.map(b => `- ${b.text}`).join("\n")).join("\n\n")}\n`
            + (clean.covered < clean.total ? `\n(Covers the first ${clean.covered} of ${clean.total} lines.)\n` : ""));
        return clean;
    }

    /** Deletes a call's saved recap. */
    deleteRecap(id) {
        const dir = this.dirFor(id);
        for (const f of ["recap.json", "recap.txt"]) rmSync(join(dir, f), { force: true });
        return true;
    }

    /** Caption lines of a session. Skips a damaged last line instead of failing. */
    read(id) {
        const file = join(this.dirFor(id), "transcript.jsonl");
        if (!existsSync(file)) return [];
        const lines = [];
        for (const raw of readFileSync(file, "utf8").split("\n")) {
            if (!raw.trim()) continue;
            try { lines.push(JSON.parse(raw)); } catch { /* partial write */ }
        }
        return lines;
    }

    /**
     * Text search across every session, in a worker thread. A new search stops the
     * one still running. Resolves to hits, newest session first.
     */
    search(query, { limit = 300 } = {}) {
        const q = String(query ?? "").trim();
        if (!q) return Promise.resolve([]);
        this.searchWorker?.terminate();
        const sessions = this.list().map(m => ({ id: m.id, title: m.title, start: m.start }));
        const worker = new Worker(new URL("./search-worker.mjs", import.meta.url), { workerData: { root: this.root, sessions, query: q, limit } });
        this.searchWorker = worker;
        return new Promise((resolve, reject) => {
            worker.once("message", hits => resolve(hits));
            worker.once("error", reject);
            worker.once("exit", () => {
                if (this.searchWorker === worker) this.searchWorker = null;
                resolve(null); // stopped by a newer search
            });
        });
    }

    /** Closes sessions a crash left open, using their last line as the end time. */
    recover() {
        let fixed = 0;
        for (const meta of this.list()) {
            if (meta.end) continue;
            const dir = this.dirFor(meta.id);
            const all = this.read(meta.id);
            const lines = all.filter(l => !l.event);
            meta.lines = lines.length;
            for (const l of lines) meta.participants[l.userId] = l.name;
            meta.end = all.at(-1)?.t ?? meta.start;
            meta.recovered = true;
            writeJsonAtomic(join(dir, "session.json"), meta);
            this.cache.set(meta.id, meta);
            fixed++;
        }
        return fixed;
    }
}
