// Local speech models: catalog, install status, and download with progress.
import { createWriteStream, existsSync, mkdirSync, readdirSync, renameSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, normalize, sep } from "node:path";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const bunzip2 = require("unbzip2-stream");

export const MODELS_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "models");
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
 * Minimal streaming tar reader. Extracts regular files only (no links or
 * devices), and refuses paths that would land outside the target folder.
 */
function untar(targetDir, filter) {
    let buf = Buffer.alloc(0);
    let file = null; // { remaining, pad, out?, path }
    let longName = null;

    const safePath = name => {
        const clean = normalize(name.replace(/^\.\//, ""));
        if (!clean || clean.startsWith("..") || clean.includes(`..${sep}`) || /^([a-zA-Z]:|[\\/])/.test(clean)) return null;
        return join(targetDir, clean);
    };

    const readStr = (b, off, len) => {
        const s = b.subarray(off, off + len);
        const end = s.indexOf(0);
        return s.subarray(0, end === -1 ? len : end).toString("utf8");
    };

    async function writeOut(out, chunk) {
        if (!out.write(chunk)) await new Promise(r => out.once("drain", r));
    }

    return new Writable({
        async write(chunk, _enc, cb) {
            try {
                buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
                for (;;) {
                    if (file) {
                        if (file.remaining > 0) {
                            if (!buf.length) break;
                            const take = Math.min(file.remaining, buf.length);
                            if (file.out) await writeOut(file.out, buf.subarray(0, take));
                            file.remaining -= take;
                            buf = buf.subarray(take);
                            if (file.remaining > 0) break;
                            if (file.out) await new Promise((res, rej) => file.out.end(err => err ? rej(err) : res()));
                            if (file.capture) file.capture.done(Buffer.concat(file.capture.parts));
                        }
                        if (buf.length < file.pad) break;
                        buf = buf.subarray(file.pad);
                        file = null;
                        continue;
                    }
                    if (buf.length < 512) break;
                    const header = buf.subarray(0, 512);
                    buf = buf.subarray(512);
                    if (header.every(b => b === 0)) continue; // end-of-archive blocks
                    const prefix = readStr(header, 345, 155);
                    let name = readStr(header, 0, 100);
                    if (prefix) name = `${prefix}/${name}`;
                    if (longName) { name = longName; longName = null; }
                    const size = parseInt(readStr(header, 124, 12).trim() || "0", 8);
                    const type = String.fromCharCode(header[156] || 48);
                    const pad = (512 - (size % 512)) % 512;

                    if (type === "L" || type === "x") {
                        // GNU long name or PAX header: read its body to learn the real path.
                        const parts = [];
                        file = { remaining: size, pad, out: { write: c => { parts.push(Buffer.from(c)); return true; }, end: cb2 => cb2() }, capture: { parts, done: body => {
                            if (type === "L") longName = readStr(body, 0, body.length);
                            else {
                                const m = /\d+ path=([^\n]*)\n/.exec(body.toString("utf8"));
                                if (m) longName = m[1];
                            }
                        } } };
                        continue;
                    }

                    let out = null;
                    if (type === "0" || type === "\0") {
                        const dest = safePath(name);
                        if (dest && filter(name)) {
                            mkdirSync(dirname(dest), { recursive: true });
                            out = createWriteStream(dest);
                        }
                    }
                    file = { remaining: size, pad, out };
                    if (size === 0) {
                        if (out) await new Promise(r => out.end(r));
                        file.remaining = 0;
                    }
                }
                cb();
            } catch (e) {
                cb(e);
            }
        },
    });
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
