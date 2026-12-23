// CaptionService: always listens for the Discord plugin (to track whether Discord
// is open and which call you're in), and runs one speech-to-text session per
// speaker while captions are on.
//
// Events:
//   state    { state, error, engine, port }      captions on/off
//   discord  { connected, channel }              channel is null when not in a call
//   level    { userId, name, level }             0..1 audio level
//   caption  { userId, name, text, final, at }
//   speaker-left { userId }
//   log      string
import { EventEmitter } from "node:events";
import { createServer } from "node:net";

import { createDeepgramEngine } from "../engines/deepgram.mjs";
import { createSherpaEngine } from "../engines/sherpa.mjs";
import { FRAME_AUDIO, FRAME_JSON, FrameParser } from "../protocol.mjs";
import { tokenMatches } from "./token.mjs";

export const TEST_SPEAKER = "mic-test";

function levelOf(pcm) {
    const n = pcm.length >> 1;
    if (!n) return 0;
    let sum = 0;
    for (let i = 0; i < n; i++) {
        const s = pcm.readInt16LE(i * 2) / 32768;
        sum += s * s;
    }
    const db = 10 * Math.log10(sum / n + 1e-12);
    return Math.max(0, Math.min(1, (db + 60) / 60)); // -60 dBFS..0 dBFS -> 0..1
}

/** Only Discord's own image servers: avatars kept with sessions, for the plugin's History tab. */
function discordImage(url) {
    if (typeof url !== "string" || url.length > 300) return null;
    return /^https:\/\/(cdn\.discordapp\.com|media\.discordapp\.net)\/[\w\-./?=&%]+$/.test(url) ? url : null;
}

export class CaptionService extends EventEmitter {
    constructor() {
        super();
        this.state = "stopped"; // captions: stopped | starting | running | error
        this.error = "";
        this.engine = null;
        this.server = null;
        this.port = 0;
        this.plugins = new Map(); // socket -> { channel, sessions, authed, version, id }
        this.pluginIds = 0;
        /** Set by the app: the plugin token and the app's version, for the hello. */
        this.token = null;
        this.appVersion = null;
        /** More for the hello: { pluginBuild, managed } (see app.mjs). */
        this.helloExtra = null;
        this.names = new Map([[TEST_SPEAKER, "Microphone test"]]);
        this.avatars = new Map();
    }

    snapshot() {
        return { state: this.state, error: this.error, engine: this.engine?.name ?? null, port: this.port };
    }

    discord() {
        // With several connections (rare: e.g. Vesktop reloading), prefer one that's in a call.
        const all = [...this.plugins.values()];
        const inCall = all.find(p => p.channel);
        return { connected: all.length > 0, channel: inCall?.channel ?? null };
    }

    setState(state, error = "") {
        this.state = state;
        this.error = error;
        this.emit("state", this.snapshot());
        for (const socket of this.plugins.keys()) this.sendTo(socket, this.captionsMessage());
    }

    captionsMessage() {
        return { type: "captions", on: this.state === "running", state: this.state, error: this.error };
    }

    log(message) {
        this.emit("log", message);
    }

    /** Listens for the plugin. Runs whether or not captions are on. */
    async listen(port) {
        if (this.server && this.port === port) return;
        await this.closeListener();
        await new Promise((resolve, reject) => {
            const server = createServer(socket => this.handlePlugin(socket));
            server.once("error", e => reject(new Error(e.code === "EADDRINUSE"
                ? `Port ${port} is already in use. Is VoiceCaptions already running?`
                : e.message)));
            // Localhost only: never expose call audio to the network.
            server.listen(port, "127.0.0.1", () => {
                this.server = server;
                this.port = port;
                resolve();
            });
        });
        this.log(`listening for Discord on 127.0.0.1:${port}`);
    }

    async closeListener() {
        for (const s of this.plugins.keys()) s.destroy();
        await new Promise(r => this.server ? this.server.close(() => r()) : r());
        this.server = null;
        this.port = 0;
    }

    /** Turns captions on. config: { engine: "local"|"deepgram", modelDir, deepgramKey, language, threads } */
    async startEngine(config) {
        if (this.engine) await this.stopEngine();
        this.setState("starting");
        try {
            const engine = config.engine === "deepgram"
                ? createDeepgramEngine({ apiKey: config.deepgramKey, model: config.deepgramModel ?? "nova-3", language: config.language || "en", log: m => this.log(m) })
                : await createSherpaEngine({ modelDir: config.modelDir, threads: config.threads ?? 2, punctuationDir: config.punctuationDir ?? null, refineDir: config.refineDir ?? null, log: m => this.log(m) });
            // Stopped (or restarted) while the model was loading.
            if (this.state !== "starting" || this.engine) {
                engine.close();
                return;
            }
            this.engine = engine;
            this.setState("running");
            this.log(`captions on: ${this.engine.name}`);
        } catch (e) {
            this.engine = null;
            this.setState("error", e.message);
            throw e;
        }
    }

    async stopEngine() {
        for (const p of this.plugins.values()) {
            for (const [id, s] of p.sessions) {
                s.close();
                this.emit("speaker-left", { userId: id });
            }
            p.sessions.clear();
        }
        this.engine?.close();
        this.engine = null;
        this.setState("stopped");
    }

    /**
     * Listen and turn captions on (used by the command-line version). Engine first,
     * so audio that arrives as soon as the port opens isn't dropped.
     */
    async start(config) {
        await this.startEngine(config);
        await this.listen(config.port ?? 7317);
    }

    async stop() {
        await this.stopEngine();
        await this.closeListener();
    }

    avatarOf(userId) {
        return this.avatars.get(userId) ?? null;
    }

