#!/usr/bin/env node
// VoiceCaptions: serves the app page locally and opens it in your browser.
//
//   --gui-port 7316   port for the app page
//   --no-open         don't open the browser
//   --detach          start in the background (with a tray icon on Windows), wait
//                     until it's up, then exit. The installed launcher uses this.
//                     Exit code 0: running; 1: it failed to start; 2: it can't start
//                     for a reason that going back to an older version won't fix.
//
// Exit codes when running normally: 1 for a crash, 2 for "can't start here"
// (e.g. the port belongs to another program).
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { WebSocketServer } from "ws";

import { writeFileAtomic } from "./core/fsutil.mjs";
import { LOG_DIR, writeLogFile } from "./core/log.mjs";
import { pluginToken } from "./core/token.mjs";
import { downloadModel, EXTRAS, isInstalled, modelDir, MODELS, PARAKEET, PUNCTUATION, removeModel } from "./core/models.mjs";
import { APP_DIR, DATA_DIR, migrateOldData, SESSIONS_DIR } from "./core/paths.mjs";
import { Recorder } from "./core/recorder.mjs";
import { CaptionService } from "./core/service.mjs";
import { DEFAULTS, loadSettings, saveSettings } from "./core/settings.mjs";
import { startTray } from "./core/tray.mjs";
import { canSelfUpdate, checkForUpdate, cleanOldVersions, compareVersions, installUpdate, launcherPath, markGood, refreshLauncher, releasesPage, VERSION } from "./core/updater.mjs";

const { values: args } = parseArgs({
    options: {
        "gui-port": { type: "string", default: "7316" },
        "no-open": { type: "boolean", default: false },
        detach: { type: "boolean", default: false },
        background: { type: "boolean", default: false },
    },
});
const guiPort = Number(args["gui-port"]);
const appUrl = `http://127.0.0.1:${guiPort}/`;

async function alreadyRunning() {
    try {
        const res = await fetch(`${appUrl}health`, { signal: AbortSignal.timeout(1500) });
        return (await res.json()).app === "vc-captions";
    } catch {
        return false;
    }
}

if (args.detach && !args.background) await runDetached();

/** Starts the app as a hidden background process and reports whether it came up. */
async function runDetached() {
    if (await alreadyRunning()) {
        if (!args["no-open"]) openPath(appUrl);
        process.exit(0);
    }
    const rest = process.argv.slice(2).filter(a => a !== "--detach");
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "--background", ...rest], {
        detached: true,
        stdio: "ignore",
        windowsHide: true,
    });
    let exitCode = null;
    child.on("exit", code => { exitCode = code ?? 1; });
    child.unref();
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
        if (exitCode !== null) process.exit(exitCode === 2 ? 2 : 1);
        if (await alreadyRunning()) process.exit(0);
        await new Promise(r => setTimeout(r, 300));
    }
    child.kill();
    process.exit(1);
}

const migrated = migrateOldData();
let settings = loadSettings();
const service = new CaptionService();
service.token = pluginToken();
service.appVersion = VERSION;
const recorder = new Recorder(service, SESSIONS_DIR, {
    enabled: () => settings.saveSessions,
    engineName: () => service.engine?.name ?? null,
});
const downloads = new Map(); // model id -> { received, total, controller, error }
const clients = new Set();
const recentLog = [];
let update = { checking: false, info: null, error: "", installing: null, ready: false };

// Discord plugins that connected with the app's token (plugin 0.6+): they get the same
// announcements as the page, wrapped as { type: "app", msg }. Not captions or levels:
// the plugin has its own caption channel.
const pluginClients = new Map(); // id -> send
const PLUGIN_PUSH = new Set(["settings", "models", "update", "state", "session", "log"]);

function broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(data);
    if (PLUGIN_PUSH.has(msg.type)) for (const send of pluginClients.values()) send({ type: "app", msg });
}

/** Everything the plugin's screens need, in one answer. */
function appSnapshot() {
    return {
        version: VERSION,
        state: service.snapshot(),
        settings: publicSettings(),
        models: modelsState(),
        session: recorder.current(),
        sessions: recorder.store.list(),
        update: updateState(),
        log: recentLog.slice(-100),
        dataDir: DATA_DIR,
    };
}

