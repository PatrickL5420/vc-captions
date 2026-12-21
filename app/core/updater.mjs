// Updates the installed app from GitHub releases.
//
// The installer lays the app out like this, so an update never has to replace
// files that are in use:
//
//   VoiceCaptions\
//     VoiceCaptions.cmd       launcher: runs the version named in current.txt
//     current.txt             e.g. 0.3.0
//     good.txt                the last version that started properly
//     bad.txt                 a version that failed to start (not offered again)
//     versions\0.3.0\         app files and node\node.exe
//
// An update unpacks the new version next to the old one, points current.txt at
// it, and restarts. If the new version fails to start, the launcher goes back to
// the one in good.txt. The previous version is kept for one update, then removed.
import { spawn } from "node:child_process";
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { createGunzip } from "node:zlib";

import { downloadVerified, writeFileAtomic } from "./fsutil.mjs";
import { LOG_FILE } from "./log.mjs";
import { APP_DIR } from "./paths.mjs";
import { untar } from "./untar.mjs";

const pkg = JSON.parse(readFileSync(join(APP_DIR, "package.json"), "utf8"));
export const VERSION = pkg.version;
const REPO = pkg.repository?.url?.match(/github\.com\/([^/]+\/[^/.]+)/)?.[1] ?? "PatrickL5420/vc-captions";
const API = process.env.VC_CAPTIONS_UPDATE_API ?? "https://api.github.com";
const TAG = /^app-v(\d+\.\d+\.\d+)$/;

export function compareVersions(a, b) {
    const pa = a.split(".").map(Number);
    const pb = b.split(".").map(Number);
    for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
    return 0;
}

/** The install folder, if this copy was installed with the installer. */
export function installRoot() {
    const versionsDir = dirname(APP_DIR);
    if (basename(versionsDir) !== "versions") return null;
    const root = dirname(versionsDir);
    return existsSync(join(root, "current.txt")) ? root : null;
}

export const canSelfUpdate = () => installRoot() !== null;

function readMarker(name) {
    const root = installRoot();
    try { return root ? readFileSync(join(root, name), "utf8").trim() : ""; } catch { return ""; }
}

/** Records that this version started properly, so the launcher can go back to it. */
export function markGood() {
    const root = installRoot();
    if (!root) return;
    if (readMarker("good.txt") !== VERSION) writeFileAtomic(join(root, "good.txt"), VERSION);
    if (readMarker("bad.txt") === VERSION) rmSync(join(root, "bad.txt"), { force: true });
}
/**
 * Installs the launcher (VoiceCaptions.cmd) that came with this version, if the install
 * folder has an older one. Updates made in the app replace the app files but not the
 * launcher, which only Setup writes; this brings rollback and background start to copies
 * that were updated from an earlier version.
 *
 * cmd.exe reads a batch file bit by bit while it runs, so the launcher must not be
 * rewritten while it's still waiting on this app. launcherRunning says it may be (the
 * app was started in the foreground, which only an old launcher does): then a hidden
 * helper waits for the launcher (this process's parent) to exit and copies the file then.
 *
 * Returns "current", "updated", "scheduled", or null when there's nothing to do.
 */
export function refreshLauncher({ launcherRunning = false, spawnHelper = spawnLauncherCopy } = {}) {
    const root = installRoot();
    const source = join(APP_DIR, "launcher", "VoiceCaptions.cmd");
    if (!root || !existsSync(source)) return null;
    const target = join(root, "VoiceCaptions.cmd");
    const wanted = readFileSync(source);
    if (existsSync(target) && readFileSync(target).equals(wanted)) return "current";
    if (launcherRunning) {
        spawnHelper(process.ppid, source, target);
        return "scheduled";
    }
    writeFileAtomic(target, wanted);
    return "updated";
}

/**
 * Installs VoiceCaptions.exe (starts the launcher without a console window) from this version
 * into the install folder if it's missing or different. Setup puts it there; this brings it to
 * copies updated in the app. If it's running it can't be replaced: tried again next start.
 * Returns "current", "updated", "busy", or null when there's nothing to do.
 */
