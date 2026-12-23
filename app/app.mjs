#!/usr/bin/env node
// VoiceCaptions: the speech-recognition app behind the Discord plugin. It has no window:
// its settings, history and live transcript are in Discord (plugin 0.6+), and on
// Windows it shows a tray icon.
//
//   --gui-port 7316   local status port: only /health, so a second start can tell this
//                     app is already running (the name is kept for older launchers)
//   --no-open         accepted and ignored (older launchers and plugins pass it)
//   --detach          start in the background (with a tray icon on Windows), wait
//                     until it's up, then exit. The installed launcher uses this.
//                     Exit code 0: running; 1: it failed to start; 2: it can't start
//                     for a reason that going back to an older version won't fix.
//
// Exit codes when running normally: 1 for a crash, 2 for "can't start here"
// (e.g. the port belongs to another program).
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { writeFileAtomic } from "./core/fsutil.mjs";
import { LOG_DIR, writeLogFile } from "./core/log.mjs";
import { pluginToken } from "./core/token.mjs";
import { downloadModel, EXTRAS, isInstalled, modelDir, MODELS, PARAKEET, PUNCTUATION, removeModel } from "./core/models.mjs";
import { APP_DIR, DATA_DIR, migrateOldData, SESSIONS_DIR, SETTINGS_FILE } from "./core/paths.mjs";
import { Recorder } from "./core/recorder.mjs";
import { CaptionService } from "./core/service.mjs";
import { oggOpus } from "./core/ogg.mjs";
import { PROVIDERS, recap } from "./core/recap.mjs";
import { PRESENCE_TEXT } from "./core/sessions.mjs";
import { DEFAULTS, loadSettings, saveSettings } from "./core/settings.mjs";
import { startTray } from "./core/tray.mjs";
import { canSelfUpdate, checkForUpdate, cleanOldVersions, compareVersions, hiddenStart, installRoot, installUpdate, launcherPath, markGood, refreshLauncher, refreshStarter, releasesPage, retargetShortcuts, VERSION } from "./core/updater.mjs";
import { dataDirForExe, runningVesktops, syncVencord, vencordVersion, vesktopUses } from "./core/vesktop.mjs";

const { values: args } = parseArgs({
    options: {
        "gui-port": { type: "string", default: "7316" },
        "no-open": { type: "boolean", default: false },
        detach: { type: "boolean", default: false },
        background: { type: "boolean", default: false },
    },
});
const statusPort = Number(args["gui-port"]);
const healthUrl = `http://127.0.0.1:${statusPort}/health`;

async function alreadyRunning() {
    try {
        const res = await fetch(healthUrl, { signal: AbortSignal.timeout(1500) });
        return (await res.json()).app === "vc-captions";
    } catch {
        return false;
    }
}

if (args.detach && !args.background) await runDetached();