// The newest plugin seen, so an update that needs a newer plugin can wait for it.
// "0.0.0" means a plugin from before 0.6, which doesn't say its version.
const PLUGIN_VERSION_FILE = join(DATA_DIR, "plugin-version.txt");
let pluginVersion = (() => { try { return readFileSync(PLUGIN_VERSION_FILE, "utf8").trim() || null; } catch { return null; } })();
function notePluginVersion(v) {
    if (v === pluginVersion) return;
    pluginVersion = v;
    try { writeFileAtomic(PLUGIN_VERSION_FILE, v); } catch { /* not important */ }
    broadcast({ type: "update", update: updateState() });
}

/** Requests from the plugin (with the token). Returns the answer, or throws. */
async function handlePluginRequest(request) {
    // The request's own id is separate from its arguments (which can have an id too).
    const msg = { ...(request.args && typeof request.args === "object" ? request.args : {}), cmd: String(request.cmd ?? "") };
    switch (msg.cmd) {
        case "state": return appSnapshot();
        case "save": await handleCommand(null, msg); return publicSettings();
        case "list-sessions": return recorder.store.list({ refresh: true });
        case "load-session": {
            const live = recorder.current();
            const meta = live?.id === msg.id ? live : recorder.store.list().find(x => x.id === msg.id);
            if (!meta) throw new Error("That session isn't there any more.");
            return { meta, lines: recorder.store.read(msg.id) };
        }
        case "search": return (await recorder.store.search(String(msg.query ?? ""))) ?? null;
        case "check-update": await checkUpdate(); return updateState();
        case "open-logs": mkdirSync(LOG_DIR, { recursive: true }); openPath(LOG_DIR); return true;
        // These report back through announcements (download progress, update progress).
        case "start": case "stop": case "download": case "cancel": case "remove":
        case "open-session": case "open-data": case "install-update": case "restart": case "open-releases":
            void handleCommand(null, msg).catch(e => log(`Error: ${e.message}`));
            return true;
        default: throw new Error(`Unknown request: ${msg.cmd}`);
    }
}

service.on("plugin-authed", ({ id, send }) => pluginClients.set(id, send));
service.on("plugin-closed", id => pluginClients.delete(id));
service.on("plugin-version", notePluginVersion);
service.on("plugin-request", ({ msg, reply }) => {
    handlePluginRequest(msg).then(result => reply(true, result), e => reply(false, e.message));
});

function log(message) {
    const line = `${new Date().toLocaleTimeString()}  ${message}`;
    recentLog.push(line);
    if (recentLog.length > 300) recentLog.shift();
    if (!args.background) console.log(line);
    writeLogFile(message);
    broadcast({ type: "log", line });
}

process.on("uncaughtException", e => {
    log(`Crashed: ${e.stack ?? e.message}`);
    process.exit(1);
});

let tray = null;
function updateTray() {
    if (!tray) return;
    const s = service.state;
    const d = service.discord();
    const captions = { running: "Captions on", starting: "Starting captions", error: "Captions stopped", stopped: "Captions off" }[s] ?? s;
    const where = !d.connected ? "Discord not open" : d.channel ? d.channel.name : "Not in a call";
    tray.update({ captions: s === "running", tip: `VoiceCaptions: ${captions} · ${where}` });
}

function publicSettings() {
    const { deepgramKey, ...rest } = settings;
    return { ...rest, hasKey: !!deepgramKey, keyHint: deepgramKey ? deepgramKey.slice(-4) : "" };
}

/** Speech models first, then the extras (kind tells them apart). */
function modelsState() {
    return [...MODELS, ...EXTRAS].map(m => {
        const d = downloads.get(m.id);
        return {
            id: m.id,
            kind: m.kind ?? "speech",
            name: m.name,
            description: m.description ?? "",
            downloadMB: m.downloadMB,
            installed: isInstalled(m.id),
            download: d ? { received: d.received, total: d.total, unpacking: !!d.unpacking, error: d.error ?? "" } : null,
        };
    });
}

/** The plugin version an available update needs, if the plugin seen here is older. */
function needsPlugin() {
    const required = update.info?.available ? update.info.requiresPlugin : null;
    if (!required || !pluginVersion) return null;
    return compareVersions(pluginVersion, required) < 0 ? required : null;
}

function updateState() {
    const { checking, info, error, installing, ready } = update;
    return { checking, info, error, installing, ready, canSelfUpdate: canSelfUpdate(), page: info?.page ?? releasesPage(), needsPlugin: needsPlugin() };
}

