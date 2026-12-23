/*
 * VoiceCaptions: runs in Discord's main (Node) process.
 * Forwards audio to the VoiceCaptions app over TCP, which avoids the page's CSP.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { spawn } from "child_process";
import type { IpcMainInvokeEvent } from "electron";
import { existsSync, readFileSync, statSync } from "fs";
import { createConnection, Socket } from "net";
import { homedir } from "os";
import { dirname, join } from "path";

const FRAME_AUDIO = 1;
const FRAME_JSON = 2;
const MAX_INBOX = 500;

let socket: Socket | null = null;
let connected = false;
let lastError = "";
let inbox: unknown[] = [];
let pending = "";

// Requests (plugin 0.6+): answered by id, so they don't go through the inbox.
interface Answer { ok: boolean; result?: unknown; error?: string; }
const waiting = new Map<number, { resolve(a: Answer): void; timer: ReturnType<typeof setTimeout>; }>();
let nextRequest = 1;
const REQUEST_TIMEOUT = 20_000;

function failWaiting(error: string) {
    for (const [id, w] of waiting) {
        clearTimeout(w.timer);
        w.resolve({ ok: false, error });
        waiting.delete(id);
    }
}

/** The app's token (written by the app in its data folder), which unlocks settings and history. */
function readToken() {
    const dirs = [
        process.env.APPDATA && join(process.env.APPDATA, "VoiceCaptions"),
        join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "VoiceCaptions"),
    ].filter((d): d is string => !!d);
    for (const dir of dirs) {
        try {
            const t = readFileSync(join(dir, "plugin-token"), "utf8").trim();
            if (/^[0-9a-f]{64}$/.test(t)) return t;
        } catch { /* try the next */ }
    }
    return null;
}

function frame(type: number, payload: Buffer) {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(payload.length + 1, 0);
    header.writeUInt8(type, 4);
    return Buffer.concat([header, payload]);
}

export function connect(_: IpcMainInvokeEvent, port: number, pluginVersion = "") {
    if (socket) return connected;
    const s = createConnection({ host: "127.0.0.1", port });
    socket = s;
    s.setNoDelay(true);
    s.on("connect", () => {
        connected = true;
        sentSamples.clear();
        lastError = "";
        // Say who we are; with the token, the app also answers requests.
        s.write(frame(FRAME_JSON, Buffer.from(JSON.stringify({ type: "hello", plugin: pluginVersion, token: readToken() }), "utf8")));
    });
    s.on("data", data => {
        pending += data.toString("utf8");
        let nl: number;
        while ((nl = pending.indexOf("\n")) !== -1) {
            const line = pending.slice(0, nl).trim();
            pending = pending.slice(nl + 1);
            if (!line) continue;
            try {
                const msg = JSON.parse(line);
                if (msg?.type === "response" && waiting.has(msg.id)) {
                    const w = waiting.get(msg.id)!;
                    waiting.delete(msg.id);
                    clearTimeout(w.timer);
                    w.resolve({ ok: !!msg.ok, result: msg.result, error: msg.error });
                    continue;
                }
                inbox.push(msg);
                if (inbox.length > MAX_INBOX) inbox.splice(0, inbox.length - MAX_INBOX);
            } catch { /* ignore malformed line */ }
        }
    });
    s.on("error", err => { lastError = err.message; });
    s.on("close", () => {
        if (socket === s) {
            socket = null;
            connected = false;
            pending = "";
            failWaiting("The VoiceCaptions app closed the connection.");
        }
    });
    return false;
}

/** Each person's audio sent on this connection, in samples (the app counts the same way). */
const sentSamples = new Map<string, number>();

/** Sends a person's audio. Returns where it starts in their audio on this connection (in
 * samples), or null if it wasn't sent. */
export function sendAudio(_: IpcMainInvokeEvent, userId: string, pcm: Uint8Array) {
    if (!socket || !connected) return null;
    const id = Buffer.alloc(8);
    id.writeBigUInt64BE(BigInt(userId));
    socket.write(frame(FRAME_AUDIO, Buffer.concat([id, Buffer.from(pcm)])));
    const at = sentSamples.get(userId) ?? 0;
    sentSamples.set(userId, at + (pcm.byteLength >> 1));
    return at;
}

export function sendControl(_: IpcMainInvokeEvent, message: Record<string, unknown>) {
    if (!socket || !connected) return false;
    socket.write(frame(FRAME_JSON, Buffer.from(JSON.stringify(message), "utf8")));
    return true;
}

