/*
 * VoiceCaptions: runs in Discord's main (Node) process.
 * Forwards audio to the VoiceCaptions app over TCP, which avoids the page's CSP.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { spawn } from "child_process";
import type { IpcMainInvokeEvent } from "electron";
import { existsSync } from "fs";
import { createConnection, Socket } from "net";
import { join } from "path";

const FRAME_AUDIO = 1;
const FRAME_JSON = 2;
const MAX_INBOX = 500;

let socket: Socket | null = null;
let connected = false;
let lastError = "";
let inbox: unknown[] = [];
let pending = "";

function frame(type: number, payload: Buffer) {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(payload.length + 1, 0);
    header.writeUInt8(type, 4);
    return Buffer.concat([header, payload]);
}

export function connect(_: IpcMainInvokeEvent, port: number) {
    if (socket) return connected;
    const s = createConnection({ host: "127.0.0.1", port });
    socket = s;
    s.setNoDelay(true);
    s.on("connect", () => {
        connected = true;
        lastError = "";
    });
    s.on("data", data => {
        pending += data.toString("utf8");
        let nl: number;
        while ((nl = pending.indexOf("\n")) !== -1) {
            const line = pending.slice(0, nl).trim();
            pending = pending.slice(nl + 1);
            if (!line) continue;
            try {
                inbox.push(JSON.parse(line));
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
        }
    });
    return false;
}

export function sendAudio(_: IpcMainInvokeEvent, userId: string, pcm: Uint8Array) {
    if (!socket || !connected) return false;
    const id = Buffer.alloc(8);
    id.writeBigUInt64BE(BigInt(userId));
    socket.write(frame(FRAME_AUDIO, Buffer.concat([id, Buffer.from(pcm)])));
    return true;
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

export function disconnect(_: IpcMainInvokeEvent) {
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
export function launchApp(_: IpcMainInvokeEvent, customPath: string) {
    const launcher = launcherCandidates(customPath).find(p => existsSync(p));
    if (!launcher) return "VoiceCaptions isn't installed. Install it, or set its path in the plugin settings.";
    try {
        // The launcher's console opens minimized and closes once the app is up.
        // /s keeps cmd's quote handling predictable for paths with spaces.
        const child = spawn("cmd.exe", ["/d", "/s", "/c", `"start "" /min "${launcher}" --no-open"`], {
            detached: true,
            stdio: "ignore",
            windowsHide: true,
            windowsVerbatimArguments: true,
        });
        child.on("error", () => { });
        child.unref();
        return "";
    } catch (e) {
        return `Couldn't start VoiceCaptions: ${e instanceof Error ? e.message : e}`;
    }
}