service.on("log", log);
service.on("state", state => { broadcast({ type: "state", state }); updateTray(); });
service.on("discord", d => { broadcast({ type: "discord", discord: d }); updateTray(); });
service.on("caption", c => broadcast({ type: "caption", ...c }));
service.on("level", l => broadcast({ type: "level", ...l }));
service.on("speaker-left", s => broadcast({ type: "speaker-left", ...s }));
service.on("captions-request", on => {
    if (on) void startCaptions();
    else if (!on && service.engine) void service.stopEngine();
});
recorder.on("session", s => {
    if (s) log(`Recording session: ${s.title}`);
    broadcast({ type: "session", session: s, sessions: recorder.store.list() });
});
recorder.on("line", l => broadcast({ type: "line", line: l }));
recorder.on("error", e => log(`Couldn't save session: ${e.message}`));

/** Returns a problem to show, or null if captions can start. */
function startProblem() {
    if (settings.engine === "deepgram") return settings.deepgramKey ? null : "Add a Deepgram API key.";
    return isInstalled(settings.model) ? null : "Download a speech model.";
}

async function startCaptions() {
    if (service.state === "running" || service.state === "starting") return;
    const problem = startProblem();
    if (problem) {
        service.setState("error", problem);
        return;
    }
    try {
        await service.startEngine({
            engine: settings.engine,
            deepgramKey: settings.deepgramKey,
            language: settings.language,
            modelDir: modelDir(settings.model),
            punctuationDir: punctuationDir(),
            refineDir: refineDir(),
        });
    } catch (e) {
        log(`Couldn't start captions: ${e.message}`);
    }
}

function punctuationDir() {
    return settings.punctuation && isInstalled(PUNCTUATION.id) ? modelDir(PUNCTUATION.id) : null;
}

function refineDir() {
    return settings.accurateFinals && isInstalled(PARAKEET.id) ? modelDir(PARAKEET.id) : null;
}

/** Applies the punctuation and accurate-finals settings: downloads what's missing and switches them live. */
function applyExtras({ refine = true } = {}) {
    if (settings.engine !== "local") return;
    const haveSpeech = MODELS.some(m => isInstalled(m.id));
    if (settings.punctuation && !isInstalled(PUNCTUATION.id) && haveSpeech) void startDownload(PUNCTUATION.id);
    if (settings.accurateFinals && !isInstalled(PARAKEET.id) && haveSpeech) void startDownload(PARAKEET.id);
    service.engine?.setPunctuation?.(punctuationDir());
    // Loading Parakeet takes a few seconds, so only restart it when its setting changed.
    if (refine) service.engine?.setRefine?.(refineDir());
}

async function startDownload(id) {
    if (downloads.has(id) && !downloads.get(id).error) return;
    const controller = new AbortController();
    const entry = { received: 0, total: 0, controller };
    downloads.set(id, entry);
    broadcast({ type: "models", models: modelsState() });
    try {
        await downloadModel(id, {
            signal: controller.signal,
            onProgress: p => {
                entry.received = p.received;
                entry.total = p.total;
                entry.unpacking = !!p.unpacking;
                broadcast({ type: "models", models: modelsState() });
            },
        });
        downloads.delete(id);
        const extra = EXTRAS.find(x => x.id === id);
        if (extra) {
            log(`Downloaded: ${extra.name}`);
        } else {
            log(`Downloaded model: ${MODELS.find(m => m.id === id).name}`);
            if (!isInstalled(settings.model)) settings = { ...DEFAULTS, ...saveSettings({ ...settings, model: id }) };
            broadcast({ type: "settings", settings: publicSettings() });
        }
        applyExtras({ refine: id === PARAKEET.id });
    } catch (e) {
        if (controller.signal.aborted) downloads.delete(id);
        else {
            entry.error = e.message;
            log(`Model download failed: ${e.message}`);
        }
    }
    broadcast({ type: "models", models: modelsState() });
}

async function checkUpdate() {
    if (update.checking) return;
    update.checking = true;
    broadcast({ type: "update", update: updateState() });
    try {
        update.info = await checkForUpdate();
        update.error = "";
        if (update.info.available) log(`Version ${update.info.latest} is available`);
    } catch (e) {
        update.error = e.message;
    }
    update.checking = false;
    broadcast({ type: "update", update: updateState() });
}

