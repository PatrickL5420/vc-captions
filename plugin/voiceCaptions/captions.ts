/*
 * VoiceCaptions: what each person is saying right now, and the call's transcript.
 * The caption box, the transcript panel, call tiles and the voice channel list all
 * read from here.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useEffect, useState } from "@webpack/common";

export interface Speaker {
    userId: string;
    name: string;
    /** Role colour in the call's server, if any. */
    color: string | null;
    avatar: string | null;
    /** Recent finished sentences, oldest first. */
    finals: string[];
    /** Words still being recognised. The start that hasn't changed since the last update is "stable". */
    interim: string;
    stableInterim: string;
    /** Last caption, for the linger time. */
    updated: number;
    /** Audio arrived from them until this time (ms). */
    speakingUntil: number;
}

/** A chat message from a watched channel, shown in the transcript as a quoted box. */
export interface ChatMessage {
    id: string;
    channelId: string;
    guildId: string | null;
    /** "#general", or the voice channel's own chat. */
    channelName: string;
    content: string;
    attachments: { name: string; url: string; image: boolean; }[];
}

/** Joins, leaves and voice changes in the call, and how each reads after the name. */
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
} as const;
export type Presence = keyof typeof PRESENCE_TEXT;

/** "turned on their camera", or for you "turned on your camera". */
export const presenceText = (presence: Presence, self = false) =>
    (PRESENCE_TEXT[presence] ?? presence).replace("their", self ? "your" : "their");

export interface TranscriptLine {
    /** Unique within this Discord session. */
    id: number;
    /** Set for a chat message (then text is its content, for search and copy). */
    message?: ChatMessage;
    /** Set for a "captions started/stopped" divider (then there's no speaker). */
    event?: "started" | "stopped";
    /** Set when the person joined, left, muted, started streaming...; self: you did. */
    presence?: Presence;
    self?: boolean;
    t: number;
    userId: string;
    name: string;
    color: string | null;
    avatar: string | null;
    text: string;
    /** A caption's place in the person's audio, in samples: to play just this line. */
    from?: number;
    to?: number;
}

export interface Who {
    name: string;
    color: string | null;
    avatar: string | null;
}

const MAX_FINALS = 6;
const MAX_TRANSCRIPT = 5000;
const SPEAKING_MS = 350;

/** Shared start of two texts, cut back to a whole word. */
function stablePrefix(prev: string, next: string) {
    let i = 0;
    while (i < prev.length && i < next.length && prev[i] === next[i]) i++;
    if (i === next.length) return next;
    const cut = next.lastIndexOf(" ", i);
    return cut > 0 ? next.slice(0, cut) : "";
}

class CaptionStore {
    readonly speakers = new Map<string, Speaker>();
    transcript: TranscriptLine[] = [];
    /** Bumped on every change; cheap for React to compare. */
    version = 0;
    /** Bumped only when the transcript changes (a finished line, message, event...), not for
     * words still being recognised or who's speaking, which change many times a second. */
    transcriptVersion = 0;
    private lineId = 0;
    private listeners = new Set<() => void>();
    private transcriptListeners = new Set<() => void>();
    private pending = false;
    private transcriptPending = false;

    subscribe(fn: () => void) {
        this.listeners.add(fn);
        return () => void this.listeners.delete(fn);
    }

    /** Only transcript changes: what the Live tab's lines and the read state follow. */
    subscribeTranscript(fn: () => void) {
        this.transcriptListeners.add(fn);
        return () => void this.transcriptListeners.delete(fn);
    }

    /** Batches updates into one notification per frame. */
    private changed(transcript = false) {
        this.version++;
        if (transcript) {
            this.transcriptVersion++;
            this.transcriptPending = true;
        }
        if (this.pending) return;
        this.pending = true;
        requestAnimationFrame(() => {
            this.pending = false;
            const t = this.transcriptPending;
            this.transcriptPending = false;
            this.listeners.forEach(l => l());
            if (t) this.transcriptListeners.forEach(l => l());
        });
    }

    private speaker(userId: string, who: Who) {
        let s = this.speakers.get(userId);
        if (!s) {
            s = { userId, ...who, finals: [], interim: "", stableInterim: "", updated: Date.now(), speakingUntil: 0 };
            this.speakers.set(userId, s);
        } else {
            Object.assign(s, who);
        }
        return s;
    }

