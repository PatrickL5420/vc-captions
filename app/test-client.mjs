#!/usr/bin/env node
// Pretends to be the plugin: streams WAV files to VoiceCaptions in real time, each as a
// different fake Discord user, and prints the captions that come back.
//
//   node test-client.mjs a.wav [b.wav ...] [--port 7317] [--fast]
//                        [--channel General --server "My Server"] [--hold 30]
//
// --channel reports a voice call, like the plugin does, so a session is recorded.
// --hold keeps the connection (and the call) open for that many seconds afterwards.
//
// WAV files must be 16-bit PCM mono at 16 kHz (the sherpa model's test_wavs are).
import { readFileSync } from "node:fs";
import { connect } from "node:net";
import { parseArgs } from "node:util";

import { encodeAudio, encodeControl, SAMPLE_RATE } from "./protocol.mjs";

const { values: args, positionals: files } = parseArgs({
    allowPositionals: true,
    options: {
        port: { type: "string", default: "7317" },
        fast: { type: "boolean", default: false },
        // Also print where each finished line is in the speaker's audio, in samples.
        positions: { type: "boolean", default: false },
        channel: { type: "string" },
        server: { type: "string" },
        hold: { type: "string", default: "0" },
    },
});
if (!files.length) {
    console.error("usage: node test-client.mjs <file.wav> [more.wav ...] [--port 7317] [--fast]");
    process.exit(1);
}

function readWav(path) {
    const buf = readFileSync(path);
    if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") throw new Error(`${path}: not a WAV file`);
    let off = 12;
    let fmt;
    while (off + 8 <= buf.length) {
        const id = buf.toString("ascii", off, off + 4);
        const size = buf.readUInt32LE(off + 4);
        const body = off + 8;
        if (id === "fmt ") {
            fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
        } else if (id === "data") {
            if (!fmt || fmt.format !== 1 || fmt.channels !== 1 || fmt.bits !== 16 || fmt.rate !== SAMPLE_RATE) {
                throw new Error(`${path}: need 16-bit PCM mono at ${SAMPLE_RATE} Hz, got ${JSON.stringify(fmt)}`);
            }
            const copy = Buffer.from(buf.subarray(body, body + size));
            return new Int16Array(copy.buffer, copy.byteOffset, copy.byteLength >> 1);
        }
        off = body + size + (size & 1);
    }
    throw new Error(`${path}: no data chunk`);
}

const speakers = files.map((path, i) => ({ userId: String(100000000000000000n + BigInt(i + 1)), name: `Speaker ${i + 1}`, path, pcm: readWav(path) }));
const names = new Map(speakers.map(s => [s.userId, s.name]));

const socket = connect({ host: "127.0.0.1", port: Number(args.port) });
// Speakers still waiting for their final caption. Speech is decoded in the background,
// so finals can come well after the last audio was sent (on a slow PC, or with --fast).
const awaitingFinal = new Set(speakers.map(s => s.userId));
let allFinal;
const allFinalPromise = new Promise(r => { allFinal = r; });
let pending = "";
socket.on("data", data => {
    pending += data.toString();
    let nl;
    while ((nl = pending.indexOf("\n")) !== -1) {
        const msg = JSON.parse(pending.slice(0, nl));
        pending = pending.slice(nl + 1);
        if (msg.type === "caption") {
            const where = args.positions && msg.final ? ` [${msg.from ?? "?"}-${msg.to ?? "?"}]` : "";
            console.log(`${msg.final ? "FINAL  " : "interim"} ${names.get(msg.userId) ?? msg.userId}${where}: ${msg.text}`);
            if (msg.final && awaitingFinal.delete(msg.userId) && !awaitingFinal.size) allFinal();
        }
        else console.log(msg);
    }
});
socket.on("error", e => {
    console.error(`Could not reach VoiceCaptions: ${e.message}`);
    process.exit(1);
});

socket.on("connect", async () => {
    if (args.channel) {
        const channel = { id: "200000000000000001", name: args.channel, guildId: args.server ? "300000000000000001" : null, guildName: args.server ?? null };
        socket.write(encodeControl({ type: "voice", channel }));
    }
    for (const [i, s] of speakers.entries()) socket.write(encodeControl({ type: "name", userId: s.userId, name: s.name, avatar: `https://cdn.discordapp.com/embed/avatars/${i % 6}.png` }));
    const chunk = SAMPLE_RATE / 10; // 100 ms, same as the plugin
    const longest = Math.max(...speakers.map(s => s.pcm.length));
    for (let off = 0; off < longest; off += chunk) {
        for (const s of speakers) {
            if (off < s.pcm.length) socket.write(encodeAudio(s.userId, s.pcm.subarray(off, off + chunk)));
            if (off < s.pcm.length && off + chunk >= s.pcm.length) socket.write(encodeControl({ type: "utterance-end", userId: s.userId }));
        }
        if (!args.fast) await new Promise(r => setTimeout(r, 100));
    }
    // Wait for every speaker's final (at most 60 s), then for --hold.
    let backstop;
    await Promise.race([allFinalPromise, new Promise(r => { backstop = setTimeout(r, 60_000); })]);
    clearTimeout(backstop); // or it keeps the client running for the full minute
    setTimeout(() => socket.end(), 500 + Number(args.hold) * 1000);
});
