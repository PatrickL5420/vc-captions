// Local engine using sherpa-onnx streaming transducer models (e.g. streaming Zipformer).
// One recognizer is shared; each speaker gets their own stream.
import { existsSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, join } from "node:path";

import { SAMPLE_RATE } from "../protocol.mjs";

const require = createRequire(import.meta.url);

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

export function createSherpaEngine({ modelDir, threads = 2, provider = "cpu", log }) {
    let sherpa;
    try {
        sherpa = require("sherpa-onnx-node");
    } catch (e) {
        throw new Error(`sherpa-onnx-node isn't installed (${e.message}). Run: npm install sherpa-onnx-node`);
    }
    const model = findModel(modelDir);

    const recognizer = new sherpa.OnlineRecognizer({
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
    log(`Loaded ${model.encoder}`);

    function createSession(_userId, emit) {
        const stream = recognizer.createStream();
        let lastText = "";

        function decode() {
            while (recognizer.isReady(stream)) recognizer.decode(stream);
            const text = tidy(recognizer.getResult(stream).text ?? "");
            if (recognizer.isEndpoint(stream)) {
                if (text) emit({ text, final: true });
                recognizer.reset(stream);
                lastText = "";
            } else if (text && text !== lastText) {
                lastText = text;
                emit({ text, final: false });
            }
        }

        function accept(samples) {
            stream.acceptWaveform({ samples, sampleRate: SAMPLE_RATE });
        }

        return {
            write(pcm) {
                // Frames can start at odd byte offsets; copy so the Int16 view is aligned.
                const aligned = pcm.byteOffset % 2 === 0 ? pcm : new Uint8Array(pcm);
                const view = new Int16Array(aligned.buffer, aligned.byteOffset, aligned.byteLength >> 1);
                const samples = new Float32Array(view.length);
                for (let i = 0; i < view.length; i++) samples[i] = view[i] / 32768;
                accept(samples);
                decode();
            },
            endUtterance() {
                // Pad with silence so the model flushes its last words, then finalize.
                accept(new Float32Array(SAMPLE_RATE * 0.5));
                while (recognizer.isReady(stream)) recognizer.decode(stream);
                const text = tidy(recognizer.getResult(stream).text ?? "");
                if (text) emit({ text, final: true });
                recognizer.reset(stream);
                lastText = "";
            },
            close() { },
        };
    }

    return { name: `sherpa-onnx (${basename(modelDir)})`, createSession, close() { } };
}
