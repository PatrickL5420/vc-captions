// Tests for the app with a window (app.mjs): the page, the connection guard,
// settings, Discord status, sessions and the microphone test path.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { request } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

import { isInstalled, modelDir } from "../core/models.mjs";
import { encodeAudio, encodeControl } from "../protocol.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const GUI = 7396;
const CAPTIONS = 7397;
const dataDir = mkdtempSync(join(tmpdir(), "vcc-app-"));
const settingsFile = join(dataDir, "settings.json");
const hasModel = isInstalled("standard");
let app;

before(async () => {
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(settingsFile, JSON.stringify({ engine: "local", model: "standard", port: CAPTIONS, saveSessions: true, autoStart: hasModel, checkUpdates: false, punctuation: false }));
    app = spawn(process.execPath, ["app.mjs", "--no-open", "--gui-port", String(GUI)], {
        cwd: root,
        env: { ...process.env, VC_CAPTIONS_DATA: dataDir },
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
    // Waits for a message, looking back to index `from` in what already came in.
    const waitFor = (match, ms = 60_000, from = 0) => new Promise((resolve, reject) => {
        const found = messages.slice(from).find(match);
        if (found) return resolve(found);
        waiters.push({ match, resolve });
        setTimeout(() => reject(new Error("timed out waiting for message")), ms).unref();
    });
    return { ws, waitFor, messages, ready: new Promise((res, rej) => { ws.once("open", res); ws.once("error", rej); }) };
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
    assert.deepEqual(hello.models.map(m => m.kind), ["speech", "speech", "speech", "punctuation", "refine"]);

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

/** Pretends to be the plugin in Vesktop. */
function fakeDiscord() {
    const socket = connect({ host: "127.0.0.1", port: CAPTIONS });
    const messages = [];
    let pending = "";
    socket.on("data", d => {
        pending += d;
        let nl;
        while ((nl = pending.indexOf("\n")) !== -1) {
            messages.push(JSON.parse(pending.slice(0, nl)));
            pending = pending.slice(nl + 1);
        }
    });
    return { socket, messages, ready: new Promise((res, rej) => { socket.once("connect", res); socket.once("error", rej); }) };
}

const until = async (check, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!check()) {
        if (Date.now() > end) throw new Error("timed out");
        await new Promise(r => setTimeout(r, 50));
    }
};

test("tracks whether Discord is open and which call you're in", async () => {
    const c = open();
    await c.ready;
    const hello = await c.waitFor(m => m.type === "hello");
    assert.deepEqual(hello.discord, { connected: false, channel: null });

    const d = fakeDiscord();
    await d.ready;
    await c.waitFor(m => m.type === "discord" && m.discord.connected && !m.discord.channel);
    // The plugin is told whether captions are on, so it only taps audio when they are.
    await until(() => d.messages.some(m => m.type === "captions"));

    const channel = { id: "2", name: "General", guildId: "3", guildName: "Test Server" };
    d.socket.write(encodeControl({ type: "voice", channel }));
    const inCall = await c.waitFor(m => m.type === "discord" && m.discord.channel);
    assert.deepEqual(inCall.discord.channel, channel);

    const mark = c.messages.length;
    d.socket.write(encodeControl({ type: "voice", channel: null }));
    await c.waitFor(m => m.type === "discord" && m.discord.connected && !m.discord.channel, 10_000, mark);
    d.socket.destroy();
    await c.waitFor(m => m.type === "discord" && !m.discord.connected);
    c.ws.close();
});

test("a call is saved as a session that can be listed, read and searched", { skip: !hasModel && "model not downloaded" }, async () => {
    const c = open();
    await c.ready;
    await c.waitFor(m => (m.type === "hello" && m.state.state === "running") || (m.type === "state" && m.state.state === "running"));

    const d = fakeDiscord();
    await d.ready;
    d.socket.write(encodeControl({ type: "voice", channel: { id: "20", name: "Lounge", guildId: "30", guildName: "Night Owls" } }));
    d.socket.write(encodeControl({ type: "name", userId: "1234", name: "Mira" }));
    const wav = readFileSync(join(modelDir("standard"), "test_wavs", "0.wav"));
    const pcm = new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length - (wav.length - 44) % 2));
    for (let off = 0; off < pcm.length; off += 1600) d.socket.write(encodeAudio("1234", pcm.subarray(off, off + 1600)));
    d.socket.write(encodeControl({ type: "utterance-end", userId: "1234" }));

    const started = await c.waitFor(m => m.type === "session" && m.session);
    assert.equal(started.session.title, "Night Owls - Lounge");
    const line = await c.waitFor(m => m.type === "line");
    assert.equal(line.line.name, "Mira");
    assert.match(line.line.text.toLowerCase(), /yellow lamps/);

    // Folder layout: sessions/<year>/<date>/<time> <server - channel>/
    const id = started.session.id;
    assert.match(id, /^\d{4}\/\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2} Night Owls - Lounge$/);
    const dir = join(dataDir, "sessions", ...id.split("/"));
    await until(() => existsSync(join(dir, "transcript.jsonl")) && readFileSync(join(dir, "transcript.jsonl"), "utf8").includes("Mira"));
    // (A .tmp file can exist for a moment while session.json is saved.)
    assert.deepEqual(readdirSync(dir).filter(f => !f.endsWith(".tmp")).sort(), ["session.json", "transcript.jsonl", "transcript.txt"]);
    assert.match(readFileSync(join(dir, "transcript.txt"), "utf8"), /\] Mira: .*yellow lamps/i);

    c.ws.send(JSON.stringify({ cmd: "load-session", id }));
    const loaded = await c.waitFor(m => m.type === "session-lines" && m.id === id);
    assert.equal(loaded.lines.length, 1);
    assert.equal(loaded.meta.participants["1234"], "Mira");

    c.ws.send(JSON.stringify({ cmd: "search", query: "LAMPS" }));
    const found = await c.waitFor(m => m.type === "search-results");
    assert.equal(found.hits.length, 1);
    assert.equal(found.hits[0].session, id);

    // Paths outside the sessions folder are refused.
    c.ws.send(JSON.stringify({ cmd: "load-session", id: "../settings.json" }));
    c.ws.send(JSON.stringify({ cmd: "search", query: "marker" }));
    await c.waitFor(m => m.type === "search-results" && m.query === "marker");
    assert.equal(c.messages.some(m => m.type === "session-lines" && m.id === "../settings.json"), false);
    d.socket.destroy();
    c.ws.close();
});

