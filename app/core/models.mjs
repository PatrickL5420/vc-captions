// Local models: catalog, install status, and download with progress.
import { createReadStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";

import { downloadVerified } from "./fsutil.mjs";
import { MODELS_DIR } from "./paths.mjs";
import { untar } from "./untar.mjs";

const require = createRequire(import.meta.url);
const bunzip2 = require("unbzip2-stream");

export { MODELS_DIR };
const RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download";

// sha256 is of the .tar.bz2 download; a download that doesn't match is thrown away.
/** Speech-to-text models, shown in the app's model list. */
export const MODELS = [
    {
        id: "standard",
        name: "English",
        description: "Accurate and light. Best choice for most PCs.",
        folder: "sherpa-onnx-streaming-zipformer-en-2023-06-26",
        release: "asr-models",
        sha256: "639e25b578e9e997131402199419c13a941f8e4e198e2da1ce57dbf5cf401282",
        marker: "tokens.txt",
        downloadMB: 310,
    },
    {
        id: "small",
        name: "English, small",
        description: "Lighter on older or busy PCs, but makes more mistakes.",
        folder: "sherpa-onnx-streaming-zipformer-en-20M-2023-02-17",
        release: "asr-models",
        sha256: "9c559283e8498d3fe95913c79ca1cb454bb26281ac2b102b41306c7d752765d9",
        marker: "tokens.txt",
        downloadMB: 128,
    },
    {
        // NVIDIA Nemotron Speech Streaming 0.6B, 560 ms chunks.
        id: "best",
        name: "English, best",
        description: "Most accurate. Needs a fast PC, especially with several people talking.",
        folder: "sherpa-onnx-nemotron-speech-streaming-en-0.6b-560ms-int8-2026-04-25",
        release: "asr-models",
        sha256: "78e2b79fcf7271553a74402a76b771b09ea40117a39566a79f52235b23db6358",
        marker: "tokens.txt",
        downloadMB: 464,
    },
];

/** Adds punctuation and capital letters to English captions from the local models. */
export const PUNCTUATION = {
    id: "punct",
    kind: "punctuation",
    name: "Punctuation",
    folder: "sherpa-onnx-online-punct-en-2024-08-06",
    release: "punctuation-models",
    sha256: "9f5e5a72c7d2829635bd074fce92b6bbd5b78da8a52e7ad8ed1be933f366b99d",
    marker: "bpe.vocab",
    downloadMB: 31,
};

/**
 * NVIDIA Parakeet TDT 0.6B v3: not a streaming model, but more accurate. With
 * "Accurate finals" on, it transcribes each finished sentence again, with punctuation.
 */
export const PARAKEET = {
    id: "parakeet",
    kind: "refine",
    name: "Accurate finals",
    folder: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8",
    release: "asr-models",
    sha256: "a2bc508667e1016024d4a335627c1f3d866a0b9e70a2279fed299b18e756e3d1",
    marker: "tokens.txt",
    downloadMB: 488,
};

/** Optional extras for the local models, each switched on by a setting. */
export const EXTRAS = [PUNCTUATION, PARAKEET];

const CATALOG = [...MODELS, ...EXTRAS];

export function modelDir(id) {
    const m = CATALOG.find(x => x.id === id);
    return m ? join(MODELS_DIR, m.folder) : null;
}

export function isInstalled(id) {
    const m = CATALOG.find(x => x.id === id);
    return !!m && existsSync(join(MODELS_DIR, m.folder, m.marker));
}

/** Keeps only what the engines load: int8 .onnx files, tokens/vocab and test audio. */
function wanted(path) {
    const name = path.split("/").pop();
    if (name === "tokens.txt" || name === "bpe.vocab" || name === "README.md") return true;
    if (path.includes("/test_wavs/") && name.endsWith(".wav")) return true;
    return name.endsWith(".int8.onnx");
}

/**
 * Downloads and unpacks a model. onProgress gets { received, total }.
 * The archive is checked against its SHA-256 before it is unpacked.
 */
export async function downloadModel(id, { onProgress, signal } = {}) {
    const model = CATALOG.find(m => m.id === id);
    if (!model) throw new Error(`Unknown model ${id}`);
    mkdirSync(MODELS_DIR, { recursive: true });

    const staging = join(MODELS_DIR, `.partial-${model.folder}`);
    const archive = `${staging}.tar.bz2`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });

    try {
        const res = await fetch(`${process.env.VC_CAPTIONS_MODEL_URL ?? RELEASES}/${model.release}/${model.folder}.tar.bz2`, { signal });
        if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
        const total = Number(res.headers.get("content-length")) || model.downloadMB * 1e6;
        let received = 0;
        let last = 0;
        await downloadVerified(res, archive, model.sha256, {
            what: "model download",
            signal,
            onData(n) {
                received += n;
                const now = Date.now();
                if (now - last > 200) {
                    last = now;
                    onProgress?.({ received, total });
                }
            },
        });
        onProgress?.({ received: total, total, unpacking: true });
        await pipeline(createReadStream(archive), bunzip2(), untar(staging, wanted), { signal });

        // The archive holds one top-level folder named after the model.
        const inner = join(staging, model.folder);
        const from = existsSync(inner) ? inner : staging;
        if (!existsSync(join(from, model.marker))) throw new Error("Downloaded archive didn't contain a model");
        const dest = join(MODELS_DIR, model.folder);
        rmSync(dest, { recursive: true, force: true });
        renameSync(from, dest);
    } finally {
        rmSync(staging, { recursive: true, force: true });
        rmSync(archive, { force: true });
    }
}

export function removeModel(id) {
    const dir = modelDir(id);
    if (dir) rmSync(dir, { recursive: true, force: true });
}

/** A short sample file to test the engine without Discord, if a model has one. */
export function sampleWav() {
    for (const m of MODELS) {
        const dir = join(MODELS_DIR, m.folder, "test_wavs");
        if (existsSync(dir)) {
            const wav = readdirSync(dir).find(f => f === "0.wav");
            if (wav) return join(dir, wav);
        }
    }
    return null;
}
