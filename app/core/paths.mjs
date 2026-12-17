// Where VoiceCaptions keeps its data. It lives outside the program folder so
// updates and reinstalls never touch settings, models or recorded sessions.
//
//   Windows: %APPDATA%\VoiceCaptions
//   macOS:   ~/Library/Application Support/VoiceCaptions
//   Linux:   $XDG_DATA_HOME/VoiceCaptions or ~/.local/share/VoiceCaptions
//
// VC_CAPTIONS_DATA and VC_CAPTIONS_MODELS override these (used by tests and CI).
import { cpSync, existsSync, mkdirSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const APP_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

function defaultDataDir() {
    if (process.platform === "win32") return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "VoiceCaptions");
    if (process.platform === "darwin") return join(homedir(), "Library", "Application Support", "VoiceCaptions");
    return join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "VoiceCaptions");
}

export const DATA_DIR = process.env.VC_CAPTIONS_DATA ?? defaultDataDir();
export const MODELS_DIR = process.env.VC_CAPTIONS_MODELS ?? join(DATA_DIR, "models");
export const SESSIONS_DIR = join(DATA_DIR, "sessions");
export const SETTINGS_FILE = join(DATA_DIR, "settings.json");

mkdirSync(DATA_DIR, { recursive: true });

function move(from, to) {
    try {
        renameSync(from, to);
    } catch {
        // Different drive: copy, then remove.
        cpSync(from, to, { recursive: true });
        rmSync(from, { recursive: true, force: true });
    }
}

/** Earlier versions kept settings, models and transcripts inside the program folder. */
export function migrateOldData() {
    const moved = [];
    const oldSettings = join(APP_DIR, "settings.json");
    if (existsSync(oldSettings) && !existsSync(SETTINGS_FILE)) {
        move(oldSettings, SETTINGS_FILE);
        moved.push("settings");
    }
    const oldModels = join(APP_DIR, "models");
    if (!process.env.VC_CAPTIONS_MODELS && existsSync(oldModels) && !existsSync(MODELS_DIR)) {
        move(oldModels, MODELS_DIR);
        moved.push("speech models");
    }
    const oldTranscripts = join(APP_DIR, "transcripts");
    const dest = join(DATA_DIR, "old-transcripts");
    if (existsSync(oldTranscripts) && !existsSync(dest)) {
        move(oldTranscripts, dest);
        moved.push("old transcripts");
    }
    return moved;
}