export function refreshStarter() {
    const root = installRoot();
    const source = join(APP_DIR, "launcher", "VoiceCaptions.exe");
    if (!root || !existsSync(source)) return null;
    const target = join(root, "VoiceCaptions.exe");
    const wanted = readFileSync(source);
    if (existsSync(target) && readFileSync(target).equals(wanted)) return "current";
    try {
        writeFileAtomic(target, wanted);
        return "updated";
    } catch {
        return "busy";
    }
}

/**
 * Points the Start menu and desktop shortcuts that start VoiceCaptions.cmd (made by Setup
 * before 2.9.0, so they open a console window) at VoiceCaptions.exe. Runs once, when the
 * exe first arrives with an update made in the app.
 */
export function retargetShortcuts({ run = runHiddenPowerShell } = {}) {
    const root = installRoot();
    if (!root || !existsSync(join(root, "VoiceCaptions.exe"))) return false;
    const q = s => `'${s.replaceAll("'", "''")}'`;
    run(`$cmd = ${q(join(root, "VoiceCaptions.cmd"))}; $exe = ${q(join(root, "VoiceCaptions.exe"))}
$sh = New-Object -ComObject WScript.Shell
foreach ($dir in @([Environment]::GetFolderPath('Programs'), [Environment]::GetFolderPath('Desktop'))) {
    $path = Join-Path $dir 'VoiceCaptions.lnk'
    if (-not (Test-Path -LiteralPath $path)) { continue }
    $link = $sh.CreateShortcut($path)
    if ($link.TargetPath -ieq $cmd) { $link.TargetPath = $exe; $link.WindowStyle = 1; $link.Save() }
}`);
    return true;
}

function runHiddenPowerShell(script) {
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
    });
    child.on("error", () => { });
    child.unref();
}

/**
 * How to start the installed app without a window: VoiceCaptions.exe when it's there,
 * otherwise the launcher through a hidden cmd (told there's no window to keep open).
 */
export function hiddenStart(launcher, args = []) {
    const exe = join(dirname(launcher), "VoiceCaptions.exe");
    if (existsSync(exe)) return { file: exe, args, options: {} };
    return {
        file: "cmd.exe",
        args: ["/d", "/s", "/c", `""${launcher}"${args.map(a => ` "${a}"`).join("")}"`],
        options: { windowsVerbatimArguments: true, env: { ...process.env, VC_CAPTIONS_HIDDEN: "1" } },
    };
}

/** The helper that copies the launcher once the old one exits; also used by the tests. */
export const LAUNCHER_HELPER = `
const fs = require("node:fs");
const [pid, source, target, logFile] = process.argv.slice(1);
const log = m => { try { fs.appendFileSync(logFile, new Date().toISOString() + "  launcher helper: " + m + "\\n"); } catch { } };
const alive = () => { try { process.kill(Number(pid), 0); return true; } catch (e) { return e.code === "EPERM"; } };
const started = Date.now();
log("waiting for the old launcher (process " + pid + ") to close");
const timer = setInterval(() => {
    if (alive() && Date.now() - started < 7 * 24 * 3600e3) return;
    clearInterval(timer);
    try {
        fs.copyFileSync(source, target + ".tmp");
        fs.renameSync(target + ".tmp", target);
        log("updated the launcher");
    } catch (e) {
        log("failed: " + e.message);
    }
}, 1000);
`;

function spawnLauncherCopy(pid, source, target) {
    // Detached, or Windows ends it along with the app; the app's own Node runs it.
    const child = spawn(process.execPath, ["-e", LAUNCHER_HELPER, String(pid), source, target, LOG_FILE], {
        detached: true,
        windowsHide: true,
        stdio: "ignore",
    });
    child.on("error", () => { });
    child.unref();
}

export const releasesPage = () => `https://github.com/${REPO}/releases`;

