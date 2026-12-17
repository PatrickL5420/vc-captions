// Recorded voice-call sessions.
//
// Each call is a folder you can browse by hand:
//
//   sessions/
//     2026/
//       2026-12-17/
//         14-32-05 My Server - general/
//           transcript.txt     readable transcript
//           transcript.jsonl   one caption per line (what the app reads)
//           session.json       when, where, who, and how many lines
//
// Lines are appended as they arrive, and session.json is replaced atomically,
// so a crash loses at most the line being written. Sessions left open by a
// crash are closed on the next start.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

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

export function describeChannel(channel) {
    if (!channel) return "Voice call";
    if (channel.guildName && channel.name) return `${channel.guildName} - ${channel.name}`;
    return channel.name || channel.guildName || "Voice call";
}

function writeJsonAtomic(file, data) {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2));
    renameSync(tmp, file);
}

export class SessionStore {
    constructor(root) {
        this.root = root;
        mkdirSync(root, { recursive: true });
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
        return { dir, meta, dirty: false };
    }

    addLine(session, { at, userId, name, text }) {
        const { dir, meta } = session;
        appendFileSync(join(dir, "transcript.jsonl"), JSON.stringify({ t: at, userId, name, text }) + "\n");
        const time = new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
        appendFileSync(join(dir, "transcript.txt"), `[${time}] ${name}: ${text}\n`);
        meta.lines++;
        meta.participants[userId] = name;
        meta.lastLine = at;
        session.dirty = true;
    }

    /** Saves session.json if lines were added since the last save. */
    flush(session) {
        if (!session.dirty) return;
        writeJsonAtomic(join(session.dir, "session.json"), session.meta);
        session.dirty = false;
    }

    end(session, at = Date.now()) {
        session.meta.end = at;
        session.dirty = true;
        this.flush(session);
        appendFileSync(join(session.dir, "transcript.txt"), `\nEnded ${new Date(at).toLocaleString()}\n`);
    }

    /** All sessions, newest first. */
    list() {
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
        return out.sort((a, b) => b.start - a.start);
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

    /** Text search across every session. */
    search(query, { limit = 300 } = {}) {
        const q = String(query ?? "").trim().toLowerCase();
        if (!q) return [];
        const hits = [];
        for (const meta of this.list()) {
            for (const line of this.read(meta.id)) {
                if (line.text.toLowerCase().includes(q) || line.name.toLowerCase().includes(q)) {
                    hits.push({ session: meta.id, title: meta.title, start: meta.start, ...line });
                    if (hits.length >= limit) return hits;
                }
            }
        }
        return hits;
    }

    /** Closes sessions a crash left open, using their last line as the end time. */
    recover() {
        let fixed = 0;
        for (const meta of this.list()) {
            if (meta.end) continue;
            const dir = this.dirFor(meta.id);
            const lines = this.read(meta.id);
            meta.lines = lines.length;
            for (const l of lines) meta.participants[l.userId] = l.name;
            meta.end = lines.at(-1)?.t ?? meta.start;
            meta.recovered = true;
            writeJsonAtomic(join(dir, "session.json"), meta);
            fixed++;
        }
        return fixed;
    }
}
