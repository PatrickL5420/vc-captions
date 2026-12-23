// Runs sherpa-onnx in a worker thread, so decoding several speakers never blocks the
// app's page, the Discord connection or the session files.
//
// From the main thread: { op: "open" | "audio" | "end" | "close", id, pcm? },
//   { op: "punctuation", dir } (dir null turns punctuation off) and
//   { op: "keep-audio", on } (send each sentence's audio with its final, for a second pass).
// To the main thread: { type: "ready", name }, { type: "error", message },
//   { type: "result", id, text, final, audio? }, { type: "log", message }.
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import { SAMPLE_RATE } from "../protocol.mjs";

const require = createRequire(import.meta.url);
const send = (msg, transfer) => parentPort.postMessage(msg, transfer);

function pick(dir, pattern) {
    const files = readdirSync(dir).filter(f => pattern.test(f));
    // Prefer int8-quantized files: faster on CPU with little accuracy loss.
    return files.find(f => f.includes("int8")) ?? files[0];
}

function findModel(dir) {
    if (!dir || !existsSync(dir)) {
        throw new Error(`Model folder not found: ${dir}. Run ./download-model.sh or pass --model <folder>.`);
    }
    const encoder = pick(dir, /^encoder.*\.onnx$/);
    const decoder = pick(dir, /^decoder.*\.onnx$/);
    const joiner = pick(dir, /^joiner.*\.onnx$/);
    if (!encoder || !decoder || !joiner || !existsSync(join(dir, "tokens.txt"))) {
        throw new Error(`${dir} doesn't look like a streaming transducer model (need encoder/decoder/joiner .onnx and tokens.txt).`);
    }
    return { encoder: join(dir, encoder), decoder: join(dir, decoder), joiner: join(dir, joiner), tokens: join(dir, "tokens.txt") };
}

/** Models trained on LibriSpeech output ALL CAPS; make that readable. */
function tidy(text) {
    const t = text.trim();
    if (!t || t !== t.toUpperCase()) return t;
    const lower = t.toLowerCase().replace(/\bi\b/g, "I");
    return lower.charAt(0).toUpperCase() + lower.slice(1);
}

let sherpa;
let recognizer;
let punctuator = null;

/** Punctuation and capitals for a finished sentence, if the punctuation model is on. */
function punctuate(text) {
    if (!punctuator || !text) return text;
    try {
        let out = punctuator.addPunct(text.toLowerCase()).trim();
        // The model punctuates within a sentence; make sure it ends like one.
        out = out.replace(/[,;:]+$/, "");
        if (!/[.?!]$/.test(out)) out += ".";
        return out.charAt(0).toUpperCase() + out.slice(1);
    } catch {
        return text;
    }
}

function setPunctuation(dir) {
    punctuator = null;
    if (!dir) return;
    try {
        punctuator = new sherpa.OnlinePunctuation({
            model: { cnnBilstm: join(dir, pick(dir, /^model.*\.onnx$/)), bpeVocab: join(dir, "bpe.vocab"), numThreads: 1, debug: 0 },
        });
        send({ type: "log", message: "Punctuation on" });
    } catch (e) {
        send({ type: "log", message: `Couldn't load punctuation: ${e.message}` });
    }
}

const streams = new Map(); // id -> { stream, lastText, chunks, kept }
let keepAudio = false;
const MAX_KEPT = SAMPLE_RATE * 60; // a longer sentence keeps the streaming text

function emit(id, text, final, s) {
    const msg = { type: "result", id, text: final ? punctuate(text) : text, final };
    // Where a finished line is in this speaker's audio, in samples since the stream opened:
    // from the end of the line before to now. (The silence padding added to flush the last
    // words isn't counted: it isn't in the recording.)
    if (final) { msg.from = s.lineStart; msg.to = s.fed; }
    if (final && keepAudio && s.kept > 0 && s.kept <= MAX_KEPT) {
        const audio = new Float32Array(s.kept);
        let off = 0;
        for (const c of s.chunks) { audio.set(c, off); off += c.length; }
        msg.audio = audio.buffer;
        send(msg, [audio.buffer]);
    } else {
        send(msg);
    }
}

function resetSentence(s) {
    recognizer.reset(s.stream);
    s.lineStart = s.fed;
    s.lastText = "";
    s.chunks = [];
    s.kept = 0;
}

function decode(id, s) {
    while (recognizer.isReady(s.stream)) recognizer.decode(s.stream);
    const text = tidy(recognizer.getResult(s.stream).text ?? "");
    if (recognizer.isEndpoint(s.stream)) {
        if (text) emit(id, text, true, s);
        resetSentence(s);
    } else if (text && text !== s.lastText) {
        s.lastText = text;
        emit(id, text, false, s);
    }
}

function handle(msg) {
    const s = streams.get(msg.id);
    switch (msg.op) {
        case "open":
            if (!s) streams.set(msg.id, { stream: recognizer.createStream(), lastText: "", chunks: [], kept: 0, fed: 0, lineStart: 0 });
            break;
        case "audio": {
            if (!s) break;
            const view = new Int16Array(msg.pcm);
            const samples = new Float32Array(view.length);
            for (let i = 0; i < view.length; i++) samples[i] = view[i] / 32768;
            if (keepAudio && s.kept <= MAX_KEPT) { s.chunks.push(samples); s.kept += samples.length; }
            s.fed += samples.length;
            s.stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
            decode(msg.id, s);
            break;
        }
        case "end": {
            if (!s) break;
            // Pad with silence so the model flushes its last words, then finalize.
            s.stream.acceptWaveform({ samples: new Float32Array(SAMPLE_RATE * 0.5), sampleRate: SAMPLE_RATE });
            while (recognizer.isReady(s.stream)) recognizer.decode(s.stream);
            const text = tidy(recognizer.getResult(s.stream).text ?? "");
            if (text) emit(msg.id, text, true, s);
            resetSentence(s);
            break;
        }
        case "close":
            streams.delete(msg.id);
            break;
        case "punctuation":
            setPunctuation(msg.dir);
            break;
        case "keep-audio":
            keepAudio = !!msg.on;
            for (const st of streams.values()) { st.chunks = []; st.kept = 0; }
            break;
    }
}

try {
    try {
        sherpa = require("sherpa-onnx-node");
    } catch (e) {
        throw new Error(`sherpa-onnx-node isn't installed (${e.message}). Run: npm install sherpa-onnx-node`);
    }
    const { modelDir, threads = 2, provider = "cpu", punctuationDir = null } = workerData;
    const model = findModel(modelDir);
    recognizer = new sherpa.OnlineRecognizer({
        featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
        modelConfig: {
            transducer: { encoder: model.encoder, decoder: model.decoder, joiner: model.joiner },
            tokens: model.tokens,
            numThreads: threads,
            provider,
            debug: 0,
        },
        decodingMethod: "greedy_search",
        enableEndpoint: true,
        rule1MinTrailingSilence: 2.4,
        rule2MinTrailingSilence: 0.8,
        rule3MinUtteranceLength: 20,
    });
    send({ type: "log", message: `Loaded ${model.encoder}` });
    setPunctuation(punctuationDir);
    parentPort.on("message", msg => {
        try { handle(msg); } catch (e) { send({ type: "log", message: `Speech engine error: ${e.message}` }); }
    });
    send({ type: "ready", name: `sherpa-onnx (${basename(modelDir)})` });
} catch (e) {
    send({ type: "error", message: e.message });
}
