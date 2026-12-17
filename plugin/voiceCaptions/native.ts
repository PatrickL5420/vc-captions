/*
 * VoiceCaptions: runs in Discord's main (Node) process.
 * Forwards audio to the local helper over TCP, which avoids the page's CSP.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import type { IpcMainInvokeEvent } from "electron";
import { createConnection, Socket } from "net";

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

/** Returns helper messages received since the last call. */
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
