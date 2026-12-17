#!/usr/bin/env node
// VoiceCaptions helper with a window: serves a small local web app and opens it
// in your browser. Run with: node app.mjs  (or double-click the Windows launcher)
//
//   --gui-port 7316   port for the app page
//   --no-open         don't open the browser
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { WebSocketServer } from "ws";

import { downloadModel, isInstalled, modelDir, MODELS, removeModel } from "./core/models.mjs";
import { CaptionService } from "./core/service.mjs";
import { DEFAULTS, loadSettings, saveSettings } from "./core/settings.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { version } = JSON.parse(readFileSync(join(here, "package.json"), "utf8"));
const { values: args } = parseArgs({
    options: {
        "gui-port": { type: "string", default: "7316" },
        "no-open": { type: "boolean", default: false },
    },
});
const guiPort = Number(args["gui-port"]);
const appUrl = `http://127.0.0.1:${guiPort}/`;
const TRANSCRIPTS_DIR = join(here, "transcripts");

let settings = loadSettings();
const service = new CaptionService();
const downloads = new Map(); // id -> { received, total, controller, error }
const clients = new Set();
const recentLog = [];

function broadcast(msg) {
    const data = JSON.stringify(msg);
    for (const ws of clients) if (ws.readyState === ws.OPEN) ws.send(data);
}

function publicSettings() {
    const { deepgramKey, ...rest } = settings;
    return { ...rest, hasKey: !!deepgramKey, keyHint: deepgramKey ? deepgramKey.slice(-4) : "" };
}

function modelsState() {
    return MODELS.map(m => {
        const d = downloads.get(m.id);
        return {
            id: m.id,
            name: m.name,
            description: m.description,
            downloadMB: m.downloadMB,
            installed: isInstalled(m.id),
            download: d ? { received: d.received, total: d.total, error: d.error ?? "" } : null,
        };
    });
}

function log(message) {
    const line = `${new Date().toLocaleTimeString()}  ${message}`;
    recentLog.push(line);
    if (recentLog.length > 200) recentLog.shift();
    console.log(line);
    broadcast({ type: "log", line });
}

service.on("log", log);
service.on("state", state => broadcast({ type: "state", state }));
service.on("caption", c => broadcast({ type: "caption", ...c }));
service.on("level", l => broadcast({ type: "level", ...l }));
service.on("speaker-left", s => broadcast({ type: "speaker-left", ...s }));

function transcriptPath() {
    const d = new Date();
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    return join(TRANSCRIPTS_DIR, `${day}.txt`);
}

/** Returns a problem to show the user, or null if captions can start. */
function startProblem() {
    if (settings.engine === "deepgram") return settings.deepgramKey ? null : "Add your Deepgram API key first.";
    return isInstalled(settings.model) ? null : "Download a speech model first.";
}

async function startCaptions() {
    const problem = startProblem();
    if (problem) {
        service.setState("error", problem);
        return;
    }
    try {
        await service.start({
            engine: settings.engine,
            deepgramKey: settings.deepgramKey,
            language: settings.language,
            modelDir: modelDir(settings.model),
            port: Number(settings.port) || DEFAULTS.port,
            transcriptFile: settings.saveTranscripts ? transcriptPath() : null,
        });
    } catch (e) {
        log(`Couldn't start captions: ${e.message}`);
    }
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
                broadcast({ type: "models", models: modelsState() });
            },
        });
        downloads.delete(id);
        log(`Downloaded model: ${MODELS.find(m => m.id === id).name}`);
        // First model on a fresh install: select it.
        if (!isInstalled(settings.model)) settings = { ...settings, ...saveSettings({ ...settings, model: id }) };
        broadcast({ type: "settings", settings: publicSettings() });
    } catch (e) {
        if (controller.signal.aborted) downloads.delete(id);
        else {
            entry.error = e.message;
            log(`Model download failed: ${e.message}`);
        }
    }
    broadcast({ type: "models", models: modelsState() });
}

function openPath(target) {
    const [cmd, cmdArgs] = process.platform === "win32" ? ["cmd", ["/c", "start", "", target]]
        : process.platform === "darwin" ? ["open", [target]] : ["xdg-open", [target]];
    spawn(cmd, cmdArgs, { detached: true, stdio: "ignore", windowsHide: true }).on("error", () => { }).unref();
}

async function handleCommand(msg) {
    switch (msg.cmd) {
        case "save": {
            const next = { ...settings, ...msg.settings };
            if (!msg.settings.deepgramKey) next.deepgramKey = msg.clearKey ? "" : settings.deepgramKey;
            settings = { ...DEFAULTS, ...saveSettings(next) };
            broadcast({ type: "settings", settings: publicSettings() });
            break;
        }
        case "start": await startCaptions(); break;
        case "stop": await service.stop(); break;
        case "download": void startDownload(msg.id); break;
        case "cancel": downloads.get(msg.id)?.controller.abort(); break;
        case "remove":
            if (service.state === "running" && settings.engine === "local" && settings.model === msg.id) await service.stop();
            removeModel(msg.id);
            broadcast({ type: "models", models: modelsState() });
            break;
        case "test-end": service.endTest(); break;
        case "open-transcripts":
            mkdirSync(TRANSCRIPTS_DIR, { recursive: true });
            openPath(TRANSCRIPTS_DIR);
            break;
    }
}

// Only this app's own page may talk to the helper. This stops other websites
// from connecting to it and DNS-rebinding tricks.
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
        res.end(readFileSync(join(here, "ui", "index.html")));
    } else if (req.method === "GET" && path === "/health") {
        res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ app: "vc-captions", version }));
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
    ws.send(JSON.stringify({
        type: "hello",
        version,
        state: service.snapshot(),
        settings: publicSettings(),
        models: modelsState(),
        log: recentLog,
    }));
    ws.on("message", (data, isBinary) => {
        if (isBinary) {
            service.feedTest(Buffer.from(data));
            return;
        }
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        handleCommand(msg).catch(e => log(`Error: ${e.message}`));
    });
    ws.on("close", () => clients.delete(ws));
});

http.on("error", async e => {
    if (e.code === "EADDRINUSE") {
        // Probably already running: just show the existing window.
        try {
            const res = await fetch(`${appUrl}health`);
            if ((await res.json()).app === "vc-captions") {
                console.log(`VoiceCaptions is already running at ${appUrl}`);
                if (!args["no-open"]) openPath(appUrl);
                process.exit(0);
            }
        } catch { /* something else owns the port */ }
        console.error(`Port ${guiPort} is in use by another program. Start with --gui-port <number> to use a different one.`);
    } else {
        console.error(e.message);
    }
    process.exit(1);
});

http.listen(guiPort, "127.0.0.1", async () => {
    console.log(`VoiceCaptions helper ${version} is running at ${appUrl}`);
    console.log("Keep this window open while you use captions. Close it to quit.");
    if (!existsSync(join(here, "ui", "index.html"))) console.error("ui/index.html is missing");
    if (!args["no-open"]) openPath(appUrl);
    if (settings.autoStart && !startProblem()) await startCaptions();
});

const shutdown = async () => {
    for (const d of downloads.values()) d.controller.abort();
    await service.stop();
    process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
