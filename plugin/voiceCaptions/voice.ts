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
/** A clip starts with this much from before the person spoke, and ends with this much quiet
 * (the speech gate's lead-in and hangover). */
const LEAD_IN_MS = 300;
const TAIL_MS = 800;
/** A line is played with this much either side, so its first and last words aren't clipped. */
const PAD_S = 0.2;

/** Where a clip is: its call (session id) and file, and whose and when it is. */
export interface Clip {
    session: string;
    file: string;
    userId: string;
    start: number;
    end: number;
    /** Where the clip is in the person's audio, in samples (as caption lines' from/to); and
     * how long it is. Missing on clips recorded before 2.15. */
    fromSample?: number;
    samples?: number;
}

export const canRecord = () => typeof AudioEncoder !== "undefined" && typeof AudioData !== "undefined";

/** One utterance being recorded. */
class Take {
    private encoder: AudioEncoder;
    private packets: Uint8Array[] = [];
    private durations: number[] = [];
    private time = 0; // µs of audio fed so far
    samples = 0;
    readonly start: number;

    /** fromSample: where its first audio is in the person's audio (from the app connection). */
    constructor(readonly userId: string, leadInMs: number, readonly fromSample: Promise<number | null>) {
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
        this.samples += pcm.length;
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
    const fromSample = await take.fromSample.catch(() => null);
    try {
        const kept = await ask<Clip | null>("add-clip", {
            userId: take.userId,
            start: take.start,
            end: Date.now(),
            data: base64(out.data),
            sizes: out.sizes,
            durations: out.durations,
            ...(fromSample != null ? { fromSample, samples: take.samples } : {}),
        });
        if (kept) { clips = [...clips, kept]; changed(); }
    } catch { /* the app is gone, or recording is off there */ }
}

/** Audio from a tap (100 ms of 16 kHz speech). leadInMs: how much came from before speech. */
export function recordAudio(key: string, userId: string, pcm: Int16Array, at: Promise<number | null>) {
    let take = takes.get(key);
    if (!take) {
        take = new Take(userId, LEAD_IN_MS, at);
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

/* Which part of a clip is a caption line. Exact where both have positions (lines and clips
   from 2.15: the speech engine says where in the person's audio each line is). For older
   recordings, a clip is shared between its lines by how many words each has: people speak at a
   fairly steady pace, so it lands close. */

/** Seconds into the clip (b may be Infinity: to the end). Shares are fractions of the speech
 * (the clip without its lead-in and quiet tail), worked out once the clip's length is known. */
export interface Part { kind: "exact" | "share"; a: number; b: number; }
export interface PartLine { key: string | number; text: string; from?: number; to?: number; }

const words = (text: string) => Math.max(1, text.trim().split(/\s+/).length);

/** Each of a clip's lines (in order) and its part of the clip. */
export function partsFor(clip: Clip, lines: PartLine[]): Map<PartLine["key"], Part> {
    const out = new Map<PartLine["key"], Part>();
    const base = clip.fromSample, len = clip.samples;
    const exact = base != null && len != null && lines.every(l => l.from != null && l.to != null && l.to > base && l.from < base + len);
    if (exact) {
        for (const l of lines) out.set(l.key, { kind: "exact", a: Math.max(0, (l.from! - base!) / RATE - PAD_S), b: Math.min(len! / RATE, (l.to! - base!) / RATE + PAD_S) });
        return out;
    }
    const total = lines.reduce((n, l) => n + words(l.text), 0);
    let done = 0;
    for (const l of lines) {
        const w = words(l.text);
        out.set(l.key, { kind: "share", a: done / total, b: (done + w) / total });
        done += w;
    }
    return out;
}

/** A part in seconds, for a clip `duration` s long. */
export function resolvePart(p: Part, duration: number): [number, number] {
    if (p.kind === "exact") return [Math.min(p.a, duration), Math.min(p.b, duration)];
    let s = LEAD_IN_MS / 1000, e = duration - TAIL_MS / 1000;
    if (e - s < 0.5) { s = 0; e = duration; }
    const span = e - s;
    const a = p.a <= 0 ? 0 : Math.max(0, s + p.a * span - PAD_S);
    const b = !Number.isFinite(p.b) || p.b >= 1 ? duration : Math.min(duration, s + p.b * span + PAD_S);
    return [a, b];
}

/* Playback: a line, or on from a line ("play from here"). Decoded in memory, so Discord's
   rules on where media can load from don't apply. */

/** Something to play: a clip, or part of one; marks say which line is where, so the line being
 * heard is the one highlighted. */
export interface PlayItem { clip: Clip; part?: Part; marks?: { key: PartLine["key"]; part: Part; }[]; }
export interface Playing { clip: Clip; key: PartLine["key"] | null; }

let ctx: AudioContext | null = null;
let playing: (Playing & { source: AudioBufferSourceNode; }) | null = null;
let playId = 0;
let ticker: ReturnType<typeof setInterval> | null = null;
const decoded = new Map<string, AudioBuffer>(); // the last few clips played, by file

/** What's playing now, or null. */
export const nowPlaying = (): Playing | null => playing && { clip: playing.clip, key: playing.key };

export function stopPlayback() {
    playId++;
    if (ticker) { clearInterval(ticker); ticker = null; }
    try { playing?.source.stop(); } catch { /* ended */ }
    playing = null;
    changed();
}

async function decode(clip: Clip) {
    const key = `${clip.session}/${clip.file}`;
    const had = decoded.get(key);
    if (had) return had;
    const { data } = await ask<{ data: string; }>("read-clip", { id: clip.session, file: clip.file });
    const bytes = Uint8Array.from(atob(data), ch => ch.charCodeAt(0));
    const buffer = await ctx!.decodeAudioData(bytes.buffer);
    decoded.set(key, buffer);
    if (decoded.size > 6) decoded.delete(decoded.keys().next().value!);
    return buffer;
}

/** Plays items one after another. Rejects with a message if a clip can't be played. */
export async function play(items: PlayItem[]) {
    stopPlayback();
    const id = playId;
    ctx ??= new AudioContext();
    if (ctx.state === "suspended") await ctx.resume();
    for (const item of items) {
        if (id !== playId) return;
        const buffer = await decode(item.clip);
        if (id !== playId) return;
        const [a, b] = item.part ? resolvePart(item.part, buffer.duration) : [0, buffer.duration];
        if (b - a < 0.05) continue;
        const marks = (item.marks ?? []).map(m => ({ key: m.key, at: resolvePart(m.part, buffer.duration)[0] }));
        const source = ctx.createBufferSource();
        source.buffer = buffer;
        source.connect(ctx.destination);
        const keyAt = (t: number) => {
            let k: PartLine["key"] | null = marks[0]?.key ?? null;
            for (const m of marks) if (m.at <= t + 0.05) k = m.key;
            return k;
        };
        playing = { source, clip: item.clip, key: keyAt(a) };
        changed();
        const t0 = ctx.currentTime - a;
        if (marks.length > 1) {
            ticker = setInterval(() => {
                if (!playing || playing.source !== source) return;
                const k = keyAt(ctx!.currentTime - t0);
                if (k !== playing.key) { playing.key = k; changed(); }
            }, 100);
        }
        await new Promise<void>(done => { source.onended = () => done(); source.start(0, a, b - a); });
        if (ticker) { clearInterval(ticker); ticker = null; }
    }
    if (id === playId) { playing = null; changed(); }
}

/** Re-renders when playback starts, stops or moves on to the next line. */
export function usePlayback() {
    useLiveClips();
    return nowPlaying();
}
