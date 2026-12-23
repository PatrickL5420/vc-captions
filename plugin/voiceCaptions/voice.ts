/*
 * VoiceCaptions: recorded voice (opt-in). Each person's utterances, the same audio the app
 * captions (16 kHz, with the short lead-in before speech), are compressed to Opus with
 * Chromium's own encoder (WebCodecs) and sent to the app, which saves them with the call as
 * .ogg files. Caption lines are matched to clips by person and time, and played back here.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

import { useEffect, useState } from "@webpack/common";

import { ask } from "./appstate";

const RATE = 16000;
const BITRATE = 24000;
/** A long monologue is cut into clips of at most this long. */
const MAX_CLIP_MS = 110_000;

/** Where a clip is: its call (session id) and file, and whose and when it is. */
export interface Clip {
    session: string;
    file: string;
    userId: string;
    start: number;
    end: number;
}

export const canRecord = () => typeof AudioEncoder !== "undefined" && typeof AudioData !== "undefined";

/** One utterance being recorded. */
class Take {
    private encoder: AudioEncoder;
    private packets: Uint8Array[] = [];
    private durations: number[] = [];
    private time = 0; // µs of audio fed so far
    readonly start: number;

    constructor(readonly userId: string, leadInMs: number) {
        this.start = Date.now() - leadInMs;
        this.encoder = new AudioEncoder({
            output: chunk => {
                const buf = new Uint8Array(chunk.byteLength);
                chunk.copyTo(buf);
                this.packets.push(buf);
                this.durations.push(chunk.duration ?? 20000);
            },
            error: () => { /* the clip is just not kept */ },
        });
        this.encoder.configure({ codec: "opus", sampleRate: RATE, numberOfChannels: 1, bitrate: BITRATE });
    }

    get ms() { return this.time / 1000; }

    push(pcm: Int16Array) {
        if (this.encoder.state !== "configured") return;
        this.encoder.encode(new AudioData({ format: "s16", sampleRate: RATE, numberOfChannels: 1, numberOfFrames: pcm.length, timestamp: this.time, data: new Int16Array(pcm) }));
        this.time += pcm.length / RATE * 1e6;
    }

    /** The finished clip's packets, or null if nothing came out. */
    async finish() {
        try {
            if (this.encoder.state === "configured") await this.encoder.flush();
        } catch { /* closed */ }
        try { this.encoder.close(); } catch { /* already */ }
        if (!this.packets.length) return null;
        const total = this.packets.reduce((n, p) => n + p.length, 0);
        const all = new Uint8Array(total);
        let off = 0;
        for (const p of this.packets) { all.set(p, off); off += p.length; }
        return { data: all, sizes: this.packets.map(p => p.length), durations: this.durations };
    }
}

const takes = new Map<string, Take>(); // tap key -> utterance being recorded
// This Discord session's clips, for the Live tab. Replaced (not changed) when one is added,
// so what's worked out from it is only worked out again then.
let clips: Clip[] = [];
const listeners = new Set<() => void>();
let version = 0;
const changed = () => { version++; listeners.forEach(l => l()); };

function base64(bytes: Uint8Array) {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(s);
}

async function send(take: Take) {
    const out = await take.finish();
    if (!out) return;
    try {
        const kept = await ask<Clip | null>("add-clip", {
            userId: take.userId,
            start: take.start,
            end: Date.now(),
            data: base64(out.data),
            sizes: out.sizes,
            durations: out.durations,
        });
        if (kept) { clips = [...clips, kept]; changed(); }
    } catch { /* the app is gone, or recording is off there */ }
}

/** Audio from a tap (100 ms of 16 kHz speech). leadInMs: how much came from before speech. */
export function recordAudio(key: string, userId: string, pcm: Int16Array) {
    let take = takes.get(key);
    if (!take) {
        take = new Take(userId, 300);
        takes.set(key, take);
    }
    take.push(pcm);
    if (take.ms >= MAX_CLIP_MS) endUtterance(key);
}

/** The person stopped talking (or the tap closed): the clip is finished and sent. */
export function endUtterance(key: string) {
    const take = takes.get(key);
    if (!take) return;
    takes.delete(key);
    void send(take);
}

export function stopRecording() {
    for (const key of [...takes.keys()]) endUtterance(key);
}

/** Recording right now (someone's utterance is being kept). */
export const recordingNow = () => takes.size > 0;

/** The Live tab's clips; re-renders when one is added. */
export function useLiveClips() {
    const [, set] = useState(version);
    useEffect(() => {
        const l = () => set(version);
        listeners.add(l);
        return () => void listeners.delete(l);
    }, []);
    return clips;
}

/** Clips by person, each list by start time: built once per set of clips, for clipIn. */
export type ClipIndex = Map<string, Clip[]>;
export function indexClips(list: Clip[]): ClipIndex {
    const index: ClipIndex = new Map();
    for (const c of list) {
        let mine = index.get(c.userId);
        if (!mine) index.set(c.userId, mine = []);
        mine.push(c);
    }
    for (const mine of index.values()) mine.sort((a, b) => a.start - b.start);
    return index;
}

/**
 * The clip a caption line came from: the same person's latest clip starting before the line,
 * if it ended not long before it (a caption is finished a moment after the person stops).
 * A binary search, so long calls with thousands of clips stay quick.
 */
export function clipIn(index: ClipIndex, userId: string, t: number) {
    const mine = index.get(userId);
    if (!mine?.length) return null;
    let lo = 0, hi = mine.length - 1, found = -1;
    while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (mine[mid].start <= t) { found = mid; lo = mid + 1; } else hi = mid - 1;
    }
    const c = found >= 0 ? mine[found] : null;
    return c && t <= c.end + 15_000 ? c : null;
}

/** The same, from a plain list (builds the index each time: for one-off lookups). */
export const clipFor = (list: Clip[], userId: string, t: number) => clipIn(indexClips(list), userId, t);

/* Playback: one clip, or several in turn ("play from here"). Decoded in memory, so Discord's
   rules on where media can load from don't apply. */

let ctx: AudioContext | null = null;
let playing: { source: AudioBufferSourceNode; clip: Clip; } | null = null;
let queue: Clip[] = [];
let playId = 0;

/** The clip playing now, or null. */
export const nowPlaying = () => playing?.clip ?? null;

export function stopPlayback() {
    playId++;
    queue = [];
    try { playing?.source.stop(); } catch { /* ended */ }
    playing = null;
    changed();
}

/** Plays clips one after another. Rejects with a message if a clip can't be played. */
export async function play(list: Clip[]) {
    stopPlayback();
    const id = playId;
    queue = [...list];
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") await ctx.resume();
    while (queue.length && id === playId) {
        const clip = queue.shift()!;
        const { data } = await ask<{ data: string; }>("read-clip", { id: clip.session, file: clip.file });
        if (id !== playId) return;
        const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
        const buffer = await ctx.decodeAudioData(bytes.buffer);
        if (id !== playId) return;
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(ctx.destination);
        playing = { source, clip };
        changed();
        await new Promise<void>(done => { source.onended = () => done(); source.start(); });
    }
    if (id === playId) { playing = null; changed(); }
}

/** Re-renders when playback starts or stops. */
export function usePlayback() {
    useLiveClips();
    return nowPlaying();
}
