// CaptionService: listens for the plugin, runs one speech-to-text session per
// speaker, and reports state, audio levels and captions as events.
import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync } from "node:fs";
import { createServer } from "node:net";
import { dirname } from "node:path";

import { createDeepgramEngine } from "../engines/deepgram.mjs";
import { createSherpaEngine } from "../engines/sherpa.mjs";
import { FRAME_AUDIO, FRAME_JSON, FrameParser } from "../protocol.mjs";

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

export class CaptionService extends EventEmitter {
    constructor() {
        super();
        this.state = "stopped"; // stopped | starting | running | error
        this.error = "";
        this.engine = null;
        this.server = null;
        this.port = 0;
        this.plugins = new Set();
        this.names = new Map([[TEST_SPEAKER, "Your microphone (test)"]]);
        this.testSession = null;
        this.transcriptFile = null;
    }

    snapshot() {
        return {
            state: this.state,
            error: this.error,
            engine: this.engine?.name ?? null,
            port: this.port,
            pluginConnected: this.plugins.size > 0,
        };
    }

    setState(state, error = "") {
        this.state = state;
        this.error = error;
        this.emit("state", this.snapshot());
    }

    log(message) {
        this.emit("log", message);
    }

    /**
     * config: { engine: "local"|"deepgram", modelDir, deepgramKey, language, threads, port, transcriptFile }
     */
    async start(config) {
        if (this.state === "running" || this.state === "starting") await this.stop();
        this.setState("starting");
        this.transcriptFile = config.transcriptFile ?? null;
        // Let the "starting" state reach listeners before a model load blocks the thread.
        await new Promise(r => setTimeout(r, 50));
        try {
            this.engine = config.engine === "deepgram"
                ? createDeepgramEngine({ apiKey: config.deepgramKey, model: config.deepgramModel ?? "nova-3", language: config.language || "en", log: m => this.log(m) })
                : createSherpaEngine({ modelDir: config.modelDir, threads: config.threads ?? 2, log: m => this.log(m) });
            await this.listen(config.port ?? 7317);
            this.port = config.port ?? 7317;
            this.setState("running");
            this.log(`engine: ${this.engine.name}; listening on 127.0.0.1:${this.port}`);
        } catch (e) {
            this.engine = null;
            this.setState("error", e.message);
            throw e;
        }
    }

    listen(port) {
        return new Promise((resolve, reject) => {
            const server = createServer(socket => this.handlePlugin(socket));
            server.once("error", e => reject(new Error(e.code === "EADDRINUSE"
                ? `Port ${port} is already in use. Is another copy of the helper running?`
                : e.message)));
            // Localhost only: never expose call audio to the network.
            server.listen(port, "127.0.0.1", () => {
                this.server = server;
                resolve();
            });
        });
    }

    async stop() {
        this.testSession?.close();
        this.testSession = null;
        for (const s of this.plugins) s.destroy();
        this.plugins.clear();
        await new Promise(r => this.server ? this.server.close(() => r()) : r());
        this.server = null;
        this.engine?.close();
        this.engine = null;
        this.port = 0;
        this.setState("stopped");
    }

    nameOf(userId) {
        return this.names.get(userId) ?? `User ${userId.slice(-4)}`;
    }

    makeSession(userId) {
        return this.engine.createSession(userId, ({ text, final }) => {
            const name = this.nameOf(userId);
            this.emit("caption", { userId, name, text, final, at: Date.now() });
            if (final && this.transcriptFile && userId !== TEST_SPEAKER) {
                try {
                    mkdirSync(dirname(this.transcriptFile), { recursive: true });
                    appendFileSync(this.transcriptFile, `[${new Date().toISOString()}] ${name}: ${text}\n`);
                } catch (e) {
                    this.log(`Couldn't write transcript: ${e.message}`);
                }
            }
        });
    }

    handlePlugin(socket) {
        this.plugins.add(socket);
        this.emit("state", this.snapshot());
        this.log(`plugin connected from ${socket.remoteAddress}`);
        const sessions = new Map();

        const session = userId => {
            let s = sessions.get(userId);
            if (!s) {
                s = this.makeSession(userId);
                sessions.set(userId, s);
            }
            return s;
        };
        const closeSession = userId => {
            sessions.get(userId)?.close();
            sessions.delete(userId);
            this.emit("speaker-left", { userId });
        };

        const send = msg => { if (!socket.destroyed) socket.write(JSON.stringify(msg) + "\n"); };
        const onCaption = c => { if (sessions.has(c.userId)) send({ type: "caption", userId: c.userId, text: c.text, final: c.final }); };
        this.on("caption", onCaption);

        const parser = new FrameParser((type, payload) => {
            if (!this.engine) return;
            if (type === FRAME_AUDIO) {
                if (payload.length < 10) return;
                const userId = payload.readBigUInt64BE(0).toString();
                const pcm = payload.subarray(8);
                this.emit("level", { userId, name: this.nameOf(userId), level: levelOf(pcm) });
                session(userId).write(pcm);
            } else if (type === FRAME_JSON) {
                let msg;
                try { msg = JSON.parse(payload.toString("utf8")); } catch { return; }
                const userId = String(msg.userId ?? "");
                if (msg.type === "name" && userId) this.names.set(userId, String(msg.name));
                else if (msg.type === "utterance-end" && userId) sessions.get(userId)?.endUtterance();
                else if (msg.type === "user-left" && userId) closeSession(userId);
            }
        });

        socket.on("data", data => {
            try {
                parser.push(data);
            } catch (e) {
                this.log(`dropping plugin connection: ${e.message}`);
                send({ type: "error", message: e.message });
                socket.destroy();
            }
        });
        socket.on("error", () => { });
        socket.on("close", () => {
            this.off("caption", onCaption);
            for (const id of [...sessions.keys()]) closeSession(id);
            this.plugins.delete(socket);
            this.log("plugin disconnected");
            this.emit("state", this.snapshot());
        });
    }

    /** Audio from the GUI's microphone test (16 kHz int16 LE). */
    feedTest(pcm) {
        if (!this.engine) return;
        this.testSession ??= this.makeSession(TEST_SPEAKER);
        this.emit("level", { userId: TEST_SPEAKER, name: this.nameOf(TEST_SPEAKER), level: levelOf(pcm) });
        this.testSession.write(pcm);
    }

    endTest() {
        this.testSession?.endUtterance();
        this.testSession?.close();
        this.testSession = null;
        this.emit("speaker-left", { userId: TEST_SPEAKER });
    }
}
