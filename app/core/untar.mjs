// Minimal streaming tar reader for model downloads and app updates.
import { createWriteStream, mkdirSync } from "node:fs";
import { dirname, join, normalize, sep } from "node:path";
import { once } from "node:events";
import { Writable } from "node:stream";

/**
 * Minimal streaming tar reader. Extracts regular files only (no links or
 * devices), and refuses paths that would land outside the target folder.
 */
export function untar(targetDir, filter = () => true) {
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

    // File errors (disk full, a locked file) fail the extraction instead of crashing the app.
    async function writeOut(out, chunk) {
        if (out.failed) throw out.failed;
        if (!out.write(chunk)) await once(out, "drain");
    }

    function endOut(out) {
        return new Promise((resolve, reject) => {
            if (out.failed) return reject(out.failed);
            out.once?.("error", reject);
            out.end(() => resolve());
        });
    }

    function openOut(dest) {
        mkdirSync(dirname(dest), { recursive: true });
        const out = createWriteStream(dest);
        out.on("error", e => { out.failed = e; });
        return out;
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
                            if (file.out) await endOut(file.out);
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
                        if (dest && filter(name)) out = openOut(dest);
                    }
                    file = { remaining: size, pad, out };
                    if (size === 0) {
                        if (out) await endOut(out);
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

