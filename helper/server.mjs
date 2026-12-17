#!/usr/bin/env node
// VoiceCaptions helper: receives per-speaker audio from the Vencord plugin and
// returns captions labeled with the same Discord user ID.
//
//   node server.mjs --engine deepgram            (needs DEEPGRAM_API_KEY)
//   node server.mjs --engine sherpa --model ./models/<folder>
//
// Options (or environment variables):
//   --engine deepgram|sherpa     CAPTIONS_ENGINE       default: deepgram if a key is set, else sherpa
//   --port 7317                  CAPTIONS_PORT
//   --transcript <file>          CAPTIONS_TRANSCRIPT   append final lines to a file
//   --deepgram-key <key>         DEEPGRAM_API_KEY
//   --deepgram-model nova-3      DEEPGRAM_MODEL
//   --language en                DEEPGRAM_LANGUAGE     ("multi" for mixed languages)
//   --model <folder>             SHERPA_MODEL_DIR      default: ./models/sherpa-onnx-streaming-zipformer-en-2023-06-26
//   --threads 2                  SHERPA_THREADS
import { appendFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { createDeepgramEngine } from "./engines/deepgram.mjs";
import { createSherpaEngine } from "./engines/sherpa.mjs";
import { FRAME_AUDIO, FRAME_JSON, FrameParser } from "./protocol.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const { values: args } = parseArgs({
    options: {
        engine: { type: "string" },
        port: { type: "string" },
        transcript: { type: "string" },
        "deepgram-key": { type: "string" },
        "deepgram-model": { type: "string" },
        language: { type: "string" },
        model: { type: "string" },
        threads: { type: "string" },
        quiet: { type: "boolean", default: false },
    },
});

const env = process.env;
const deepgramKey = args["deepgram-key"] ?? env.DEEPGRAM_API_KEY;
const engineName = args.engine ?? env.CAPTIONS_ENGINE ?? (deepgramKey ? "deepgram" : "sherpa");
const port = Number(args.port ?? env.CAPTIONS_PORT ?? 7317);
const transcriptFile = args.transcript ?? env.CAPTIONS_TRANSCRIPT;
const log = msg => console.error(`[helper] ${msg}`);

let engine;
try {
    engine = engineName === "deepgram"
        ? createDeepgramEngine({
            apiKey: deepgramKey,
            model: args["deepgram-model"] ?? env.DEEPGRAM_MODEL ?? "nova-3",
            language: args.language ?? env.DEEPGRAM_LANGUAGE ?? "en",
            log,
        })
        : createSherpaEngine({
            modelDir: args.model ?? env.SHERPA_MODEL_DIR ?? join(here, "models", "sherpa-onnx-streaming-zipformer-en-2023-06-26"),
            threads: Number(args.threads ?? env.SHERPA_THREADS ?? 2),
            log,
        });
} catch (e) {
    log(e.message);
    process.exit(1);
}

const server = createServer(socket => {
    const sessions = new Map(); // userId -> engine session
    const names = new Map();
    log(`plugin connected from ${socket.remoteAddress}`);

    const send = msg => { if (!socket.destroyed) socket.write(JSON.stringify(msg) + "\n"); };

    function session(userId) {
        let s = sessions.get(userId);
        if (!s) {
            s = engine.createSession(userId, ({ text, final }) => {
                send({ type: "caption", userId, text, final });
                if (final) {
                    const name = names.get(userId) ?? userId;
                    if (!args.quiet) console.log(`${name}: ${text}`);
                    if (transcriptFile) appendFileSync(transcriptFile, `[${new Date().toISOString()}] ${name}: ${text}\n`);
                }
            });
            sessions.set(userId, s);
        }
        return s;
    }

    function closeSession(userId) {
        sessions.get(userId)?.close();
        sessions.delete(userId);
    }

    const parser = new FrameParser((type, payload) => {
        if (type === FRAME_AUDIO) {
            if (payload.length < 10) return;
            const userId = payload.readBigUInt64BE(0).toString();
            session(userId).write(payload.subarray(8));
        } else if (type === FRAME_JSON) {
            let msg;
            try { msg = JSON.parse(payload.toString("utf8")); } catch { return; }
            const userId = String(msg.userId ?? "");
            if (msg.type === "name" && userId) names.set(userId, String(msg.name));
            else if (msg.type === "utterance-end" && userId) sessions.get(userId)?.endUtterance();
            else if (msg.type === "user-left" && userId) closeSession(userId);
        }
    });

    socket.on("data", data => {
        try {
            parser.push(data);
        } catch (e) {
            log(`dropping connection: ${e.message}`);
            send({ type: "error", message: e.message });
            socket.destroy();
        }
    });
    socket.on("error", () => { });
    socket.on("close", () => {
        for (const id of [...sessions.keys()]) closeSession(id);
        log("plugin disconnected");
    });
});

// Localhost only: never expose call audio to the network.
server.listen(port, "127.0.0.1", () => log(`engine: ${engine.name}; listening on 127.0.0.1:${port}`));
server.on("error", e => {
    log(e.code === "EADDRINUSE" ? `port ${port} is already in use (another helper running?)` : e.message);
    process.exit(1);
});

const shutdown = () => {
    server.close();
    engine.close();
    process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
