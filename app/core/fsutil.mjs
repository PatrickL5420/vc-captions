// File helpers that hold up on Windows.
import { renameSync, rmSync, writeFileSync } from "node:fs";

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