async function runUpdate() {
    if (!update.info?.available || update.installing) return;
    const plugin = needsPlugin();
    if (plugin) {
        update.error = `This update needs the Discord plugin ${plugin} or newer. Update the plugin first.`;
        broadcast({ type: "update", update: updateState() });
        return;
    }
    update.installing = { received: 0, total: update.info.asset?.size ?? 0 };
    update.error = "";
    broadcast({ type: "update", update: updateState() });
    try {
        await installUpdate(update.info, {
            onProgress: p => {
                update.installing = p;
                broadcast({ type: "update", update: updateState() });
            },
        });
        update.ready = true;
        log(`Version ${update.info.latest} is ready. Restart to use it.`);
    } catch (e) {
        update.error = e.message;
        log(`Update failed: ${e.message}`);
    }
    update.installing = null;
    broadcast({ type: "update", update: updateState() });
}

function openPath(target) {
    const [cmd, cmdArgs] = process.platform === "win32" ? ["cmd", ["/c", "start", "", target]]
        : process.platform === "darwin" ? ["open", [target]] : ["xdg-open", [target]];
    spawn(cmd, cmdArgs, { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => { }).unref();
}

async function shutdown(code = 0) {
    tray?.close();
    for (const d of downloads.values()) d.controller.abort();
    recorder.close();
    await service.stop();
    for (const ws of clients) ws.terminate();
    http.closeAllConnections();
    await new Promise(r => http.close(() => r()));
    process.exit(code);
}

async function restart() {
    const launcher = launcherPath();
    if (!launcher) return;
    log("Restarting");
    tray?.close();
    for (const d of downloads.values()) d.controller.abort();
    recorder.close();
    await service.stop();
    for (const ws of clients) ws.terminate();
    http.closeAllConnections();
    await new Promise(r => http.close(() => r()));
    // The page reconnects to the new version by itself, so don't open another tab.
    spawn("cmd", ["/c", "start", "", "/min", launcher, "--no-open"], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    setTimeout(() => process.exit(0), 300);
}

function sendTo(ws, msg) {
    if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

async function handleCommand(ws, msg) {
    switch (msg.cmd) {
        case "save": {
            const changes = msg.settings ?? {};
            const next = { ...settings, ...changes };
            if (!changes.deepgramKey) next.deepgramKey = msg.clearKey ? "" : settings.deepgramKey;
            const oldPort = settings.port;
            const old = { punctuation: settings.punctuation, accurateFinals: settings.accurateFinals };
            settings = { ...DEFAULTS, ...saveSettings(next) };
            broadcast({ type: "settings", settings: publicSettings() });
            const refineChanged = settings.accurateFinals !== old.accurateFinals;
            if (settings.punctuation !== old.punctuation || refineChanged || "engine" in changes) applyExtras({ refine: refineChanged });
            if (Number(settings.port) !== Number(oldPort)) {
                try { await service.listen(Number(settings.port)); } catch (e) { log(e.message); }
            }
            break;
        }
        case "start": await startCaptions(); break;
        case "stop": await service.stopEngine(); break;
        case "download": void startDownload(msg.id); break;
        case "cancel": downloads.get(msg.id)?.controller.abort(); break;
        case "remove":
            if (service.engine && settings.engine === "local" && settings.model === msg.id) await service.stopEngine();
            removeModel(msg.id);
            broadcast({ type: "models", models: modelsState() });
            break;
        case "test-end": service.endTest(); break;
        case "list-sessions":
            sendTo(ws, { type: "sessions", sessions: recorder.store.list({ refresh: true }) });
            break;
        case "load-session": {
            const live = recorder.current();
            const meta = live?.id === msg.id ? live : recorder.store.list().find(s => s.id === msg.id);
            if (meta) sendTo(ws, { type: "session-lines", id: msg.id, meta, lines: recorder.store.read(msg.id), focus: msg.focus ?? null });
            break;
        }
        case "search": {
            const hits = await recorder.store.search(msg.query);
            if (hits) sendTo(ws, { type: "search-results", query: msg.query, hits });
            break;
        }
        case "open-session": {
            const dir = msg.id ? recorder.store.dirFor(msg.id) : SESSIONS_DIR;
            mkdirSync(dir, { recursive: true });
            openPath(dir);
            break;
        }
        case "open-data": openPath(DATA_DIR); break;
        case "check-update": await checkUpdate(); break;
        case "install-update": await runUpdate(); break;
        case "restart": await restart(); break;
        case "open-releases": openPath(update.info?.page ?? releasesPage()); break;
    }
}

// Only this app's own page may connect. This stops other websites from talking
// to it, including through DNS-rebinding tricks.
const allowedHosts = new Set([`127.0.0.1:${guiPort}`, `localhost:${guiPort}`]);
const allowedOrigins = new Set([...allowedHosts].map(h => `http://${h}`));

const http = createServer((req, res) => {
    if (!allowedHosts.has(req.headers.host ?? "")) {
        res.writeHead(403).end();
        return;
    }
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(readFileSync(join(APP_DIR, "ui", "index.html")));
    } else if (req.method === "GET" && path === "/favicon.ico") {
        res.writeHead(200, { "Content-Type": "image/x-icon", "Cache-Control": "max-age=86400" });
        res.end(readFileSync(join(APP_DIR, "assets", "VoiceCaptions.ico")));
    } else if (req.method === "GET" && path === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ app: "vc-captions", version: VERSION }));
    } else {
        res.writeHead(404).end("Not found");
    }
});

