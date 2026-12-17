// Local speech models: catalog, install status, and download with progress.
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

import { MODELS_DIR } from "./paths.mjs";
import { untar } from "./untar.mjs";

const require = createRequire(import.meta.url);
const bunzip2 = require("unbzip2-stream");

export { MODELS_DIR };
const RELEASES = "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models";

export const MODELS = [
    {
        id: "standard",
        name: "English",
        description: "Most accurate. Best choice for most PCs.",
        folder: "sherpa-onnx-streaming-zipformer-en-2023-06-26",
        downloadMB: 310,
    },
    {
        id: "small",
        name: "English, small",
        description: "Lighter on older or busy PCs, but makes more mistakes.",
        folder: "sherpa-onnx-streaming-zipformer-en-20M-2023-02-17",
        downloadMB: 128,
    },
];

export function modelDir(id) {
    const m = MODELS.find(x => x.id === id);
    return m ? join(MODELS_DIR, m.folder) : null;
}

export function isInstalled(id) {
    const dir = modelDir(id);
    return !!dir && existsSync(join(dir, "tokens.txt"));
}

/** Keeps only what the engine loads: int8 .onnx files, tokens and test audio. */
function wanted(path) {
    const name = path.split("/").pop();
    if (name === "tokens.txt" || name === "README.md") return true;
    if (path.includes("/test_wavs/") && name.endsWith(".wav")) return true;
    return name.endsWith(".int8.onnx");
}

/**
 * Downloads and unpacks a model. onProgress gets { received, total }.
 * Unpacking happens while downloading, so progress covers both.
 */
export async function downloadModel(id, { onProgress, signal } = {}) {
    const model = MODELS.find(m => m.id === id);
    if (!model) throw new Error(`Unknown model ${id}`);
    mkdirSync(MODELS_DIR, { recursive: true });

    const staging = join(MODELS_DIR, `.partial-${model.folder}`);
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });

    try {
        const res = await fetch(`${RELEASES}/${model.folder}.tar.bz2`, { signal });
        if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
        const total = Number(res.headers.get("content-length")) || model.downloadMB * 1e6;
        let received = 0;
        let last = 0;
        const source = Readable.fromWeb(res.body);
        source.on("data", c => {
            received += c.length;
            const now = Date.now();
            if (now - last > 200) {
                last = now;
                onProgress?.({ received, total });
            }
        });
        await pipeline(source, bunzip2(), untar(staging, wanted), { signal });
        onProgress?.({ received: total, total });

        // The archive holds one top-level folder named after the model.
        const inner = join(staging, model.folder);
        const from = existsSync(inner) ? inner : staging;
        if (!existsSync(join(from, "tokens.txt"))) throw new Error("Downloaded archive didn't contain a model");
        const dest = join(MODELS_DIR, model.folder);
        rmSync(dest, { recursive: true, force: true });
        renameSync(from, dest);
    } finally {
        rmSync(staging, { recursive: true, force: true });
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
