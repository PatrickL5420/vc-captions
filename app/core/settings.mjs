// Settings, saved as settings.json in the data folder (see paths.mjs).
import { existsSync, readFileSync } from "node:fs";

import { writeFileAtomic } from "./fsutil.mjs";
import { SETTINGS_FILE } from "./paths.mjs";

export { SETTINGS_FILE };

export const DEFAULTS = {
    engine: "local", // "local" (sherpa-onnx) or "deepgram"
    model: "standard",
    deepgramKey: "",
    // Recap: which free cloud service writes the summaries, and a key for each.
    recapProvider: "groq", // "groq" or "gemini"
    groqKey: "",
    geminiKey: "",
    language: "en",
    port: 7317,
    saveSessions: true,
    autoStart: true,
    checkUpdates: true,
    punctuation: true, // local models: add punctuation and capitals (small extra download)
    accurateFinals: false, // local models: Parakeet transcribes each finished sentence again (large download)
    // Recording voice: a clip per utterance saved with the call, to play back. Off unless
    // turned on; old audio is deleted after audioKeepDays, or oldest first past audioMaxMB.
    recordAudio: false,
    audioKeepDays: 30,
    audioMaxMB: 2048,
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
    // A crash can't leave a half-written file.
    writeFileAtomic(SETTINGS_FILE, JSON.stringify(clean, null, 2));
    return clean;
}