    nameOf(userId) {
        return this.names.get(userId) ?? `User ${userId.slice(-4)}`;
    }

    /**
     * A speaker's speech engine stream. base: how much of their audio (in samples, counted
     * since the plugin connected, as the plugin counts what it sends) came before it, so a
     * finished line's place in the stream (from, to) becomes its place in their audio: the
     * same count the plugin's recordings are placed by.
     */
    makeSession(userId, base = 0) {
        return this.engine.createSession(userId, ({ text, final, from, to }) => {
            const where = final && Number.isFinite(from) && Number.isFinite(to) && to >= from ? { from: base + from, to: base + to } : {};
            this.emit("caption", { userId, name: this.nameOf(userId), avatar: this.avatarOf(userId), text, final, at: Date.now(), ...where });
        });
    }

    sendTo(socket, msg) {
        if (!socket.destroyed) socket.write(JSON.stringify(msg) + "\n");
    }

    handlePlugin(socket) {
        // received: each speaker's audio so far, in samples (the plugin counts what it sends the same way).
        const plugin = { channel: null, sessions: new Map(), received: new Map(), authed: false, version: null, id: ++this.pluginIds };
        const send = msg => this.sendTo(socket, msg);
        // Plugins before 0.6 never say hello; remember that one connected.
        const oldPlugin = setTimeout(() => { if (!plugin.version) this.emit("plugin-version", "0.0.0"); }, 5000);
        oldPlugin.unref?.();
        this.plugins.set(socket, plugin);
        this.emit("discord", this.discord());
        this.log("Discord connected");
        this.sendTo(socket, this.captionsMessage());

        const session = userId => {
            let s = plugin.sessions.get(userId);
            if (!s) {
                s = this.makeSession(userId, plugin.received.get(userId) ?? 0);
                plugin.sessions.set(userId, s);
            }
            return s;
        };
        const closeSession = userId => {
            plugin.sessions.get(userId)?.close();
            plugin.sessions.delete(userId);
            this.emit("speaker-left", { userId });
        };

        const onCaption = c => {
            if (plugin.sessions.has(c.userId)) this.sendTo(socket, { type: "caption", userId: c.userId, text: c.text, final: c.final, ...(c.from != null ? { from: c.from, to: c.to } : {}) });
        };
        this.on("caption", onCaption);

        const parser = new FrameParser((type, payload) => {
            if (type === FRAME_AUDIO) {
                if (payload.length < 10) return;
                const userId = payload.readBigUInt64BE(0).toString();
                const pcm = payload.subarray(8);
                // Counted whether or not captions are on, as the plugin counts what it sends.
                if (!this.engine) { plugin.received.set(userId, (plugin.received.get(userId) ?? 0) + (pcm.length >> 1)); return; }
                this.emit("level", { userId, name: this.nameOf(userId), avatar: this.avatarOf(userId), level: levelOf(pcm) });
                const s = session(userId);
                plugin.received.set(userId, (plugin.received.get(userId) ?? 0) + (pcm.length >> 1));
                s.write(pcm);
            } else if (type === FRAME_JSON) {
                let msg;
                try { msg = JSON.parse(payload.toString("utf8")); } catch { return; }
                const userId = String(msg.userId ?? "");
                if (msg.type === "name" && userId) {
                    this.names.set(userId, String(msg.name));
                    const avatar = discordImage(msg.avatar);
                    if (avatar) this.avatars.set(userId, avatar);
                }
                else if (msg.type === "utterance-end" && userId) plugin.sessions.get(userId)?.endUtterance();
                else if (msg.type === "user-left" && userId) closeSession(userId);
                else if (msg.type === "voice") {
                    const c = msg.channel;
                    plugin.channel = c && c.id ? {
                        id: String(c.id),
                        name: String(c.name ?? ""),
                        guildId: c.guildId ? String(c.guildId) : null,
                        guildName: c.guildName ? String(c.guildName) : null,
                    } : null;
                    this.emit("discord", this.discord());
                } else if (msg.type === "set-captions") {
                    // The Transcribe button in Discord.
                    this.emit("captions-request", !!msg.on);
                } else if (msg.type === "hello") {
                    // Plugin 0.6+: its version, and the token that unlocks settings and history.
                    plugin.version = typeof msg.plugin === "string" ? msg.plugin.slice(0, 32) : null;
                    plugin.authed = !!this.token && tokenMatches(this.token, msg.token);
                    send({ type: "hello", app: this.appVersion, authed: plugin.authed, ...(this.helloExtra?.() ?? {}) });
                    if (plugin.version) this.emit("plugin-version", plugin.version);
                    if (plugin.authed) this.emit("plugin-authed", { id: plugin.id, send });
                    else this.log("Discord connected without the app's token: settings and history stay locked");
                } else if (msg.type === "request") {
                    const id = msg.id;
                    const reply = (ok, value) => send(ok ? { type: "response", id, ok: true, result: value ?? null } : { type: "response", id, ok: false, error: String(value) });
                    if (!plugin.authed) reply(false, "Not allowed: reconnect with the app's token.");
                    else this.emit("plugin-request", { msg, reply });
                }
            }
        });

        socket.on("data", data => {
            try {
                parser.push(data);
            } catch (e) {
                this.log(`dropping Discord connection: ${e.message}`);
                socket.destroy();
            }
        });
        socket.on("error", () => { });
        socket.on("close", () => {
            this.off("caption", onCaption);
            clearTimeout(oldPlugin);
            for (const id of [...plugin.sessions.keys()]) closeSession(id);
            this.plugins.delete(socket);
            if (plugin.authed) this.emit("plugin-closed", plugin.id);
            this.log("Discord disconnected");
            this.emit("discord", this.discord());
        });
    }
}