/** Returns app messages received since the last call. */
export function drain(_: IpcMainInvokeEvent) {
    const messages = inbox;
    inbox = [];
    return { connected, lastError, messages };
}

/** Asks the app something (plugin 0.6+, needs the token). Never throws. */
export function request(_: IpcMainInvokeEvent, cmd: string, args: Record<string, unknown> = {}): Promise<Answer> {
    if (!socket || !connected) return Promise.resolve({ ok: false, error: "The VoiceCaptions app isn't running." });
    const id = nextRequest++;
    return new Promise(resolve => {
        const timer = setTimeout(() => {
            waiting.delete(id);
            resolve({ ok: false, error: "The VoiceCaptions app didn't answer." });
        }, REQUEST_TIMEOUT);
        waiting.set(id, { resolve, timer });
        socket!.write(frame(FRAME_JSON, Buffer.from(JSON.stringify({ type: "request", id, cmd, args }), "utf8")));
    });
}

/** The newest release on GitHub (app and plugin are released together), for the "plugin update available" notice. */
export async function latestPluginRelease(_: IpcMainInvokeEvent) {
    try {
        const res = await fetch("https://api.github.com/repos/PatrickL5420/vc-captions/releases?per_page=30", {
            headers: { Accept: "application/vnd.github+json", "User-Agent": "VoiceCaptions-plugin" },
        });
        if (!res.ok) return null;
        let best: { version: string; url: string; } | null = null;
        const newer = (a: string, b: string) => {
            const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
            for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] > pb[i];
            return false;
        };
        for (const r of await res.json() as { tag_name?: string; html_url?: string; draft?: boolean; prerelease?: boolean; }[]) {
            const m = /^app-v(\d+\.\d+\.\d+)$/.exec(r.tag_name ?? "");
            if (!m || r.draft || r.prerelease) continue;
            if (!best || newer(m[1], best.version)) best = { version: m[1], url: r.html_url ?? "" };
        }
        return best;
    } catch {
        return null;
    }
}

export function disconnect(_: IpcMainInvokeEvent) {
    failWaiting("Disconnected.");
    socket?.destroy();
    socket = null;
    connected = false;
    inbox = [];
    pending = "";
}

/** Where the installer puts the app, plus a path set in the plugin's settings. */
function launcherCandidates(customPath: string) {
    const list = [customPath?.trim()];
    if (process.env.LOCALAPPDATA) list.push(join(process.env.LOCALAPPDATA, "Programs", "VoiceCaptions", "VoiceCaptions.cmd"));
    return list.filter((p): p is string => !!p);
}

/**
 * Starts the VoiceCaptions app in the background (it shows a tray icon, not a window or
 * a browser tab). Returns an error message, or "" on success.
 */
/**
 * Opens a folder in Explorer from Vesktop, which is in front, so Windows brings the window
 * forward (one opened by the background app stays behind). Folders only: opening anything
 * else could run it. Returns "" or what went wrong.
 */
export async function openFolder(_: IpcMainInvokeEvent, path: string) {
    try {
        if (typeof path !== "string" || !statSync(path).isDirectory()) return "That isn't a folder.";
        const { shell } = await import("electron");
        return await shell.openPath(path);
    } catch (e) {
        return e instanceof Error ? e.message : String(e);
    }
}

export function launchApp(_: IpcMainInvokeEvent, customPath: string) {
    const launcher = launcherCandidates(customPath).find(p => existsSync(p));
    if (!launcher) return "VoiceCaptions isn't installed. Install it, or set its path in the plugin settings.";
    try {
        // No console window: VoiceCaptions.exe (next to the launcher) starts it hidden; without
        // it (an install from before 2.9.0), a hidden cmd runs the launcher, told there's no
        // window to keep open. /s keeps cmd's quote handling predictable for paths with spaces.
        const exe = join(dirname(launcher), "VoiceCaptions.exe");
        const child = existsSync(exe)
            ? spawn(exe, ["--no-open"], { detached: true, stdio: "ignore", windowsHide: true })
            : spawn("cmd.exe", ["/d", "/s", "/c", `""${launcher}" --no-open"`], {
                detached: true,
                stdio: "ignore",
                windowsHide: true,
                windowsVerbatimArguments: true,
                env: { ...process.env, VC_CAPTIONS_HIDDEN: "1" },
            });
        child.on("error", () => { });
        child.unref();
        return "";
    } catch (e) {
        return `Couldn't start VoiceCaptions: ${e instanceof Error ? e.message : e}`;
    }
}
