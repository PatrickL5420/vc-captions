// Tests for the app with a window (app.mjs): the page, the connection guard,
// settings, and the microphone test path.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

import { isInstalled, modelDir } from "../core/models.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const GUI = 7396;
const CAPTIONS = 7397;
const settingsFile = join(mkdtempSync(join(tmpdir(), "vcc-app-")), "settings.json");
const hasModel = isInstalled("standard");
let app;

before(async () => {
    writeFileSync(settingsFile, JSON.stringify({ engine: "local", model: "standard", port: CAPTIONS, saveTranscripts: false, autoStart: hasModel }));
    app = spawn(process.execPath, ["app.mjs", "--no-open", "--gui-port", String(GUI)], {
        cwd: root,
        env: { ...process.env, VC_CAPTIONS_SETTINGS: settingsFile },
    });
    let out = "";
    await new Promise((resolve, reject) => {
        app.stdout.on("data", d => { out += d; if (out.includes("is running at")) resolve(); });
        app.stderr.on("data", d => { out += d; });
        app.on("exit", code => reject(new Error(`app exited (${code}):\n${out}`)));
    });
});

after(() => app?.kill());

function open(origin = `http://127.0.0.1:${GUI}`) {
    const ws = new WebSocket(`ws://127.0.0.1:${GUI}/ws`, { origin });
    const messages = [];
    const waiters = [];
    ws.on("message", data => {
        const msg = JSON.parse(data.toString());
        messages.push(msg);
        for (const w of [...waiters]) if (w.match(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
    });
    const waitFor = (match, ms = 60_000) => new Promise((resolve, reject) => {
        const found = messages.find(match);
        if (found) return resolve(found);
        waiters.push({ match, resolve });
        setTimeout(() => reject(new Error("timed out waiting for message")), ms);
    });
    return { ws, waitFor, ready: new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); }) };
}

test("serves the page only to its own host name", async () => {
    const page = await fetch(`http://127.0.0.1:${GUI}/`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /<title>VoiceCaptions<\/title>/);
    // A page reached through another host name (DNS rebinding) is refused.
    const status = await new Promise((resolve, reject) => {
        request({ host: "127.0.0.1", port: GUI, path: "/", headers: { Host: "attacker.example" } }, res => resolve(res.statusCode))
            .on("error", reject).end();
    });
    assert.equal(status, 403);
});

test("refuses connections from other websites", async () => {
    const { ready } = open("https://attacker.example");
    await assert.rejects(ready);
});

test("sends state and settings without revealing the API key", async () => {
    const c = open();
    await c.ready;
    const hello = await c.waitFor(m => m.type === "hello");
    assert.equal(hello.settings.engine, "local");
    assert.equal(hello.models.length, 2);

    c.ws.send(JSON.stringify({ cmd: "save", settings: { deepgramKey: "secret-key-1234" } }));
    const saved = await c.waitFor(m => m.type === "settings" && m.settings.hasKey);
    assert.equal(saved.settings.keyHint, "1234");
    assert.equal(JSON.stringify(saved).includes("secret-key"), false);
    assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).deepgramKey, "secret-key-1234");
    c.ws.close();
});

test("microphone test audio is captioned", { skip: !hasModel && "model not downloaded" }, async () => {
    const c = open();
    await c.ready;
    await c.waitFor(m => (m.type === "hello" && m.state.state === "running") || (m.type === "state" && m.state.state === "running"));

    const wav = readFileSync(join(modelDir("standard"), "test_wavs", "0.wav"));
    const pcm = wav.subarray(44);
    for (let off = 0; off < pcm.length; off += 3200) c.ws.send(pcm.subarray(off, off + 3200));
    c.ws.send(JSON.stringify({ cmd: "test-end" }));

    const caption = await c.waitFor(m => m.type === "caption" && m.final);
    assert.equal(caption.userId, "mic-test");
    assert.match(caption.text.toLowerCase(), /yellow lamps/);
    c.ws.close();
});
