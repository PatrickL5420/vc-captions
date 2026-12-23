// End-to-end tests for the command-line app: starts server.mjs, plays WAV files through
// test-client.mjs, and checks the captions that come back.
//
//   npm test                 (sherpa test is skipped if the model isn't downloaded)
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { WebSocketServer } from "ws";

import { modelDir as modelDirFor } from "../core/models.mjs";

const run = promisify(execFile);
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const modelDir = modelDirFor("standard");
const wavs = join(modelDir, "test_wavs");

function startCli(args, env = {}) {
    const proc = spawn(process.execPath, ["server.mjs", "--quiet", ...args], { cwd: root, env: { ...process.env, ...env } });
    let stderr = "";
    const ready = new Promise((resolve, reject) => {
        proc.stderr.on("data", d => {
            stderr += d;
            if (stderr.includes("listening for Discord on")) resolve();
        });
        proc.on("exit", code => reject(new Error(`app exited (${code}):\n${stderr}`)));
    });
    return { proc, ready, logs: () => stderr };
}

async function client(port, files, extra = []) {
    const { stdout } = await run(process.execPath, ["test-client.mjs", ...files, "--port", String(port), "--fast", ...extra], { cwd: root, timeout: 120_000 });
    return stdout.split("\n").filter(l => l.startsWith("FINAL"));
}

test("sherpa: two simultaneous speakers are transcribed and labeled", { skip: !existsSync(modelDir) && "model not downloaded (run ./download-model.sh)" }, async () => {
    const cli = startCli(["--engine", "sherpa", "--port", "7391"]);
    try {
        await cli.ready;
        const finals = (await client(7391, [join(wavs, "0.wav"), join(wavs, "1.wav")])).join("\n").toLowerCase();
        assert.match(finals, /speaker 1: after early nightfall the yellow lamps/);
        assert.match(finals, /speaker 2: god as a direct consequence of the sin/);
    } finally {
        cli.proc.kill();
    }
});

test("sherpa: a finished line says where it is in the speaker's audio", { skip: !existsSync(modelDir) && "model not downloaded (run ./download-model.sh)" }, async () => {
    const { readFileSync } = await import("node:fs");
    const samples = (readFileSync(join(wavs, "0.wav")).length - 44) / 2;
    const cli = startCli(["--engine", "sherpa", "--port", "7395"]);
    try {
        await cli.ready;
        const finals = await client(7395, [join(wavs, "0.wav")], ["--positions"]);
        const m = /\[(\d+)-(\d+)\]/.exec(finals[0] ?? "");
        assert.ok(m, finals.join("\n"));
        const [from, to] = [Number(m[1]), Number(m[2])];
        // One sentence, the whole file: from its start to (about) its end.
        assert.equal(from, 0);
        assert.ok(to > samples * 0.6 && to <= samples, `to ${to} of ${samples}`);
    } finally {
        cli.proc.kill();
    }
});

const punctDir = modelDirFor("punct");
test("sherpa: punctuation adds capitals and full stops", { skip: !(existsSync(modelDir) && existsSync(punctDir)) && "model not downloaded" }, async () => {
    const cli = startCli(["--engine", "sherpa", "--port", "7394", "--punctuation", punctDir]);
    try {
        await cli.ready;
        const finals = (await client(7394, [join(wavs, "0.wav")])).join("\n");
        assert.match(finals, /Speaker 1: After early nightfall, the yellow lamps/);
        assert.match(finals, /brothels\.$/m);
    } finally {
        cli.proc.kill();
    }
});

const nemotronDir = modelDirFor("best");
test("sherpa: Nemotron transcribes a speaker", { skip: !(existsSync(nemotronDir) && existsSync(wavs)) && "model not downloaded" }, async () => {
    const cli = startCli(["--engine", "sherpa", "--port", "7395", "--model", nemotronDir]);
    try {
        await cli.ready;
        const finals = (await client(7395, [join(wavs, "0.wav")])).join("\n");
        assert.match(finals, /Speaker 1: After early nightfall,? the yellow lamps would light up here and there,? the squalid quarter of the brothels/i);
    } finally {
        cli.proc.kill();
    }
});

