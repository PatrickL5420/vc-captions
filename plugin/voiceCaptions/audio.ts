/*
 * VoiceCaptions: per-speaker audio capture.
 * SPDX-License-Identifier: GPL-3.0-or-later
 */

export const TARGET_RATE = 16000;
/** 100 ms of 16 kHz audio per chunk. */
export const CHUNK_SAMPLES = 1600;

/**
 * Box-filter downsampler. Kept free of outside references and class fields
 * because its source text is also injected into the AudioWorklet.
 */
export class Downsampler {
    ratio: number;
    acc: number;
    count: number;
    phase: number;
    buf: Float32Array;
    len: number;
    onChunk: (chunk: Float32Array) => void;

    constructor(inRate: number, outRate: number, chunkSamples: number) {
        this.ratio = inRate / outRate;
        this.acc = 0;
        this.count = 0;
        this.phase = 0;
        this.buf = new Float32Array(chunkSamples);
        this.len = 0;
        this.onChunk = () => { };
    }

    push(input: Float32Array) {
        for (let i = 0; i < input.length; i++) {
            this.acc += input[i];
            this.count++;
            this.phase += 1;
            if (this.phase >= this.ratio) {
                this.phase -= this.ratio;
                this.buf[this.len++] = this.acc / this.count;
                this.acc = 0;
                this.count = 0;
                if (this.len === this.buf.length) {
                    const full = this.buf;
                    this.buf = new Float32Array(full.length);
                    this.len = 0;
                    this.onChunk(full);
                }
            }
        }
    }
}

const PROCESSOR_NAME = "vc-captions-tap";

function workletSource() {
    // Wrapped in parentheses so a minified class name doesn't matter.
    return `const DS = (${Downsampler.toString()});
registerProcessor(${JSON.stringify(PROCESSOR_NAME)}, class extends AudioWorkletProcessor {
    constructor() {
        super();
        this.ds = new DS(sampleRate, ${TARGET_RATE}, ${CHUNK_SAMPLES});
        this.ds.onChunk = chunk => this.port.postMessage(chunk, [chunk.buffer]);
    }
    process(inputs) {
        const channel = inputs[0] && inputs[0][0];
        if (channel) this.ds.push(channel);
        return true;
    }
});`;
}

const workletState = new WeakMap<AudioContext, Promise<boolean>>();

/** Loads the worklet once per context. Resolves false if CSP or the browser refuses it. */
function loadWorklet(ctx: AudioContext) {
    let state = workletState.get(ctx);
    if (state) return state;
    state = (async () => {
        const url = URL.createObjectURL(new Blob([workletSource()], { type: "application/javascript" }));
        try {
            await ctx.audioWorklet.addModule(url);
            return true;
        } catch {
            return false;
        } finally {
            URL.revokeObjectURL(url);
        }
    })();
    workletState.set(ctx, state);
    return state;
}

export interface GateOptions {
    /** Speech threshold in dBFS. */
    thresholdDb: number;
    /** Chunks (100 ms each) of silence before an utterance ends. */
    hangoverChunks: number;
    /** Chunks kept from before speech starts so first syllables aren't cut. */
    prerollChunks: number;
}

export interface TapEvents {
    onAudio(pcm: Int16Array): void;
    onUtteranceEnd(): void;
}

/**
 * Simple energy gate: only audio around speech is sent, which saves
 * Deepgram credit and CPU for local models.
 */
class Gate {
    private open = false;
    private silent = 0;
    private preroll: Int16Array[] = [];

    constructor(private opts: () => GateOptions, private events: TapEvents) { }

    feed(chunk: Float32Array) {
        const { thresholdDb, hangoverChunks, prerollChunks } = this.opts();
        let sum = 0;
        for (let i = 0; i < chunk.length; i++) sum += chunk[i] * chunk[i];
        const db = 10 * Math.log10(sum / chunk.length + 1e-12);
        const pcm = toInt16(chunk);

        if (db >= thresholdDb) {
            if (!this.open) {
                this.open = true;
                for (const p of this.preroll) this.events.onAudio(p);
                this.preroll = [];
            }
            this.silent = 0;
            this.events.onAudio(pcm);
            return;
        }

        if (this.open) {
            this.events.onAudio(pcm);
            if (++this.silent >= hangoverChunks) {
                this.open = false;
                this.silent = 0;
                this.events.onUtteranceEnd();
            }
            return;
        }

        this.preroll.push(pcm);
        while (this.preroll.length > prerollChunks) this.preroll.shift();
    }

    close() {
        if (this.open) this.events.onUtteranceEnd();
        this.open = false;
    }
}

function toInt16(chunk: Float32Array) {
    const out = new Int16Array(chunk.length);
    for (let i = 0; i < chunk.length; i++) {
        const s = Math.max(-1, Math.min(1, chunk[i]));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
}

/** Taps one MediaStream without affecting what Discord plays. */
export class SpeakerTap {
    readonly trackId: string;
    private source: MediaStreamAudioSourceNode;
    private node?: AudioNode;
    private sink: GainNode;
    private gate: Gate;
    private closed = false;

    constructor(private ctx: AudioContext, readonly stream: MediaStream, track: MediaStreamTrack, gateOpts: () => GateOptions, events: TapEvents) {
        this.trackId = track.id;
        this.gate = new Gate(gateOpts, events);
        this.source = ctx.createMediaStreamSource(stream);
        // Nodes must reach the destination to be processed; a muted gain keeps this silent.
        this.sink = ctx.createGain();
        this.sink.gain.value = 0;
        this.sink.connect(ctx.destination);
        void this.attach();
    }

    private async attach() {
        const onChunk = (chunk: Float32Array) => { if (!this.closed) this.gate.feed(chunk); };

        if (await loadWorklet(this.ctx)) {
            if (this.closed) return;
            const node = new AudioWorkletNode(this.ctx, PROCESSOR_NAME, { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 1, channelCountMode: "explicit" });
            node.port.onmessage = e => onChunk(e.data as Float32Array);
            this.node = node;
        } else {
            if (this.closed) return;
            // Fallback when the worklet can't load. Deprecated but works everywhere.
            const ds = new Downsampler(this.ctx.sampleRate, TARGET_RATE, CHUNK_SAMPLES);
            ds.onChunk = onChunk;
            const node = this.ctx.createScriptProcessor(4096, 1, 1);
            node.onaudioprocess = e => ds.push(e.inputBuffer.getChannelData(0));
            this.node = node;
        }
        this.source.connect(this.node);
        this.node.connect(this.sink);
    }

    close() {
        if (this.closed) return;
        this.closed = true;
        this.gate.close();
        try {
            this.source.disconnect();
            this.node?.disconnect();
            this.sink.disconnect();
            if (this.node instanceof AudioWorkletNode) this.node.port.onmessage = null;
        } catch { /* already gone */ }
    }
}
