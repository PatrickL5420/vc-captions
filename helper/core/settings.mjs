// Settings saved next to the helper, in settings.json.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// VC_CAPTIONS_SETTINGS lets tests use a separate file.
export const SETTINGS_FILE = process.env.VC_CAPTIONS_SETTINGS ?? join(dirname(fileURLToPath(import.meta.url)), "..", "settings.json");

export const DEFAULTS = {
    engine: "local", // "local" (sherpa-onnx) or "deepgram"
    model: "standard",
    deepgramKey: "",
    language: "en",
    port: 7317,
    saveTranscripts: true,
    autoStart: true,
};

export function loadSettings() {
    try {
        if (existsSync(SETTINGS_FILE)) return { ...DEFAULTS, ...JSON.parse(readFileSync(SETTINGS_FILE, "utf8")) };
    } catch { /* fall back to defaults */ }
    return { ...DEFAULTS };
}

export function saveSettings(settings) {
    const clean = {};
    for (const key of Object.keys(DEFAULTS)) if (key in settings) clean[key] = settings[key];
    writeFileSync(SETTINGS_FILE, JSON.stringify(clean, null, 2));
    return clean;
}