/** Returns { current, latest, available, asset, page }. */
export async function checkForUpdate({ signal } = {}) {
    const res = await fetch(`${API}/repos/${REPO}/releases?per_page=30`, {
        signal,
        headers: { Accept: "application/vnd.github+json", "User-Agent": "VoiceCaptions-updater" },
    });
    if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`);
    let best = null;
    for (const r of await res.json()) {
        const m = TAG.exec(r.tag_name ?? "");
        if (!m || r.draft || r.prerelease) continue;
        if (!best || compareVersions(m[1], best.version) > 0) best = { version: m[1], release: r };
    }
    // A version that failed to start here isn't offered again; a newer fix is.
    const failed = !!best && readMarker("bad.txt") === best.version;
    const available = !!best && compareVersions(best.version, VERSION) > 0 && !failed;
    const name = `VoiceCaptions-update-v${best?.version}.tar.gz`;
    const asset = best?.release.assets?.find(a => a.name === name) ?? null;
    const sum = best?.release.assets?.find(a => a.name === `${name}.sha256`) ?? null;
    return {
        current: VERSION,
        latest: best?.version ?? VERSION,
        available,
        failed,
        // Without a checksum the app won't install it itself; Discord offers the download instead.
        asset: asset && sum ? { url: asset.browser_download_url, size: asset.size, sha256Url: sum.browser_download_url } : null,
        page: best?.release.html_url ?? releasesPage(),
        // Release notes can say "Requires plugin 1.0.0 or newer."; the app then waits for it.
        requiresPlugin: /requires (?:the )?(?:discord )?plugin v?(\d+\.\d+\.\d+)/i.exec(best?.release.body ?? "")?.[1] ?? null,
    };
}

/** Downloads and unpacks an update next to the running version. */
export async function installUpdate(info, { onProgress, signal } = {}) {
    const root = installRoot();
    if (!root) throw new Error("This copy wasn't installed with the installer, so it can't update itself.");
    if (!info?.asset?.sha256Url) throw new Error("This release has no update file.");

    const sumRes = await fetch(info.asset.sha256Url, { signal, headers: { "User-Agent": "VoiceCaptions-updater" } });
    if (!sumRes.ok) throw new Error(`Couldn't get the update's checksum: HTTP ${sumRes.status}`);
    const expected = (await sumRes.text()).trim().split(/\s+/)[0];
    if (!/^[0-9a-f]{64}$/i.test(expected)) throw new Error("The update's checksum file is invalid.");

    const versions = join(root, "versions");
    const dest = join(versions, info.latest);
    const staging = `${dest}.partial`;
    const archive = `${staging}.tar.gz`;
    rmSync(staging, { recursive: true, force: true });
    mkdirSync(staging, { recursive: true });
    try {
        const res = await fetch(info.asset.url, { signal, headers: { "User-Agent": "VoiceCaptions-updater" } });
        if (!res.ok) throw new Error(`Download failed: HTTP ${res.status}`);
        const total = Number(res.headers.get("content-length")) || info.asset.size || 0;
        let received = 0;
        let last = 0;
        await downloadVerified(res, archive, expected, {
            what: "update",
            signal,
            onData(n) {
                received += n;
                if (Date.now() - last > 200) {
                    last = Date.now();
                    onProgress?.({ received, total });
                }
            },
        });
        await pipeline(createReadStream(archive), createGunzip(), untar(staging), { signal });
        if (!existsSync(join(staging, "app.mjs")) || !existsSync(join(staging, "node", "node.exe"))) {
            throw new Error("The update file is incomplete.");
        }
        rmSync(dest, { recursive: true, force: true });
        renameSync(staging, dest);
    } finally {
        rmSync(staging, { recursive: true, force: true });
        rmSync(archive, { force: true });
    }

    writeFileAtomic(join(root, "current.txt"), info.latest);
    onProgress?.({ received: 1, total: 1 });
}

/** Removes versions older than the one before the running version. */
export function cleanOldVersions() {
    const root = installRoot();
    if (!root) return;
    const versionsDir = join(root, "versions");
    // Keep the running version and the last one known to work.
    const keep = new Set([basename(APP_DIR), readMarker("good.txt")]);
    const others = readdirSync(versionsDir)
        .filter(v => /^\d+\.\d+\.\d+$/.test(v) && !keep.has(v) && compareVersions(v, VERSION) < 0)
        .sort(compareVersions);
    const previous = others.pop();
    if (previous) keep.add(previous);
    for (const v of readdirSync(versionsDir)) {
        if (keep.has(v)) continue;
        if (/^\d+\.\d+\.\d+(\.partial)?$/.test(v) && (v.endsWith(".partial") || compareVersions(v, VERSION) < 0)) {
            rmSync(join(versionsDir, v), { recursive: true, force: true });
        }
    }
}

export function launcherPath() {
    const root = installRoot();
    return root ? join(root, "VoiceCaptions.cmd") : null;
}
