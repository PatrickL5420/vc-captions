// Vesktop (Discord with Vencord) and VoiceCaptions' plugin, set up and kept up to date by
// the app, so installing and updating is one step.
//
// The app ships a Vencord build that includes the VoiceCaptions plugin. It's copied to
// <install folder>\vencord, and Vesktop is pointed at it with its "Vencord Location"
// (vencordDir in Vesktop's state.json, as Vesktop's own Developer Options set it). The
// plugin is switched on in Vencord's settings. Uninstalling puts Vesktop's previous
// Vencord Location back.
//
// Vesktop keeps these files in memory and rewrites them when it changes them or quits,
// so they're only edited while Vesktop is closed.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { downloadVerified, writeFileAtomic } from "./fsutil.mjs";
import { DATA_DIR } from "./paths.mjs";

const WIN = process.platform === "win32";
const releases = () => process.env.VC_VESKTOP_RELEASES ?? "https://github.com/Vencord/Vesktop/releases/latest/download";
const BACKUP_FILE = join(DATA_DIR, "vesktop-backup.json");
const VERSION_MARKER = "voicecaptions-version.txt";
export const PLUGIN_NAME = "VoiceCaptions";

/** Vesktop's data folder (where its settings and state live). */
export function vesktopDataDir() {
    if (process.env.VC_VESKTOP_DATA) return process.env.VC_VESKTOP_DATA;
    if (WIN) return join(process.env.APPDATA ?? join(homedir(), "AppData", "Roaming"), "vesktop");
    return join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "vesktop");
}

const stateFile = () => join(vesktopDataDir(), "state.json");
const vencordSettingsFile = () => join(vesktopDataDir(), "settings", "settings.json");

/** Vesktop.exe, where its installer puts it; null if it isn't installed. */
export function vesktopExe() {
    const list = [process.env.VC_VESKTOP_EXE];
    if (WIN) {
        if (process.env.LOCALAPPDATA) list.push(join(process.env.LOCALAPPDATA, "Programs", "vesktop", "Vesktop.exe"));
        if (process.env.ProgramFiles) list.push(join(process.env.ProgramFiles, "Vesktop", "Vesktop.exe"));
    }
    return list.find(p => p && existsSync(p)) ?? null;
}

export function isVesktopRunning() {
    if (!WIN) return false;
    const r = spawnSync("tasklist", ["/FI", "IMAGENAME eq Vesktop.exe", "/NH"], { encoding: "utf8", windowsHide: true });
    return /vesktop\.exe/i.test(r.stdout ?? "");
}

/** Closes Vesktop (it would otherwise hide to the tray). Returns whether it was running. */
export async function closeVesktop({ timeoutMs = 15_000 } = {}) {
    if (!isVesktopRunning()) return false;
    spawnSync("taskkill", ["/IM", "Vesktop.exe", "/T", "/F"], { windowsHide: true });
    const end = Date.now() + timeoutMs;
    while (isVesktopRunning() && Date.now() < end) await new Promise(r => setTimeout(r, 300));
    return true;
}

export function startVesktop() {
    const exe = vesktopExe();
    if (!exe) return false;
    const child = spawn(exe, [], { detached: true, stdio: "ignore", windowsHide: false });
    child.on("error", () => { });
    child.unref();
    return true;
}

function readJson(file) {
    try {
        const v = JSON.parse(readFileSync(file, "utf8"));
        return v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
        return {};
    }
}

function writeJson(file, data) {
    mkdirSync(join(file, ".."), { recursive: true });
    // Same format as Vesktop writes them.
    writeFileAtomic(file, JSON.stringify(data, null, 4));
}

const samePath = (a, b) => !!a && !!b && (WIN ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b));

/** Whether Vesktop loads Vencord from this folder. */
export function vesktopUses(dir) {
    return samePath(readJson(stateFile()).vencordDir, dir);
}

/** Points Vesktop's Vencord Location at dir, remembering the previous one for uninstalling. */
export function pointVesktopAt(dir) {
    const state = readJson(stateFile());
    if (samePath(state.vencordDir, dir)) return false;
    if (!existsSync(BACKUP_FILE)) writeJson(BACKUP_FILE, { vencordDir: state.vencordDir ?? null });
    state.vencordDir = dir;
    writeJson(stateFile(), state);
    return true;
}