const wss = new WebSocketServer({
    server: http,
    path: "/ws",
    verifyClient: ({ origin, req }) => allowedOrigins.has(origin) && allowedHosts.has(req.headers.host ?? ""),
});

wss.on("connection", ws => {
    clients.add(ws);
    const current = recorder.current();
    sendTo(ws, {
        type: "hello",
        version: VERSION,
        state: service.snapshot(),
        discord: service.discord(),
        settings: publicSettings(),
        models: modelsState(),
        session: current,
        sessionLines: current ? recorder.store.read(current.id) : [],
        sessions: recorder.store.list(),
        update: updateState(),
        log: recentLog,
    });
    ws.on("message", (data, isBinary) => {
        if (isBinary) {
            service.feedTest(Buffer.from(data));
            return;
        }
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        handleCommand(ws, msg).catch(e => log(`Error: ${e.message}`));
    });
    ws.on("close", () => clients.delete(ws));
});

http.on("error", async e => {
    if (e.code === "EADDRINUSE") {
        // Probably already running: show the existing window instead.
        try {
            const res = await fetch(`${appUrl}health`);
            if ((await res.json()).app === "vc-captions") {
                console.log(`VoiceCaptions is already running at ${appUrl}`);
                if (!args["no-open"]) openPath(appUrl);
                process.exit(0);
            }
        } catch { /* something else owns the port */ }
        const message = `Port ${guiPort} is in use by another program. Start with --gui-port <number> to use a different one.`;
        console.error(message);
        writeLogFile(message);
        process.exit(2);
    }
    console.error(e.message);
    writeLogFile(e.message);
    process.exit(1);
});

http.listen(guiPort, "127.0.0.1", async () => {
    console.log(`VoiceCaptions ${VERSION} is running at ${appUrl}`);
    if (!args.background) console.log("Keep this window open while you use captions. Close it to quit.");
    writeLogFile(`VoiceCaptions ${VERSION} started at ${appUrl}`);
    if (args.background) {
        tray = startTray({
            open: () => openPath(appUrl),
            toggle: () => void (service.engine ? service.stopEngine() : startCaptions()),
            quit: () => void shutdown(),
        }, { log });
        updateTray();
    }
    // Still up after 15 s: this version works, so the launcher can come back to it.
    setTimeout(() => {
        try { markGood(); } catch (e) { log(`Couldn't record a working version: ${e.message}`); }
        try {
            // Only the background mode comes from the new launcher, which has exited by now.
            const done = refreshLauncher({ launcherRunning: !args.background });
            if (done === "updated") log("Updated the launcher");
            else if (done === "scheduled") log("The launcher will be updated when VoiceCaptions closes");
        } catch (e) { log(`Couldn't update the launcher: ${e.message}`); }
    }, 15_000).unref();
    if (migrated.length) log(`Moved ${migrated.join(", ")} to ${DATA_DIR}`);
    const recovered = recorder.store.recover();
    if (recovered) log(`Closed ${recovered} session(s) left open by an earlier crash`);
    try { cleanOldVersions(); } catch (e) { log(`Couldn't remove old versions: ${e.message}`); }
    if (!args["no-open"]) openPath(appUrl);
    try {
        await service.listen(Number(settings.port) || DEFAULTS.port);
    } catch (e) {
        log(e.message);
    }
    applyExtras({ refine: false }); // fetches extras that are on but missing
    if (settings.autoStart && !startProblem()) await startCaptions();
    if (settings.checkUpdates) {
        void checkUpdate();
        setInterval(() => void checkUpdate(), 6 * 60 * 60 * 1000).unref();
    }
});

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