/** Starts the app as a hidden background process and reports whether it came up. */
async function runDetached() {
    if (await alreadyRunning()) process.exit(0);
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
// No settings file yet: the first start after installing, so say where the settings are.
const firstRun = !existsSync(SETTINGS_FILE);
let settings = loadSettings();
const service = new CaptionService();
service.token = pluginToken();
service.appVersion = VERSION;

// The plugin build the app ships, in the fixed folder Vesktop loads Vencord from
// (<install folder>\vencord, set up by the installer). Kept at this app's version, so an
// update (or a rollback) brings the matching plugin; Vesktop picks it up when it restarts.
const pluginDir = (() => { const root = installRoot(); return root ? join(root, "vencord") : null; })();
function pluginBuild() {
    if (!pluginDir) return { pluginBuild: null, managed: false };
    let managed = false;
    try { managed = vesktopUses(pluginDir); } catch { /* not set up */ }
    return { pluginBuild: vencordVersion(pluginDir), managed };
}
service.helloExtra = pluginBuild;
const recorder = new Recorder(service, SESSIONS_DIR, {
    enabled: () => settings.saveSessions,
    recordAudio: () => settings.recordAudio === true,
    engineName: () => service.engine?.name ?? null,
});
const downloads = new Map(); // model id -> { received, total, controller, error }
const recentLog = [];
let update = { checking: false, info: null, error: "", installing: null, ready: false };

// Discord plugins that connected with the app's token (plugin 0.6+) get the app's
// announcements, wrapped as { type: "app", msg }. Not captions: the plugin has its own
// caption channel.
const pluginClients = new Map(); // id -> send
const PLUGIN_PUSH = new Set(["settings", "models", "update", "state", "session", "log"]);

function broadcast(msg) {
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
let toldOldPlugin = false;
function notePluginVersion(v) {
    // A plugin from before 0.6 has no settings screens, and this app has no page any more.
    if (v === "0.0.0" && !toldOldPlugin) {
        toldOldPlugin = true;
        log("The Discord plugin is older than 0.6: update it to change settings or see history");
        tray?.notify({
            title: "Update the VoiceCaptions plugin",
            text: "Captions work, but VoiceCaptions' settings and history are now in Discord and need plugin 0.6 or newer. Click for the download.",
        }, () => openPath(releasesPage()));
    }
    if (v !== "0.0.0") void checkStalePlugin(v);
    if (v === pluginVersion) return;
    pluginVersion = v;
    try { writeFileAtomic(PLUGIN_VERSION_FILE, v); } catch { /* not important */ }
    broadcast({ type: "update", update: updateState() });
}

/**
 * Discord connected with an older plugin than this app has. Just after an update that's
 * expected until Discord restarts, as long as Vesktop loads the app's copy. If the Vesktop in
 * use loads another folder (set up by hand, or a portable or second Vesktop), the app's copy
 * never gets used: say so, and fix it on a click. Once per plugin version.
 */
const toldStale = new Set();
async function checkStalePlugin(v) {
    if (!pluginDir || process.platform !== "win32" || toldStale.has(v) || compareVersions(v, VERSION) >= 0) return;
    if (vencordVersion(pluginDir) !== VERSION) return;
    toldStale.add(v);
    await new Promise(r => setTimeout(r, 3000));
    const running = runningVesktops();
    const usesOurs = running.length ? running.every(exe => vesktopUses(pluginDir, dataDirForExe(exe))) : vesktopUses(pluginDir);
    if (usesOurs) return;
    log(`Discord is running plugin ${v}, not ${VERSION}: the Vesktop in use (${running.join(", ") || "unknown"}) loads Vencord from somewhere else`);
    tray?.notify({
        title: "Discord is using an old VoiceCaptions plugin",
        text: `It's version ${v}; VoiceCaptions has ${VERSION}. Click to switch Discord to it (Discord restarts).`,
    }, adoptVesktop);
}

/** Points the Vesktop in use (and any other) at the app's plugin, closing and restarting it. */
function adoptVesktop() {
    spawn(process.execPath, [join(APP_DIR, "setup.mjs"), "--root", dirname(pluginDir)], { detached: true, stdio: "ignore", windowsHide: true }).unref();
    log("Setting Vesktop up to load the plugin from VoiceCaptions");
}

const str = (v, max) => String(v ?? "").slice(0, max);
const snowflake = v => /^\d{1,20}$/.test(String(v ?? "")) ? String(v) : null;

/** Recap: a few bullet points about lines the plugin sends ({ lines: [{ t, name, text, channel? }] }). */
async function runRecap(msg) {
    if (!Array.isArray(msg.lines)) throw new Error("Bad recap request");
    const sent = []; // index in msg.lines of each line sent
    const lines = [];
    msg.lines.forEach((l, i) => {
        if (i >= 2000) return;
        const t = Number.isFinite(l?.t) ? l.t : Date.now();
        // A note: an event sent for context (someone joined or left, a stream, captions off).
        const note = typeof l?.note === "string" ? str(l.note, 200).trim() : "";
        if (note) { sent.push(i); lines.push({ t, note }); return; }
        const text = str(l?.text, 4000);
        if (!text.trim()) return;
        sent.push(i);
        lines.push({ t, name: str(l?.name, 100) || "Someone", text, channel: l?.channel ? str(l.channel, 100) : null });
    });
    const started = Date.now();
    const provider = PROVIDERS[settings.recapProvider] ? settings.recapProvider : "groq";
    const style = msg.style === "detailed" ? "detailed" : "brief";
    // Continue: the points written so far, as context.
    const before = Array.isArray(msg.before) ? msg.before.slice(-40).map(p => str(p, 500)) : [];
    const out = await recap(lines, { provider, style, before, key: settings[`${provider}Key`], onNote: log });
    log(`Recap of ${lines.length} lines by ${PROVIDERS[provider]?.name ?? provider} ${out.model} in ${((Date.now() - started) / 1000).toFixed(1)} s`);
    // The bullets' line numbers point into what was sent: give them back as the plugin's
    // indexes. next: where to carry on from (the plugin's index), or null when it covered all.
    return {
        model: out.model,
        bullets: out.bullets.map(b => ({ text: b.text, lines: b.lines.map(i => sent[i]) })),
        next: out.count < lines.length ? sent[out.count] : msg.lines.length > 2000 ? 2000 : null,
    };
}

/**
 * A recorded utterance from the plugin: Opus packets (base64, back to back, with each one's
 * size and length in microseconds), checked and written as an Ogg Opus file.
 */
function clipFrom(m) {
    const userId = snowflake(m.userId);
    const start = Number(m.start), end = Number(m.end);
    if (!userId || !Number.isFinite(start) || !Number.isFinite(end) || end < start) throw new Error("Bad clip");
    const data = Buffer.from(String(m.data ?? ""), "base64");
    const sizes = Array.isArray(m.sizes) ? m.sizes.map(Number) : [];
    const durations = Array.isArray(m.durations) ? m.durations.map(Number) : [];
    // At most about 2 minutes, at most 1 MB.
    if (!sizes.length || sizes.length > 6000 || data.length > 1_000_000 || sizes.length !== durations.length) throw new Error("Bad clip");
    if (sizes.some(n => !Number.isInteger(n) || n <= 0 || n > 1275) || sizes.reduce((a, n) => a + n, 0) !== data.length) throw new Error("Bad clip");
    const packets = [];
    let off = 0;
    for (const n of sizes) { packets.push(data.subarray(off, off + n)); off += n; }
    // Where it starts in the speaker's audio, and how long it is, in samples (plugin 2.15+).
    const fromSample = Number.isInteger(m.fromSample) && m.fromSample >= 0 ? m.fromSample : undefined;
    const samples = Number.isInteger(m.samples) && m.samples > 0 && m.samples <= 16000 * 130 ? m.samples : undefined;
    return { userId, start: Math.round(start), end: Math.round(end), fromSample, samples, data: oggOpus(packets, durations.map(d => Math.min(Math.max(d, 2500), 120_000))) };
}

/** Keeps recorded voice within the limits in settings (not the call in progress). */
function pruneAudio() {
    try {
        const removed = recorder.store.pruneAudio({
            keepDays: Number(settings.audioKeepDays) || 0,
            maxBytes: (Number(settings.audioMaxMB) || 0) * 1024 * 1024,
            keep: recorder.current()?.id ?? null,
        });
        if (removed) log(`Deleted recorded voice from ${removed} older call(s), to keep within the limits`);
    } catch (e) { log(`Couldn't tidy recorded voice: ${e.message}`); }
}

/** Someone joined, left, muted, started streaming... in the call, from the plugin, checked before it's written to disk. */
function presenceLine(m) {
    const userId = snowflake(m.userId);
    if (!userId || !Object.hasOwn(PRESENCE_TEXT, m.presence)) throw new Error("Bad join or leave");
    return {
        at: Number.isFinite(m.at) ? m.at : Date.now(),
        userId,
        name: str(m.name, 100) || userId,
        avatar: typeof m.avatar === "string" && /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//.test(m.avatar) ? m.avatar : null,
        presence: m.presence,
        self: m.self === true,
    };
}

/** A chat message from the plugin, checked and trimmed before it's written to disk. */
function chatLine(m) {
    const msg = m.message ?? {};
    const userId = snowflake(m.userId);
    if (!userId || !snowflake(msg.id) || !snowflake(msg.channelId)) throw new Error("Bad message");
    return {
        at: Number.isFinite(m.at) ? m.at : Date.now(),
        userId,
        name: str(m.name, 100) || userId,
        text: str(m.text, 4000),
        avatar: typeof m.avatar === "string" && /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//.test(m.avatar) ? m.avatar : null,
        message: {
            id: String(msg.id),
            channelId: String(msg.channelId),
            guildId: snowflake(msg.guildId),
            channelName: str(msg.channelName, 100),
            attachments: (Array.isArray(msg.attachments) ? msg.attachments : []).slice(0, 10).map(a => ({
                name: str(a?.name, 200),
                url: typeof a?.url === "string" && /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\//.test(a.url) ? a.url : "",
                image: !!a?.image,
            })),
        },
    };
}

/** Requests from the plugin (with the token). Returns the answer, or throws. */
async function handlePluginRequest(request) {
    // The request's own id is separate from its arguments (which can have an id too).
    const msg = { ...(request.args && typeof request.args === "object" ? request.args : {}), cmd: String(request.cmd ?? "") };
    switch (msg.cmd) {
        case "state": return appSnapshot();
        case "save": await handleCommand(msg); return publicSettings();
        case "list-sessions": return recorder.store.list({ refresh: true });
        case "load-session": {
            const live = recorder.current();
            const meta = live?.id === msg.id ? live : recorder.store.list().find(x => x.id === msg.id);
            if (!meta) throw new Error("That session isn't there any more.");
            return { meta, lines: recorder.store.read(msg.id), recap: recorder.store.readRecap(msg.id), clips: recorder.store.readClips(msg.id) };
        }
        // Where a folder is, for the plugin to open: Vesktop is in front, so Windows brings the
        // window it opens forward (one opened by this background app stays behind Discord).
        case "folder-path": {
            const which = String(msg.which ?? "");
            const path = which === "session" ? recorder.store.dirFor(String(msg.id ?? ""))
                : which === "sessions" ? SESSIONS_DIR : which === "logs" ? LOG_DIR : which === "data" ? DATA_DIR : null;
            if (!path) throw new Error("Bad folder");
            if (which === "session" && !existsSync(path)) throw new Error("That call's folder isn't there any more.");
            mkdirSync(path, { recursive: true });
            return { path };
        }
        // Recorded voice: a clip per utterance from the plugin, and playing one back.
        case "add-clip": return recorder.addClip(clipFrom(msg));
        case "read-clip": return { data: recorder.store.readClip(String(msg.id ?? ""), String(msg.file ?? "")).toString("base64") };
        case "delete-audio": return recorder.store.deleteAudio(String(msg.id ?? ""));
        // A call's recap from History, kept in its folder (recap.json and recap.txt).
        case "save-recap": return recorder.store.saveRecap(String(msg.id ?? ""), msg.recap);
        case "delete-recap": return recorder.store.deleteRecap(String(msg.id ?? ""));
        case "search": return (await recorder.store.search(String(msg.query ?? ""))) ?? null;
        case "check-update": await checkUpdate(); return updateState();
        case "add-message": return recorder.addMessage(chatLine(msg));
        case "add-presence": return recorder.addPresence(presenceLine(msg));
        case "recap": return runRecap(msg);
        case "adopt-vesktop": {
            // A plugin set up by hand: let the app keep it up to date from now on. setup.mjs
            // closes Vesktop, points it at the app's plugin build and starts it again, so it
            // runs on its own (Vesktop, and this connection, go away while it works).
            if (!pluginDir || process.platform !== "win32") throw new Error("Only an installed VoiceCaptions can do this.");
            adoptVesktop();
            return true;
        }
        case "mark-read": return recorder.markRead(Number(msg.t));
        case "open-logs": mkdirSync(LOG_DIR, { recursive: true }); openPath(LOG_DIR); return true;
        // These report back through announcements (download progress, update progress).
        case "start": case "stop": case "download": case "cancel": case "remove":
        case "open-session": case "open-data": case "install-update": case "restart": case "open-releases":
            void handleCommand(msg).catch(e => log(`Error: ${e.message}`));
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
    // API keys never leave the app: the plugin only learns whether one is saved.
    // (cerebrasKey: from 2.5.0, when Cerebras was a choice; never sent to the plugin.)
    const { deepgramKey, groqKey, geminiKey, cerebrasKey: _gone, ...rest } = settings;
    if (!PROVIDERS[rest.recapProvider]) rest.recapProvider = "groq";
    const recapKeys = Object.fromEntries(Object.keys(PROVIDERS).map(id => [id, settings[`${id}Key`] ? settings[`${id}Key`].slice(-4) : ""]));
    return {
        ...rest,
        hasKey: !!deepgramKey, keyHint: deepgramKey ? deepgramKey.slice(-4) : "",
        // For each Recap service: the last four characters of its key, or "" for none.
        recapKeys,
        hasRecapKey: !!recapKeys[rest.recapProvider], recapKeyHint: recapKeys[rest.recapProvider] ?? "",
    };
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
    // A plugin the app manages is updated with the app.
    if (pluginBuild().managed) return null;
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
    // Downloads it straight away; Discord then offers one click to restart and finish.
    if (update.info?.available && !update.ready && canSelfUpdate() && !needsPlugin()) void runUpdate();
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

/**
 * Opens a folder in Explorer, or a web page in the browser. Folders go straight to
 * explorer.exe: through cmd's "start", a call's folder (named after its channel, which can
 * hold "&", "^", "%" or emoji) could fail to open.
 */
function openPath(target) {
    const isUrl = /^https?:\/\//.test(target);
    if (!isUrl && !existsSync(target)) { log(`Couldn't open ${target}: it isn't there`); return; }
    const [cmd, cmdArgs] = process.platform === "win32" ? (isUrl ? ["cmd", ["/c", "start", "", target]] : ["explorer.exe", [target]])
        : process.platform === "darwin" ? ["open", [target]] : ["xdg-open", [target]];
    spawn(cmd, cmdArgs, { detached: true, stdio: "ignore", windowsHide: isUrl })
        .on("error", e => log(`Couldn't open ${target}: ${e.message}`)).unref();
}

async function shutdown(code = 0) {
    tray?.close();
    for (const d of downloads.values()) d.controller.abort();
    recorder.close();
    await service.stop();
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
    http.closeAllConnections();
    await new Promise(r => http.close(() => r()));
    // The Discord plugin reconnects to the new version by itself.
    const start = hiddenStart(launcher, ["--no-open"]);
    spawn(start.file, start.args, { detached: true, stdio: "ignore", windowsHide: true, ...start.options }).on("error", () => { }).unref();
    setTimeout(() => process.exit(0), 300);
}

/** Commands that change something; the plugin's requests (handlePluginRequest) use them. */
async function handleCommand(msg) {
    switch (msg.cmd) {
        case "save": {
            const changes = msg.settings ?? {};
            const next = { ...settings, ...changes };
            if (!changes.deepgramKey) next.deepgramKey = msg.clearKey ? "" : settings.deepgramKey;
            // Keys are only replaced by a new one, or removed when asked (clearRecapKey: the service).
            for (const id of Object.keys(PROVIDERS)) {
                const field = `${id}Key`;
                if (!changes[field]) next[field] = msg.clearRecapKey === id || (msg.clearRecapKey === true && id === settings.recapProvider) ? "" : settings[field];
            }
            if (!PROVIDERS[next.recapProvider]) next.recapProvider = settings.recapProvider;
            const oldPort = settings.port;
            const old = { punctuation: settings.punctuation, accurateFinals: settings.accurateFinals };
            settings = { ...DEFAULTS, ...saveSettings(next) };
            if ("audioKeepDays" in changes || "audioMaxMB" in changes) pruneAudio();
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

// The status port: only /health, so a second start (the launcher, the Discord plugin's
// Transcribe button) can tell this app is already running. Only for this PC's own name,
// which stops other websites from reading it through DNS-rebinding tricks.
const allowedHosts = new Set([`127.0.0.1:${statusPort}`, `localhost:${statusPort}`]);

const http = createServer((req, res) => {
    if (!allowedHosts.has(req.headers.host ?? "")) {
        res.writeHead(403).end();
        return;
    }
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && path === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ app: "vc-captions", version: VERSION }));
    } else {
        res.writeHead(404).end("Not found");
    }
});

http.on("error", async e => {
    if (e.code === "EADDRINUSE") {
        // Probably already running.
        if (await alreadyRunning()) {
            console.log("VoiceCaptions is already running.");
            process.exit(0);
        }
        const message = `Port ${statusPort} is in use by another program. Start with --gui-port <number> to use a different one.`;
        console.error(message);
        writeLogFile(message);
        process.exit(2);
    }
    console.error(e.message);
    writeLogFile(e.message);
    process.exit(1);
});

http.listen(statusPort, "127.0.0.1", async () => {
    console.log(`VoiceCaptions ${VERSION} is running. Its settings are in Discord (the VoiceCaptions plugin).`);
    if (!args.background) console.log("Keep this window open while you use captions. Close it to quit.");
    writeLogFile(`VoiceCaptions ${VERSION} started`);
    if (args.background) {
        tray = startTray({
            toggle: () => void (service.engine ? service.stopEngine() : startCaptions()),
            logs: () => { mkdirSync(LOG_DIR, { recursive: true }); openPath(LOG_DIR); },
            sessions: () => { mkdirSync(SESSIONS_DIR, { recursive: true }); openPath(SESSIONS_DIR); },
            quit: () => void shutdown(),
        }, { log });
        updateTray();
        if (firstRun) {
            tray?.notify({
                title: "VoiceCaptions is running",
                text: "Set it up in Discord: click the VoiceCaptions button at the top right (needs the VoiceCaptions plugin in Vesktop). Click for the plugin download.",
            }, () => openPath(releasesPage()));
        }
    }
    // Still up after 15 s: this version works, so the launcher can come back to it.
    // (CI sets a shorter time, so its install check doesn't sit waiting.)
    const goodAfter = Number(process.env.VC_CAPTIONS_GOOD_AFTER_MS) || 15_000;
    setTimeout(() => {
        try { markGood(); } catch (e) { log(`Couldn't record a working version: ${e.message}`); }
        try {
            // Only the background mode comes from the new launcher, which has exited by now.
            const done = refreshLauncher({ launcherRunning: !args.background });
            if (done === "updated") log("Updated the launcher");
            else if (done === "scheduled") log("The launcher will be updated when VoiceCaptions closes");
        } catch (e) { log(`Couldn't update the launcher: ${e.message}`); }
        try {
            // VoiceCaptions.exe starts it without a console window: bring it to copies
            // updated in the app, and point their old shortcuts at it.
            if (refreshStarter() === "updated" && retargetShortcuts()) log("Shortcuts now start VoiceCaptions without a window");
        } catch (e) { log(`Couldn't update the starter: ${e.message}`); }
    }, goodAfter).unref();
    if (migrated.length) log(`Moved ${migrated.join(", ")} to ${DATA_DIR}`);
    const recovered = recorder.store.recover();
    if (recovered) log(`Closed ${recovered} session(s) left open by an earlier crash`);
    try { cleanOldVersions(); } catch (e) { log(`Couldn't remove old versions: ${e.message}`); }
    // Recorded voice stays within its limits: now, and every few hours.
    pruneAudio();
    setInterval(pruneAudio, 6 * 60 * 60 * 1000).unref();
    if (pluginDir) {
        try {
            if (syncVencord(join(APP_DIR, "vencord"), pluginDir, VERSION)) log(`Installed the Discord plugin ${VERSION}; it's used when Discord restarts`);
        } catch (e) { log(`Couldn't install the Discord plugin: ${e.message}`); }
    }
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
