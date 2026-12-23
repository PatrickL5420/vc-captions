/*
 * VoiceCaptions: what the VoiceCaptions app reports (settings, models, updates, sessions),
 * kept up to date for the plugin's screens. Needs app 0.6+ and its token; with an older
 * app, `authed` stays false and the screens say so.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useEffect, useState } from "@webpack/common";

export interface AppSettings {
    engine: "local" | "deepgram";
    model: string;
    language?: string;
    punctuation: boolean;
    accurateFinals: boolean;
    saveSessions: boolean;
    autoStart: boolean;
    checkUpdates: boolean;
    port: number;
    hasKey: boolean;
    keyHint: string;
    /** Recap's service, and for each service the last four characters of its key ("" for none).
     * The keys themselves never come here. */
    recapProvider?: "groq" | "gemini";
    recapKeys?: Record<string, string>;
    hasRecapKey?: boolean;
    recapKeyHint?: string;
    /** Recording voice: a clip per utterance saved with the call, and its limits. */
    recordAudio?: boolean;
    audioKeepDays?: number;
    audioMaxMB?: number;
}

export interface Download {
    received: number;
    total: number;
    unpacking: boolean;
    error: string;
}

export interface AppModel {
    id: string;
    kind: "speech" | "punctuation" | "refine";
    name: string;
    description: string;
    downloadMB: number;
    installed: boolean;
    download: Download | null;
}

export interface UpdateState {
    checking: boolean;
    info: { current: string; latest: string; available: boolean; failed?: boolean; asset: unknown; page: string; requiresPlugin?: string | null; } | null;
    error: string;
    installing: { received: number; total: number; } | null;
    ready: boolean;
    canSelfUpdate: boolean;
    page: string;
    needsPlugin: string | null;
}

export interface SessionMeta {
    /** The call: its channel and server (guildId null for a DM or group call); null if unknown. */
    channel?: { id?: string; name?: string; guildId?: string | null; guildName?: string | null; } | null;
    id: string;
    title: string;
    start: number;
    end: number | null;
    lines: number;
    engine?: string | null;
    participants?: Record<string, string>;
    avatars?: Record<string, string>;
    /** On the open session: whether captions are being saved to it right now. */
    recording?: boolean;
}

export interface SessionLine {
    t: number;
    userId?: string;
    name?: string;
    text?: string;
    /** A chat message saved with the session. */
    message?: { id: string; channelId: string; guildId: string | null; channelName: string; attachments: { name: string; url: string; image: boolean; }[]; };
    /** A "captions started/stopped" marker. */
    event?: "started" | "stopped";
    /** Someone joined, left, muted, started streaming...; self: you did. */
    presence?: import("./captions").Presence;
    self?: boolean;
    /** A caption's place in the person's audio, in samples (2.15+). */
    from?: number;
    to?: number;
}
export interface SearchHit extends SessionLine { session: string; title: string; start: number; }

export interface EngineState { state: "stopped" | "starting" | "running" | "error"; error: string; engine: string | null; }

export interface AppState {
    connected: boolean;
    /** The app accepted our token, so the requests below work. */
    authed: boolean;
    /** Connected to an app too old to answer requests (before 0.6). */
    oldApp: boolean;
    version: string;
    settings: AppSettings | null;
    models: AppModel[];
    update: UpdateState | null;
    state: EngineState | null;
    session: SessionMeta | null;
    sessions: SessionMeta[];
    log: string[];
    dataDir: string;
    /** Version of the plugin build the app has put in place for Vesktop (null if none). */
    pluginBuild: string | null;
    /** Vesktop loads Vencord from the app's folder, so plugin updates come with the app's. */
    managed: boolean;
}

const empty = (): AppState => ({
    connected: false, authed: false, oldApp: false, version: "", settings: null, models: [], update: null,
    state: null, session: null, sessions: [], log: [], dataDir: "", pluginBuild: null, managed: false,
});