/** Switches the plugin on in Vencord's settings, keeping everything else. */
export function enablePlugin() {
    const settings = readJson(vencordSettingsFile());
    settings.plugins ??= {};
    if (settings.plugins[PLUGIN_NAME]?.enabled === true) return false;
    settings.plugins[PLUGIN_NAME] = { ...settings.plugins[PLUGIN_NAME], enabled: true };
    writeJson(vencordSettingsFile(), settings);
    return true;
}

/** Uninstalling: Vesktop goes back to the Vencord it used before (its own, by default). */
export function restoreVesktop(dir) {
    const state = readJson(stateFile());
    if (samePath(state.vencordDir, dir)) {
        const previous = readJson(BACKUP_FILE).vencordDir;
        if (previous && existsSync(previous)) state.vencordDir = previous;
        else delete state.vencordDir;
        writeJson(stateFile(), state);
    }
    rmSync(BACKUP_FILE, { force: true });
}

/** Which app version's Vencord build is in dir, or null. */
export function vencordVersion(dir) {
    try { return readFileSync(join(dir, VERSION_MARKER), "utf8").trim() || null; } catch { return null; }
}

/**
 * Copies the Vencord build shipped with this app version into the fixed folder Vesktop
 * loads from, if it holds another version. Returns whether it changed. Vesktop reads the
 * files when it starts, so a running Vesktop picks them up at its next restart.
 */
export function syncVencord(from, to, version) {
    if (!existsSync(join(from, "vencordDesktopMain.js"))) return false;
    if (vencordVersion(to) === version) return false;
    const next = `${to}.next`;
    const old = `${to}.old`;
    rmSync(next, { recursive: true, force: true });
    cpSync(from, next, { recursive: true });
    writeFileSync(join(next, VERSION_MARKER), version);
    rmSync(old, { recursive: true, force: true });
    if (existsSync(to)) renameSync(to, old);
    renameSync(next, to);
    rmSync(old, { recursive: true, force: true });
    return true;
}

/** Parses the bits of electron-builder's latest.yml that say which installer to get. */
export function parseLatestYml(text) {
    const top = key => new RegExp(`^${key}:\\s*['"]?([^'"\\n]+?)['"]?\\s*$`, "m").exec(text)?.[1];
    const path = top("path");
    const sha512 = top("sha512");
    const version = top("version");
    if (!path || !/^[A-Za-z0-9._-]+\.exe$/.test(path) || !sha512) throw new Error("Vesktop's release information didn't make sense.");
    return { path, sha512, version };
}

/**
 * Installs Vesktop from its official GitHub release: the installer is checked against the
 * SHA-512 in the release's latest.yml, then runs silently for this Windows user.
 */
export async function installVesktop({ log = () => { }, run = runInstaller } = {}) {
    const ua = { "User-Agent": "VoiceCaptions-setup" };
    const yml = await fetch(`${releases()}/latest.yml`, { headers: ua });
    if (!yml.ok) throw new Error(`Couldn't find Vesktop's latest release (HTTP ${yml.status}).`);
    const { path, sha512, version } = parseLatestYml(await yml.text());
    log(`Downloading Vesktop ${version ?? ""}`.trim());
    const res = await fetch(`${releases()}/${path}`, { headers: ua });
    if (!res.ok) throw new Error(`Couldn't download Vesktop (HTTP ${res.status}).`);
    const file = join(tmpdir(), `vc-${process.pid}-${path}`);
    try {
        await downloadVerified(res, file, sha512, { what: "Vesktop download", algorithm: "sha512", encoding: "base64" });
        log("Installing Vesktop");
        await run(file);
    } finally {
        rmSync(file, { force: true });
    }
    return version;
}

function runInstaller(file) {
    return new Promise((res, rej) => {
        const child = spawn(file, ["/S", "/currentuser"], { stdio: "ignore", windowsHide: true });
        child.on("error", rej);
        child.on("exit", code => code === 0 ? res() : rej(new Error(`Vesktop's installer stopped (${code}).`)));
    });
}