const parakeetDir = modelDirFor("parakeet");
test("sherpa: accurate finals come from Parakeet", { skip: !(existsSync(modelDir) && existsSync(parakeetDir)) && "model not downloaded" }, async () => {
    const cli = startCli(["--engine", "sherpa", "--port", "7396", "--refine", parakeetDir]);
    try {
        await cli.ready;
        // Parakeet loads after the speech model; wait until it's on.
        for (let i = 0; i < 100 && !cli.logs().includes("Accurate finals on"); i++) await new Promise(r => setTimeout(r, 200));
        assert.match(cli.logs(), /Accurate finals on/);
        const finals = (await client(7396, [join(wavs, "1.wav")])).join("\n");
        // Parakeet writes its own punctuation; the streaming model alone writes none here.
        assert.match(finals, /Speaker 1: God, as a direct consequence of the sin/);
        assert.match(finals, /blessed soul in heaven\.$/im);
    } finally {
        cli.proc.kill();
    }
});

test("deepgram: audio, interim and final results flow through a mock server", async () => {
    let bytes = 0;
    let finalized = false;
    const wss = new WebSocketServer({ port: 7392 });
    wss.on("connection", (ws, req) => {
        assert.equal(req.headers.authorization, "Token test-key");
        assert.match(req.url, /encoding=linear16/);
        assert.match(req.url, /sample_rate=16000/);
        let n = 0;
        ws.on("message", (data, isBinary) => {
            if (!isBinary) {
                if (JSON.parse(data).type === "Finalize") {
                    finalized = true;
                    ws.send(JSON.stringify({ type: "Results", is_final: true, start: 0.5, duration: 1.25, channel: { alternatives: [{ transcript: "hello from mock" }] } }));
                }
                return;
            }
            bytes += data.length;
            if (++n % 5 === 0) ws.send(JSON.stringify({ type: "Results", is_final: false, channel: { alternatives: [{ transcript: "hello" }] } }));
        });
    });

    // Any 16 kHz mono WAV works; generate one if the model isn't downloaded.
    const wav = existsSync(join(wavs, "0.wav")) ? join(wavs, "0.wav") : await toneWav();
    const cli = startCli(["--engine", "deepgram", "--port", "7393"], { DEEPGRAM_API_KEY: "test-key", DEEPGRAM_URL: "ws://127.0.0.1:7392" });
    try {
        await cli.ready;
        const finals = await client(7393, [wav], ["--positions"]);
        assert.ok(finalized, "app should send Finalize at utterance end");
        assert.ok(bytes > 16000, `expected audio at the mock, got ${bytes} bytes`);
        // Deepgram's start and duration (0.5 s, 1.25 s) become the line's place in the audio.
        assert.deepEqual(finals, ["FINAL   Speaker 1 [8000-28000]: hello from mock"]);
    } finally {
        cli.proc.kill();
        wss.close();
    }
});

async function toneWav() {
    const { writeFileSync, mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const samples = 16000 * 2;
    const buf = Buffer.alloc(44 + samples * 2);
    buf.write("RIFF", 0); buf.writeUInt32LE(36 + samples * 2, 4); buf.write("WAVE", 8);
    buf.write("fmt ", 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
    buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
    buf.write("data", 36); buf.writeUInt32LE(samples * 2, 40);
    for (let i = 0; i < samples; i++) buf.writeInt16LE(Math.round(8000 * Math.sin(2 * Math.PI * 440 * i / 16000)), 44 + i * 2);
    const path = join(mkdtempSync(join(tmpdir(), "vcc-")), "tone.wav");
    writeFileSync(path, buf);
    return path;
}