let app: AppState = empty();
let version = 0;
const listeners = new Set<() => void>();

function changed(next: Partial<AppState>) {
    app = { ...app, ...next };
    version++;
    listeners.forEach(l => l());
}

export const getApp = () => app;

export function useApp() {
    const [, set] = useState(version);
    useEffect(() => {
        const l = () => set(version);
        listeners.add(l);
        return () => void listeners.delete(l);
    }, []);
    return app;
}

type Requester = (cmd: string, args?: Record<string, unknown>) => Promise<{ ok: boolean; result?: any; error?: string; }>;
let requester: Requester = async () => ({ ok: false, error: "Not ready" });
export function setRequester(r: Requester) { requester = r; }

/** Asks the app something. Resolves to the answer, or throws with a message to show. */
export async function ask<T = unknown>(cmd: string, args: Record<string, unknown> = {}): Promise<T> {
    const res = await requester(cmd, args);
    if (!res.ok) throw new Error(res.error || "The VoiceCaptions app didn't answer.");
    return res.result as T;
}

/* Opening folders: the app says where, and Vesktop (in front) opens it, so Explorer comes to
   the front instead of behind Discord. */
let folderOpener: ((path: string) => Promise<string>) | null = null;
export function setFolderOpener(open: typeof folderOpener) { folderOpener = open; }

const OLD_FOLDER_CMD = { session: "open-session", sessions: "open-session", logs: "open-logs", data: "open-data" } as const;

/** Opens a call's folder (with id), or the sessions, logs or data folder. Throws with a message. */
export async function openFolder(which: keyof typeof OLD_FOLDER_CMD, id?: string) {
    let path: string;
    try {
        ({ path } = await ask<{ path: string; }>("folder-path", { which, id }));
    } catch (e) {
        // An app from before 2.12.0 opens it itself.
        if (e instanceof Error && /Unknown request/.test(e.message)) { await ask(OLD_FOLDER_CMD[which], id ? { id } : {}); return; }
        throw e;
    }
    const problem = folderOpener ? await folderOpener(path) : "";
    if (!folderOpener) await ask(OLD_FOLDER_CMD[which], id ? { id } : {});
    if (problem) throw new Error(`Couldn't open the folder: ${problem}`);
}

export async function refresh() {
    try {
        const s = await ask<Omit<AppState, "connected" | "authed" | "oldApp">>("state");
        changed({ ...s, authed: true, oldApp: false });
    } catch { /* the next hello tries again */ }
}

/** Called for each message from the app that isn't a caption. */
export function handleAppMessage(raw: { type: string; app?: string; authed?: boolean; msg?: any; pluginBuild?: string | null; managed?: boolean; }) {
    if (raw.type === "hello") {
        changed({ authed: !!raw.authed, version: raw.app ?? "", pluginBuild: raw.pluginBuild ?? null, managed: !!raw.managed });
        if (raw.authed) void refresh();
        return;
    }
    if (raw.type !== "app" || !raw.msg) return;
    const m = raw.msg;
    switch (m.type) {
        case "settings": changed({ settings: m.settings }); break;
        case "models": changed({ models: m.models }); break;
        case "update": changed({ update: m.update }); break;
        case "state": changed({ state: m.state }); break;
        case "session": changed({ session: m.session, sessions: m.sessions ?? app.sessions }); break;
        case "log": changed({ log: [...app.log.slice(-99), m.line] }); break;
    }
}

let helloTimer: ReturnType<typeof setTimeout> | undefined;
/** Connection state from the drain loop. An app that never says hello is older than 0.6. */
export function setConnected(connected: boolean) {
    if (connected === app.connected) return;
    clearTimeout(helloTimer);
    if (!connected) {
        changed({ ...empty() });
        return;
    }
    changed({ connected: true });
    helloTimer = setTimeout(() => { if (app.connected && !app.version) changed({ oldApp: true }); }, 4000);
}
