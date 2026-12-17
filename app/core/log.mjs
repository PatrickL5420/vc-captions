// The app's log: kept in memory for the Activity window and written to
// <data>/logs/voicecaptions.log, which matters when the app runs without a console.
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";

import { DATA_DIR } from "./paths.mjs";

export const LOG_DIR = join(DATA_DIR, "logs");
export const LOG_FILE = join(LOG_DIR, "voicecaptions.log");
const MAX_BYTES = 2 * 1024 * 1024;

let checked = 0;

export function writeLogFile(line) {
    try {
        mkdirSync(LOG_DIR, { recursive: true });
        // Keep one older file; check the size now and then, not on every line.
        if (++checked % 200 === 1) {
            try {
                if (statSync(LOG_FILE).size > MAX_BYTES) renameSync(LOG_FILE, `${LOG_FILE}.1`);
            } catch { /* no log yet */ }
        }
        appendFileSync(LOG_FILE, `${new Date().toISOString()}  ${line}\n`);
    } catch { /* logging must never stop the app */ }
}