    caption(userId: string, who: Who, text: string, final: boolean, where?: { from: number; to: number; }) {
        const s = this.speaker(userId, who);
        s.updated = Date.now();
        if (final) {
            s.finals.push(text);
            if (s.finals.length > MAX_FINALS) s.finals.shift();
            s.interim = "";
            s.stableInterim = "";
            this.transcript.push({ id: ++this.lineId, t: s.updated, userId, ...who, text, ...where });
            if (this.transcript.length > MAX_TRANSCRIPT) this.transcript.splice(0, this.transcript.length - MAX_TRANSCRIPT);
        } else {
            s.stableInterim = stablePrefix(s.interim, text);
            s.interim = text;
        }
        this.changed(final);
    }

    /** A message sent in a watched channel: goes in the transcript, not the caption box. */
    chatMessage(userId: string, who: Who, message: ChatMessage, at = Date.now()) {
        if (this.transcript.some(l => l.message?.id === message.id)) return;
        this.transcript.push({ id: ++this.lineId, t: at, userId, ...who, text: message.content, message });
        if (this.transcript.length > MAX_TRANSCRIPT) this.transcript.splice(0, this.transcript.length - MAX_TRANSCRIPT);
        this.changed(true);
    }

    /** Someone joined, left, muted, started streaming... (self: you did). */
    presence(userId: string, who: Who, presence: Presence, self: boolean, at = Date.now()) {
        this.transcript.push({ id: ++this.lineId, t: at, userId, ...who, text: presenceText(presence, self), presence, self });
        if (this.transcript.length > MAX_TRANSCRIPT) this.transcript.splice(0, this.transcript.length - MAX_TRANSCRIPT);
        this.changed(true);
    }

    /** Captions turned on or off (or you joined or left the call with them on). */
    event(event: "started" | "stopped", at = Date.now()) {
        const last = this.transcript.at(-1);
        if (!last && event === "stopped") return;
        if (last?.event === event) return;
        this.transcript.push({ id: ++this.lineId, t: at, userId: "", name: "", color: null, avatar: null, text: "", event });
        this.changed(true);
    }

    /** Called for each chunk of audio we hear from someone. */
    speaking(userId: string, who: Who) {
        const s = this.speaker(userId, who);
        const wasSpeaking = s.speakingUntil > Date.now();
        s.speakingUntil = Date.now() + SPEAKING_MS;
        if (!wasSpeaking) this.changed();
        // One check per person, when the ring should go off unless more audio came.
        if (!this.offTimers.has(userId)) this.scheduleOff(userId);
    }

    private offTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private scheduleOff(userId: string) {
        const s = this.speakers.get(userId);
        if (!s) return;
        this.offTimers.set(userId, setTimeout(() => {
            this.offTimers.delete(userId);
            const now = this.speakers.get(userId);
            if (!now) return;
            if (now.speakingUntil > Date.now()) this.scheduleOff(userId);
            else this.changed();
        }, Math.max(20, s.speakingUntil - Date.now() + 5)));
    }

    isSpeaking(userId: string) {
        return (this.speakers.get(userId)?.speakingUntil ?? 0) > Date.now();
    }

    remove(userId: string) {
        if (this.speakers.delete(userId)) this.changed();
    }

    /** Clears what's on screen; the transcript stays until the next call. */
    clearLive() {
        if (!this.speakers.size) return;
        this.speakers.clear();
        this.changed();
    }

    clearTranscript() {
        this.transcript = [];
        this.changed(true);
    }
}

export const captions = new CaptionStore();

/** Re-renders the component when captions change (at most once a frame). */
export function useCaptions() {
    const [, setVersion] = useState(captions.version);
    useEffect(() => captions.subscribe(() => setVersion(captions.version)), []);
    return captions;
}

/** Re-renders only when the transcript changes (not for words being recognised). */
export function useTranscript() {
    const [, setVersion] = useState(captions.transcriptVersion);
    useEffect(() => captions.subscribeTranscript(() => setVersion(captions.transcriptVersion)), []);
    return captions;
}

/** Re-renders only when one person's caption or speaking state changes. */
export function useSpeaker(userId: string | undefined) {
    const read = () => {
        const s = userId ? captions.speakers.get(userId) : undefined;
        return s ? `${s.updated}|${s.interim}|${s.finals.length}|${captions.isSpeaking(s.userId)}` : "";
    };
    const [, setKey] = useState(read);
    useEffect(() => captions.subscribe(() => setKey(read())), [userId]);
    return userId ? captions.speakers.get(userId) : undefined;
}
