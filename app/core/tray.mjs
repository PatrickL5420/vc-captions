// Tray icon on Windows (notification area), drawn by a small PowerShell script so
// the app needs no native modules. Click: Captions on/off, the sessions and log folders, Quit.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

import { APP_DIR } from "./paths.mjs";

/**
 * Starts the tray icon. handlers: { toggle(), logs(), sessions(), quit() }.
 * Returns { update({ captions, tip }), notify({ title, text }, onClick?), close(), exited },
 * or null where there's no tray.
 * exited resolves with the exit code once the icon is gone.
 */
export function startTray(handlers, { log = () => { } } = {}) {
    if (process.platform !== "win32") return null;
    const iconPath = join(APP_DIR, "assets", "VoiceCaptions.ico");
    const script = `$ProgressPreference = 'SilentlyContinue'\n$IconPath = '${iconPath.replace(/'/g, "''")}'\n${readFileSync(join(APP_DIR, "core", "tray.ps1"), "utf8")}`;
    // -EncodedCommand isn't subject to the script execution policy, unlike a .ps1 file.
    const encoded = Buffer.from(script, "utf16le").toString("base64");
    const ps = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-WindowStyle", "Hidden", "-EncodedCommand", encoded], {
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
    });
    let alive = true;
    let resolveExit;
    const exited = new Promise(r => { resolveExit = r; });
    ps.on("error", e => { alive = false; log(`Tray icon unavailable: ${e.message}`); resolveExit(-1); });
    ps.on("exit", code => {
        alive = false;
        if (code) log(`Tray icon closed (${code})`);
        resolveExit(code);
    });
    ps.stdin.on("error", () => { });
    let errors = "";
    ps.stderr.on("data", d => { errors += d; });
    ps.stderr.on("end", () => {
        const text = errors.trim();
        // With stderr redirected, PowerShell reports progress ("preparing modules") as
        // CLIXML; only error records in it are worth logging.
        if (text.startsWith("#< CLIXML")) {
            const msgs = [...text.matchAll(/<S S="Error">([^<]*)<\/S>/g)].map(m => m[1].replace(/_x000D__x000A_/g, " ").trim()).filter(Boolean);
            if (msgs.length) log(`Tray icon: ${msgs.join(" ")}`);
        } else if (text) {
            log(`Tray icon: ${text.split("\n")[0]}`);
        }
    });
    createInterface({ input: ps.stdout }).on("line", line => {
        const cmd = line.trim();
        if (cmd === "toggle") handlers.toggle();
        else if (cmd === "logs") handlers.logs?.();
        else if (cmd === "sessions") handlers.sessions?.();
        else if (cmd === "quit") handlers.quit();
        else if (cmd === "balloon") onBalloonClick?.();
    });
    let last = "";
    let onBalloonClick = null;
    return {
        exited,
        /** A Windows notification from the tray icon; onClick runs if it's clicked. */
        notify({ title, text }, onClick = null) {
            if (!alive) return;
            onBalloonClick = onClick;
            ps.stdin.write(`${JSON.stringify({ balloon: { title, text } })}\n`);
        },
        update(state) {
            const line = JSON.stringify(state);
            if (!alive || line === last) return;
            last = line;
            ps.stdin.write(`${line}\n`);
        },
        close() {
            if (alive) ps.stdin.end();
        },
    };
}
