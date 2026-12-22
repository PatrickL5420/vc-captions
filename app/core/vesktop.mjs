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
//
// A portable Vesktop (no "Uninstall Vesktop.exe" beside Vesktop.exe) keeps them in a Data
// folder beside the exe instead of %APPDATA%\vesktop, so every Vesktop that's running or
// installed has its own settings folder set up, not just the usual one.
import { spawn, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

const stateFile = (dataDir = vesktopDataDir()) => join(dataDir, "state.json");
const vencordSettingsFile = (dataDir = vesktopDataDir()) => join(dataDir, "settings", "settings.json");

/** The settings folder of the Vesktop at exe: beside it if it's portable, as Vesktop decides. */
export function dataDirForExe(exe) {
    const dir = join(exe, "..");
    return existsSync(join(dir, "Uninstall Vesktop.exe")) ? vesktopDataDir() : join(dir, "Data");
}

/** Every running Vesktop.exe, by path (Windows asked; VC_VESKTOP_RUNNING in tests). */
export function runningVesktops() {
    if (process.env.VC_VESKTOP_RUNNING != null) return process.env.VC_VESKTOP_RUNNING.split(";").filter(Boolean);
    if (!WIN) return [];
    const r = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
        "Get-CimInstance Win32_Process -Filter \"Name='Vesktop.exe'\" | ForEach-Object { $_.ExecutablePath }"], { encoding: "utf8", windowsHide: true });
    return [...new Set((r.stdout ?? "").split(/\r?\n/).map(s => s.trim()).filter(s => /vesktop\.exe$/i.test(s)))];
}

/**
 * The settings folders of every Vesktop to set up: the usual one, each running one's (the
 * one in use may be portable, or another copy), and the installed one's. No repeats.
 */
export function vesktopDataDirs(running = runningVesktops()) {
    const dirs = [vesktopDataDir()];
    const installed = vesktopExe();
    for (const exe of [...running, ...(installed ? [installed] : [])]) dirs.push(dataDirForExe(exe));
    return dirs.filter((d, i) => dirs.findIndex(x => samePath(x, d)) === i);
}

/** Vesktop's uninstall entries in the registry (what "Apps & features" lists), as text. */
function uninstallEntries() {
    if (!WIN) return "";
    let out = "";
    for (const hive of ["HKCU", "HKLM"]) {
        const r = spawnSync("reg", ["query", `${hive}\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall`, "/s", "/f", "Vesktop", "/d"], { encoding: "utf8", windowsHide: true });
        out += r.stdout ?? "";
    }
    return out;
}

/** Vesktop.exe, where its installer put it; null if it isn't installed. */
export function vesktopExe() {
    const list = [process.env.VC_VESKTOP_EXE];
    if (WIN) {
        if (process.env.LOCALAPPDATA) list.push(join(process.env.LOCALAPPDATA, "Programs", "vesktop", "Vesktop.exe"));
        if (process.env.ProgramFiles) list.push(join(process.env.ProgramFiles, "Vesktop", "Vesktop.exe"));
    }
    const found = list.find(p => p && existsSync(p));
    if (found) return found;
    // Wherever else it was installed: its uninstall entry says.
    for (const m of uninstallEntries().matchAll(/^\s*(InstallLocation|DisplayIcon)\s+REG_\w+\s+(.+?)\s*$/gm)) {
        const value = m[2].replace(/^"|"$/g, "").replace(/,\d+$/, "");
        const exe = m[1] === "InstallLocation" ? join(value, "Vesktop.exe") : value;
        if (/vesktop\.exe$/i.test(exe) && existsSync(exe)) return exe;
    }
    return null;
}

/** Where Vesktop could be, for the log when it can't be found. */
export function vesktopWhereabouts() {
    const lines = [];
    for (const dir of [process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, "Programs"), process.env.ProgramFiles]) {
        if (!dir) continue;
        try { lines.push(`${dir}: ${readdirSync(dir).join(", ")}`); } catch { /* not there */ }
    }
    lines.push(`uninstall entries: ${uninstallEntries().trim().replace(/\s+/g, " ") || "none"}`);
    return lines.join("\n");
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

/** Starts Vesktop: exe, or the installed one. */
export function startVesktop(exe = vesktopExe()) {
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

/** Whether Vesktop (the one with this settings folder) loads Vencord from this folder. */
export function vesktopUses(dir, dataDir = vesktopDataDir()) {
    return samePath(readJson(stateFile(dataDir)).vencordDir, dir);
}

/*
 * The Vencord Location each Vesktop had before, for uninstalling: { [settings folder]:
 * location or null }. (Before 2.13.2 it held only the usual folder's, as { vencordDir }.)
 */
function readBackups() {
    const b = readJson(BACKUP_FILE);
    if ("vencordDir" in b && !b.byDataDir) return { [vesktopDataDir()]: b.vencordDir ?? null };
    return b.byDataDir ?? {};
}
const backupFor = (backups, dataDir) => Object.keys(backups).find(k => samePath(k, dataDir));

/** Points Vesktop's Vencord Location at dir, remembering the previous one for uninstalling. */
export function pointVesktopAt(dir, dataDir = vesktopDataDir()) {
    const state = readJson(stateFile(dataDir));
    if (samePath(state.vencordDir, dir)) return false;
    const backups = readBackups();
    if (!backupFor(backups, dataDir)) writeJson(BACKUP_FILE, { byDataDir: { ...backups, [dataDir]: state.vencordDir ?? null } });
    state.vencordDir = dir;
    writeJson(stateFile(dataDir), state);
    return true;
}

/** Switches the plugin on in Vencord's settings, keeping everything else. */
export function enablePlugin(dataDir = vesktopDataDir()) {
    const settings = readJson(vencordSettingsFile(dataDir));
    settings.plugins ??= {};
    if (settings.plugins[PLUGIN_NAME]?.enabled === true) return false;
    settings.plugins[PLUGIN_NAME] = { ...settings.plugins[PLUGIN_NAME], enabled: true };
    writeJson(vencordSettingsFile(dataDir), settings);
    return true;
}

/** Uninstalling: each Vesktop goes back to the Vencord it used before (its own, by default). */
export function restoreVesktop(dir, dataDirs = vesktopDataDirs([])) {
    const backups = readBackups();
    const all = [...dataDirs, ...Object.keys(backups)].filter((d, i, a) => a.findIndex(x => samePath(x, d)) === i);
    for (const dataDir of all) {
        const state = readJson(stateFile(dataDir));
        if (!samePath(state.vencordDir, dir)) continue;
        const key = backupFor(backups, dataDir);
        const previous = key ? backups[key] : null;
        if (previous && existsSync(previous)) state.vencordDir = previous;
        else delete state.vencordDir;
        writeJson(stateFile(dataDir), state);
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
export async function installVesktop({ log = () => { }, run = runInstaller, waitMs = 90_000 } = {}) {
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
        // Its installer can hand over to a second process and exit early: give it time.
        const end = Date.now() + waitMs;
        while (WIN && !vesktopExe() && Date.now() < end) await new Promise(r => setTimeout(r, 1000));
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
