// Second pass for finished sentences: NVIDIA Parakeet (an offline, non-streaming model)
// transcribes each sentence's audio again. It is more accurate than the streaming
// models and writes punctuation and capitals itself. Runs in its own worker thread so
// live captions never wait for it.
//
// From the main thread: { seq, audio } (Float32 samples at 16 kHz, as an ArrayBuffer).
// To the main thread: { type: "ready" }, { type: "error", message },
//   { type: "result", seq, text }, { type: "log", message }.
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

import { SAMPLE_RATE } from "../protocol.mjs";

const require = createRequire(import.meta.url);
const send = msg => parentPort.postMessage(msg);

function pick(dir, pattern) {
    const files = readdirSync(dir).filter(f => pattern.test(f));
    return files.find(f => f.includes("int8")) ?? files[0];
}

try {
    const sherpa = require("sherpa-onnx-node");
    const { dir, threads = 2, provider = "cpu" } = workerData;
    const encoder = existsSync(dir) && pick(dir, /^encoder.*\.onnx$/);
    const decoder = encoder && pick(dir, /^decoder.*\.onnx$/);
    const joiner = encoder && pick(dir, /^joiner.*\.onnx$/);
    if (!encoder || !decoder || !joiner || !existsSync(join(dir, "tokens.txt"))) {
        throw new Error(`${dir} doesn't look like a Parakeet model`);
    }
    const recognizer = new sherpa.OfflineRecognizer({
        featConfig: { sampleRate: SAMPLE_RATE, featureDim: 80 },
        modelConfig: {
            transducer: { encoder: join(dir, encoder), decoder: join(dir, decoder), joiner: join(dir, joiner) },
            tokens: join(dir, "tokens.txt"),
            modelType: "nemo_transducer",
            numThreads: threads,
            provider,
            debug: 0,
        },
        decodingMethod: "greedy_search",
    });
    parentPort.on("message", ({ seq, audio }) => {
        let text = "";
        try {
            const samples = new Float32Array(audio);
            // Half a second of silence on each side helps with words at the very edges.
            const padded = new Float32Array(samples.length + SAMPLE_RATE);
            padded.set(samples, SAMPLE_RATE / 2);
            const stream = recognizer.createStream();
            stream.acceptWaveform({ samples: padded, sampleRate: SAMPLE_RATE });
            recognizer.decode(stream);
            text = (recognizer.getResult(stream).text ?? "").trim();
        } catch (e) {
            send({ type: "log", message: `Accurate finals: ${e.message}` });
        }
        send({ type: "result", seq, text });
    });
    send({ type: "ready" });
} catch (e) {
    send({ type: "error", message: e.message });
}
