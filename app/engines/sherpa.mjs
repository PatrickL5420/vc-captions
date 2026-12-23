// Local engine using sherpa-onnx streaming transducer models (streaming Zipformer,
// NVIDIA Nemotron). The model runs in a worker thread (sherpa-worker.mjs): one
// recognizer, one stream per speaker. Optional extras:
//   - punctuation model for finished sentences (in the same worker)
//   - "accurate finals": NVIDIA Parakeet transcribes each finished sentence again in a
//     second worker (refine-worker.mjs). Until it answers, the streaming text stays up
//     as an interim caption; its answer becomes the final one.
import { Worker } from "node:worker_threads";

/** Resolves to the engine once the model has loaded in the worker. */
export function createSherpaEngine({ modelDir, threads = 2, provider = "cpu", punctuationDir = null, refineDir = null, log }) {
    const worker = new Worker(new URL("./sherpa-worker.mjs", import.meta.url), {
        workerData: { modelDir, threads, provider, punctuationDir },
    });
    const emitters = new Map(); // id -> emit
    let nextId = 1;
    let closed = false;

    // Second pass. pending: seq -> { id, text } in the order sentences were sent.
    let refiner = null;
    const pending = new Map();
    let nextSeq = 1;

    function finish(seq, text) {
        const p = pending.get(seq);
        if (!p) return;
        pending.delete(seq);
        emitters.get(p.id)?.({ text: text || p.text, final: true, from: p.from, to: p.to });
    }

    function flushPending() {
        for (const seq of [...pending.keys()]) finish(seq, "");
    }

    function stopRefiner() {
        if (!refiner) return;
        const r = refiner;
        refiner = null;
        worker.postMessage({ op: "keep-audio", on: false });
        void r.worker.terminate();
        flushPending();
    }

    function startRefiner(dir) {
        stopRefiner();
        if (!dir || closed) return;
        const w = new Worker(new URL("./refine-worker.mjs", import.meta.url), { workerData: { dir, threads, provider } });
        const r = { worker: w, ready: false };
        refiner = r;
        w.on("message", msg => {
            if (refiner !== r) return;
            if (msg.type === "ready") {
                r.ready = true;
                worker.postMessage({ op: "keep-audio", on: true });
                log("Accurate finals on");
            } else if (msg.type === "result") finish(msg.seq, msg.text);
            else if (msg.type === "log") log(msg.message);
            else if (msg.type === "error") {
                log(`Couldn't load accurate finals: ${msg.message}`);
                stopRefiner();
            }
        });
        w.on("error", e => {
            if (refiner !== r) return;
            log(`Accurate finals stopped: ${e.message}`);
            stopRefiner();
        });
        w.on("exit", () => {
            if (refiner === r) stopRefiner();
        });
    }

    function onResult(msg) {
        const emit = emitters.get(msg.id);
        if (!emit) return;
        if (msg.final && msg.audio && refiner?.ready) {
            // Keep the streaming text up while Parakeet works on the sentence.
            emit({ text: msg.text, final: false });
            const seq = nextSeq++;
            pending.set(seq, { id: msg.id, text: msg.text, from: msg.from, to: msg.to });
            refiner.worker.postMessage({ seq, audio: msg.audio }, [msg.audio]);
        } else {
            emit({ text: msg.text, final: msg.final, from: msg.from, to: msg.to });
        }
    }

    return new Promise((resolve, reject) => {
        worker.on("message", msg => {
            if (msg.type === "result") onResult(msg);
            else if (msg.type === "log") log(msg.message);
            else if (msg.type === "error") {
                reject(new Error(msg.message));
                void worker.terminate();
            } else if (msg.type === "ready") {
                startRefiner(refineDir);
                resolve(engine(msg.name));
            }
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
            setRefine(dir) {
                startRefiner(dir);
                if (!dir) log("Accurate finals off");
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
                        // Let any last result (and its second pass) arrive before forgetting the speaker.
                        worker.postMessage({ op: "close", id });
                        const forget = () => {
                            if ([...pending.values()].some(p => p.id === id)) setTimeout(forget, 2000).unref();
                            else emitters.delete(id);
                        };
                        setTimeout(forget, 2000).unref();
                    },
                };
            },
            close() {
                closed = true;
                stopRefiner();
                emitters.clear();
                void worker.terminate();
            },
        };
    }
}
