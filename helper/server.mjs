#!/usr/bin/env node
// Command-line version of the helper (no window). For the app with a window, run app.mjs.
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
//   --model <folder>             SHERPA_MODEL_DIR      default: the standard English model in ./models
//   --threads 2                  SHERPA_THREADS
import { parseArgs } from "node:util";

import { modelDir } from "./core/models.mjs";
import { CaptionService } from "./core/service.mjs";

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
const engine = (args.engine ?? env.CAPTIONS_ENGINE ?? (deepgramKey ? "deepgram" : "sherpa")) === "deepgram" ? "deepgram" : "local";
const log = msg => console.error(`[helper] ${msg}`);

const service = new CaptionService();
service.on("log", log);
service.on("caption", c => {
    if (c.final && !args.quiet) console.log(`${c.name}: ${c.text}`);
});

try {
    await service.start({
        engine,
        deepgramKey,
        deepgramModel: args["deepgram-model"] ?? env.DEEPGRAM_MODEL,
        language: args.language ?? env.DEEPGRAM_LANGUAGE ?? "en",
        modelDir: args.model ?? env.SHERPA_MODEL_DIR ?? modelDir("standard"),
        threads: Number(args.threads ?? env.SHERPA_THREADS ?? 2),
        port: Number(args.port ?? env.CAPTIONS_PORT ?? 7317),
        transcriptFile: args.transcript ?? env.CAPTIONS_TRANSCRIPT,
    });
} catch (e) {
    log(e.message);
    process.exit(1);
}

const shutdown = async () => {
    await service.stop();
    process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
