// Runs sherpa-onnx in a worker thread, so decoding several speakers never blocks the
// app's page, the Discord connection or the session files.
//
// From the main thread: { op: "open" | "audio" | "end" | "close", id, pcm? } and
//   { op: "punctuation", dir } (dir null turns punctuation off).
// To the main thread: { type: "ready", name }, { type: "error", message },
//   { type: "result", id, text, final }, { type: "log", message }.
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import { SAMPLE_RATE } from "../protocol.mjs";

const require = createRequire(import.meta.url);
const send = msg => parentPort.postMessage(msg);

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

const streams = new Map(); // id -> { stream, lastText }

function emit(id, text, final) {
    send({ type: "result", id, text: final ? punctuate(text) : text, final });
}

function decode(id, s) {
    while (recognizer.isReady(s.stream)) recognizer.decode(s.stream);
    const text = tidy(recognizer.getResult(s.stream).text ?? "");
    if (recognizer.isEndpoint(s.stream)) {
        if (text) emit(id, text, true);
        recognizer.reset(s.stream);
        s.lastText = "";
    } else if (text && text !== s.lastText) {
        s.lastText = text;
        emit(id, text, false);
    }
}

function handle(msg) {
    const s = streams.get(msg.id);
    switch (msg.op) {
        case "open":
            if (!s) streams.set(msg.id, { stream: recognizer.createStream(), lastText: "" });
            break;
        case "audio": {
            if (!s) break;
            const view = new Int16Array(msg.pcm);
            const samples = new Float32Array(view.length);
            for (let i = 0; i < view.length; i++) samples[i] = view[i] / 32768;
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
            if (text) emit(msg.id, text, true);
            recognizer.reset(s.stream);
            s.lastText = "";
            break;
        }
        case "close":
            streams.delete(msg.id);
            break;
        case "punctuation":
            setPunctuation(msg.dir);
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