test("the Transcribe button in Discord turns captions off and on", { skip: !hasModel && "model not downloaded" }, async () => {
    const c = open();
    await c.ready;
    await c.waitFor(m => m.type === "hello");
    const d = fakeDiscord();
    await d.ready;
    await until(() => d.messages.some(m => m.type === "captions" && m.on));

    let mark = c.messages.length;
    d.socket.write(encodeControl({ type: "set-captions", on: false }));
    await c.waitFor(m => m.type === "state" && m.state.state === "stopped", 10_000, mark);
    await until(() => d.messages.at(-1)?.type === "captions" && d.messages.at(-1).on === false);

    mark = c.messages.length;
    d.socket.write(encodeControl({ type: "set-captions", on: true }));
    d.socket.write(encodeControl({ type: "set-captions", on: true })); // a double click doesn't restart it
    await c.waitFor(m => m.type === "state" && m.state.state === "running", 60_000, mark);
    await until(() => d.messages.at(-1)?.type === "captions" && d.messages.at(-1).on === true);
    assert.equal(c.messages.slice(mark).filter(m => m.type === "state" && m.state.state === "starting").length, 1);
    d.socket.destroy();
    c.ws.close();
});

/** Plugin 0.6+: a request over the Discord connection, answered by id. */
function requester(d) {
    let next = 1;
    return (cmd, params = {}) => {
        const id = next++;
        d.socket.write(encodeControl({ type: "request", id, cmd, args: params }));
        return until(() => d.messages.some(m => m.type === "response" && m.id === id))
            .then(() => d.messages.find(m => m.type === "response" && m.id === id));
    };
}

test("without the app's token, the plugin gets captions but not settings or history", async () => {
    const d = fakeDiscord();
    await d.ready;
    d.socket.write(encodeControl({ type: "hello", plugin: "0.6.0", token: "0".repeat(64) }));
    await until(() => d.messages.some(m => m.type === "hello"));
    assert.equal(d.messages.find(m => m.type === "hello").authed, false);
    const res = await requester(d)("state");
    assert.equal(res.ok, false);
    assert.match(res.error, /token/);
    assert.equal(JSON.stringify(d.messages).includes("deepgramKey"), false);
    d.socket.destroy();
});

test("with the app's token, the plugin reads and changes settings, and reads history", async () => {
    const token = readFileSync(join(dataDir, "plugin-token"), "utf8").trim();
    assert.match(token, /^[0-9a-f]{64}$/);
    const d = fakeDiscord();
    await d.ready;
    d.socket.write(encodeControl({ type: "hello", plugin: "0.6.0", token }));
    await until(() => d.messages.some(m => m.type === "hello"));
    const hello = d.messages.find(m => m.type === "hello");
    assert.equal(hello.authed, true);
    assert.match(hello.app, /^\d+\.\d+\.\d+$/);
    const ask = requester(d);

    const state = await ask("state");
    assert.equal(state.ok, true);
    assert.equal(state.result.version, hello.app);
    assert.ok(state.result.models.some(m => m.kind === "speech"));
    assert.ok(Array.isArray(state.result.sessions));

    // A key goes in, only its last four characters come back, and the change is announced.
    const mark = d.messages.length;
    const saved = await ask("save", { settings: { deepgramKey: "plugin-key-9876", saveSessions: true } });
    assert.equal(saved.ok, true);
    assert.equal(saved.result.keyHint, "9876");
    await until(() => d.messages.slice(mark).some(m => m.type === "app" && m.msg.type === "settings"));
    assert.equal(JSON.stringify(d.messages).includes("plugin-key"), false);
    assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).deepgramKey, "plugin-key-9876");

    const list = await ask("list-sessions");
    assert.equal(list.ok, true);
    if (list.result.length) {
        const one = await ask("load-session", { id: list.result[0].id });
        assert.equal(one.ok, true);
        assert.ok(Array.isArray(one.result.lines));
    }
    const missing = await ask("load-session", { id: "2000/2000-01-01/nothing" });
    assert.equal(missing.ok, false);
    const search = await ask("search", { query: "zzzz-not-said" });
    assert.deepEqual(search.result, []);
    assert.equal((await ask("no-such-thing")).ok, false);

    // The app remembers the plugin's version, for updates that need a newer plugin.
    await until(() => existsSync(join(dataDir, "plugin-version.txt")));
    assert.equal(readFileSync(join(dataDir, "plugin-version.txt"), "utf8"), "0.6.0");
    await ask("save", { clearKey: true, settings: {} });
    d.socket.destroy();
});
