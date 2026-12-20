// The plugin token: a random secret in the data folder. The plugin's native.ts reads it
// and sends it when it connects; only a connection that knows it may read or change
// settings, sessions or models. (Captions themselves work without it, as before.)
import { randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { DATA_DIR } from "./paths.mjs";

export const TOKEN_FILE = join(DATA_DIR, "plugin-token");

export function pluginToken() {
    try {
        const t = readFileSync(TOKEN_FILE, "utf8").trim();
        if (/^[0-9a-f]{64}$/.test(t)) return t;
    } catch { /* make one */ }
    const t = randomBytes(32).toString("hex");
    mkdirSync(dirname(TOKEN_FILE), { recursive: true });
    writeFileSync(TOKEN_FILE, t, { mode: 0o600 });
    return t;
}

export function tokenMatches(expected, given) {
    if (typeof given !== "string" || given.length !== expected.length) return false;
    return timingSafeEqual(Buffer.from(expected), Buffer.from(given));
}
