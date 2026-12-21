// File helpers that hold up on Windows.
import { createHash } from "node:crypto";
import { createWriteStream, renameSync, rmSync, writeFileSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

/**
 * Writes a file so readers see the old or the new contents, never half of one.
 * On Windows, antivirus or indexing can briefly lock the target and make the
 * rename fail; retry, then fall back to writing the file directly.
 */
export function writeFileAtomic(file, text) {
    const tmp = `${file}.tmp`;
    writeFileSync(tmp, text);
    for (let attempt = 0; ; attempt++) {
        try {
            renameSync(tmp, file);
            return;
        } catch (e) {
            if (!["EPERM", "EACCES", "EBUSY"].includes(e.code)) throw e;
            if (attempt >= 5) {
                writeFileSync(file, text);
                rmSync(tmp, { force: true });
                return;
            }
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
        }
    }
}

/**
 * Saves a fetch() response to a file while hashing it, and fails (deleting the file)
 * if its SHA-256 isn't the expected one. Nothing is unpacked from a download before
 * it has been checked, so a damaged or tampered file never gets near the disk's real
 * install folders, and the error says what went wrong instead of a decoder's complaint.
 */
export async function downloadVerified(res, file, expected, { what = "download", onData, signal, algorithm = "sha256", encoding = "hex" } = {}) {
    const hash = createHash(algorithm);
    const source = Readable.fromWeb(res.body);
    source.on("data", c => {
        hash.update(c);
        onData?.(c.length);
    });
    try {
        await pipeline(source, createWriteStream(file), { signal });
        const actual = hash.digest(encoding);
        if (encoding === "hex" ? actual !== String(expected).toLowerCase() : actual !== String(expected)) {
            throw new Error(`The ${what} is damaged (checksum mismatch). Try again.`);
        }
    } catch (e) {
        rmSync(file, { force: true });
        throw e;
    }
}
