// Settings, saved as settings.json in the data folder (see paths.mjs).
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";

import { SETTINGS_FILE } from "./paths.mjs";

export { SETTINGS_FILE };

export const DEFAULTS = {
    engine: "local", // "local" (sherpa-onnx) or "deepgram"
    model: "standard",
    deepgramKey: "",
    language: "en",
    port: 7317,
    saveSessions: true,
    autoStart: true,
    checkUpdates: true,
};

export function loadSettings() {
    try {
        if (existsSync(SETTINGS_FILE)) {
            const saved = JSON.parse(readFileSync(SETTINGS_FILE, "utf8"));
            if ("saveTranscripts" in saved && !("saveSessions" in saved)) saved.saveSessions = saved.saveTranscripts;
            return { ...DEFAULTS, ...saved };
        }
    } catch { /* fall back to defaults */ }
    return { ...DEFAULTS };
}

export function saveSettings(settings) {
    const clean = {};
    for (const key of Object.keys(DEFAULTS)) if (key in settings) clean[key] = settings[key];
    // Write to a temporary file first so a crash can't leave a half-written file.
    const tmp = `${SETTINGS_FILE}.tmp`;
    writeFileSync(tmp, JSON.stringify(clean, null, 2));
    renameSync(tmp, SETTINGS_FILE);
    return clean;
}
