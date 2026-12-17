// Local engine using sherpa-onnx streaming transducer models (e.g. streaming Zipformer).
// The model runs in a worker thread (sherpa-worker.mjs): one recognizer, one stream
// per speaker. Optional punctuation model for finished sentences.
import { Worker } from "node:worker_threads";

/** Resolves to the engine once the model has loaded in the worker. */
export function createSherpaEngine({ modelDir, threads = 2, provider = "cpu", punctuationDir = null, log }) {
    const worker = new Worker(new URL("./sherpa-worker.mjs", import.meta.url), {
        workerData: { modelDir, threads, provider, punctuationDir },
    });
    const emitters = new Map(); // id -> emit
    let nextId = 1;
    let closed = false;

    return new Promise((resolve, reject) => {
        worker.on("message", msg => {
            if (msg.type === "result") emitters.get(msg.id)?.({ text: msg.text, final: msg.final });
            else if (msg.type === "log") log(msg.message);
            else if (msg.type === "error") {
                reject(new Error(msg.message));
                void worker.terminate();
            } else if (msg.type === "ready") resolve(engine(msg.name));
        });
        worker.on("error", e => {
            log(`Speech engine crashed: ${e.message}`);
            reject(e);
        });
        worker.on("exit", code => {
            if (!closed && code) log(`Speech engine stopped (${code})`);
            reject(new Error("The speech engine stopped while loading."));
        });
    });

    function engine(name) {
        return {
            name,
            setPunctuation(dir) {
                worker.postMessage({ op: "punctuation", dir });
            },
            createSession(_userId, emit) {
                const id = nextId++;
                emitters.set(id, emit);
                worker.postMessage({ op: "open", id });
                return {
                    write(pcm) {
                        // Copy into its own buffer (also fixes odd byte offsets) and hand it over.
                        const copy = new Uint8Array(pcm.byteLength - (pcm.byteLength % 2));
                        copy.set(pcm.subarray(0, copy.length));
                        worker.postMessage({ op: "audio", id, pcm: copy.buffer }, [copy.buffer]);
                    },
                    endUtterance() {
                        worker.postMessage({ op: "end", id });
                    },
                    close() {
                        // Let any last result arrive before forgetting the speaker.
                        worker.postMessage({ op: "close", id });
                        setTimeout(() => emitters.delete(id), 2000).unref();
                    },
                };
            },
            close() {
                closed = true;
                emitters.clear();
                void worker.terminate();
            },
        };
    }
}
