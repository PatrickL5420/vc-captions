// Tests for the app (app.mjs) through the only ways in: the Discord plugin's connection
// (captions, and with the app's token: settings, models, sessions, updates) and the
// status port (/health).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { isInstalled, modelDir } from "../core/models.mjs";
import { encodeAudio, encodeControl } from "../protocol.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const STATUS = 7396;
const CAPTIONS = 7397;
const dataDir = mkdtempSync(join(tmpdir(), "vcc-app-"));
const settingsFile = join(dataDir, "settings.json");
const hasModel = isInstalled("standard");
let app;
let fakeGitHub;

const until = async (check, ms = 10_000) => {
    const end = Date.now() + ms;
    while (!(await check())) {
        if (Date.now() > end) throw new Error("timed out");
        await new Promise(r => setTimeout(r, 50));
    }
};

const portOpen = port => new Promise(r => {
    const s = connect({ host: "127.0.0.1", port }, () => { s.destroy(); r(true); });
    s.on("error", () => r(false));
});

before(async () => {
    // A fake GitHub with a newer app release that needs a plugin newer than any here.
    fakeGitHub = createServer((req, res) => {
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify([{ tag_name: "app-v99.0.0", html_url: "https://example.invalid/r", body: "Requires plugin 99.0.0 or newer.", assets: [] }]));
    });
    await new Promise(r => fakeGitHub.listen(0, "127.0.0.1", r));

    mkdirSync(dataDir, { recursive: true });
    writeFileSync(settingsFile, JSON.stringify({ engine: "local", model: "standard", port: CAPTIONS, saveSessions: true, autoStart: hasModel, checkUpdates: false, punctuation: false }));
    app = spawn(process.execPath, ["app.mjs", "--no-open", "--gui-port", String(STATUS)], {
        cwd: root,
        env: { ...process.env, VC_CAPTIONS_DATA: dataDir, VC_CAPTIONS_UPDATE_API: `http://127.0.0.1:${fakeGitHub.address().port}` },
    });
    let out = "";
    const exited = new Promise((_, reject) => app.on("exit", code => reject(new Error(`app exited (${code}):\n${out}`))));
    app.stdout.on("data", d => { out += d; });
    app.stderr.on("data", d => { out += d; });
    // Up once the plugin connection (opened after the status port) accepts connections.
    await Promise.race([until(() => portOpen(CAPTIONS), 30_000), exited]);
});

after(() => {
    app?.kill();
    fakeGitHub?.close();
});

/** Pretends to be the plugin in Vesktop. With hello, it says its version (and token). */
async function plugin({ hello = true, token = readFileSync(join(dataDir, "plugin-token"), "utf8").trim(), version = "1.0.0" } = {}) {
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
    await new Promise((res, rej) => { socket.once("connect", res); socket.once("error", rej); });
    if (hello) {
        socket.write(encodeControl({ type: "hello", plugin: version, token }));
        await until(() => messages.some(m => m.type === "hello"));
    }
    let next = 1;
    const ask = async (cmd, args = {}) => {
        const id = next++;
        socket.write(encodeControl({ type: "request", id, cmd, args }));
        await until(() => messages.some(m => m.type === "response" && m.id === id));
        return messages.find(m => m.type === "response" && m.id === id);
    };
    const pushed = (type, from = 0) => messages.slice(from).filter(m => m.type === "app" && m.msg.type === type).map(m => m.msg);
    const captionsOn = () => messages.filter(m => m.type === "captions").at(-1)?.on;
    return { socket, messages, ask, pushed, captionsOn, hello: messages.find(m => m.type === "hello") };
}

function get(path, host = `127.0.0.1:${STATUS}`) {
    return new Promise((resolve, reject) => {
        request({ host: "127.0.0.1", port: STATUS, path, headers: { Host: host } }, res => {
            let body = "";
            res.on("data", d => { body += d; });
            res.on("end", () => resolve({ status: res.statusCode, body }));
        }).on("error", reject).end();
    });
}

test("the status port only answers /health, and only to its own host name", async () => {
    const health = await get("/health");
    assert.equal(health.status, 200);
    assert.equal(JSON.parse(health.body).app, "vc-captions");
    assert.equal((await get("/")).status, 404, "there's no page any more");
    assert.equal((await get("/ws")).status, 404);
    // Reached through another host name (DNS rebinding): refused.
    assert.equal((await get("/health", "attacker.example")).status, 403);
});

test("without the app's token, the plugin gets captions but not settings or history", async () => {
    const p = await plugin({ token: "0".repeat(64) });
    assert.equal(p.hello.authed, false);
    await until(() => p.messages.some(m => m.type === "captions"));
    const res = await p.ask("state");
    assert.equal(res.ok, false);
    assert.match(res.error, /token/);
    assert.equal(JSON.stringify(p.messages).includes("deepgramKey"), false);
    p.socket.destroy();
});

test("with the app's token, the plugin reads and changes settings", async () => {
    const p = await plugin();
    assert.equal(p.hello.authed, true);
    assert.match(p.hello.app, /^\d+\.\d+\.\d+$/);

    const state = await p.ask("state");
    assert.equal(state.ok, true);
    assert.equal(state.result.version, p.hello.app);
    assert.equal(state.result.settings.engine, "local");
    assert.deepEqual(state.result.models.map(m => m.kind), ["speech", "speech", "speech", "punctuation", "refine"]);
    assert.ok(state.result.models.every(m => typeof m.description === "string"));

    // A key goes in, only its last four characters come back, and the change is announced.
    const mark = p.messages.length;
    const saved = await p.ask("save", { settings: { deepgramKey: "plugin-key-9876" } });
    assert.equal(saved.result.keyHint, "9876");
    await until(() => p.pushed("settings", mark).length > 0);
    assert.equal(JSON.stringify(p.messages).includes("plugin-key"), false);
    assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).deepgramKey, "plugin-key-9876");
    await p.ask("save", { clearKey: true, settings: {} });
    assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).deepgramKey, "");

    // The Recap (Groq) key works the same way, and Recap without one says what to do.
    const mark2 = p.messages.length;
    const recapSaved = await p.ask("save", { settings: { groqKey: "gsk_plugin-5432" } });
    assert.equal(recapSaved.result.recapKeyHint, "5432");
    await until(() => p.pushed("settings", mark2).length > 0);
    assert.equal(JSON.stringify(p.messages).includes("gsk_plugin"), false);
    assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).groqKey, "gsk_plugin-5432");
    // Each service keeps its own key; switching services keeps them all.
    const both = await p.ask("save", { settings: { recapProvider: "gemini", geminiKey: "AIza-gem-1111" } });
    assert.deepEqual(both.result.recapKeys, { groq: "5432", gemini: "1111" });
    assert.equal(both.result.recapKeyHint, "1111");
    assert.equal(JSON.stringify(p.messages).includes("AIza-gem"), false);
    await p.ask("save", { clearRecapKey: "gemini", settings: { recapProvider: "groq" } });
    assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).geminiKey, "");
    assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).groqKey, "gsk_plugin-5432");
    await p.ask("save", { clearRecapKey: true, settings: {} });
    assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).groqKey, "");
    // Recorded voice is off unless turned on: a clip isn't kept. A malformed one is refused.
    const clip = { userId: "123456789012345678", start: Date.now() - 2000, end: Date.now(), data: Buffer.from([1, 2, 3]).toString("base64"), sizes: [3], durations: [20000] };
    assert.equal((await p.ask("add-clip", clip)).result, null);
    assert.equal((await p.ask("add-clip", { ...clip, sizes: [5] })).ok, false);
    assert.equal((await p.ask("read-clip", { id: "2000/2000-01-01/x", file: "../../settings.json" })).ok, false);
    assert.equal(JSON.parse(readFileSync(settingsFile, "utf8")).recordAudio ?? false, false);
    const noKey = await p.ask("recap", { lines: [{ t: Date.now(), name: "Mira", text: "hello" }] });
    assert.equal(noKey.ok, false);
    assert.match(noKey.error, /Groq API key/);

    assert.equal((await p.ask("load-session", { id: "2000/2000-01-01/nothing" })).ok, false);
    assert.equal((await p.ask("load-session", { id: "../settings.json" })).ok, false);
    assert.deepEqual((await p.ask("search", { query: "zzzz-not-said" })).result, []);
    assert.equal((await p.ask("no-such-thing")).ok, false);
    p.socket.destroy();
});

test("remembers the plugin's version, and an update that needs a newer plugin waits", async () => {
    const versionFile = join(dataDir, "plugin-version.txt");
    const recorded = () => existsSync(versionFile) ? readFileSync(versionFile, "utf8") : "";
    // A plugin from before 0.6 never says hello: recorded as 0.0.0 after a few seconds.
    const old = await plugin({ hello: false });
    await until(() => recorded() === "0.0.0", 10_000);
    old.socket.destroy();

    const p = await plugin({ version: "1.0.0" });
    await until(() => recorded() === "1.0.0");
    const checked = await p.ask("check-update");
    assert.equal(checked.result.info.latest, "99.0.0");
    assert.equal(checked.result.needsPlugin, "99.0.0");
    const mark = p.messages.length;
    await p.ask("install-update");
    await until(() => p.pushed("update", mark).some(u => /plugin 99\.0\.0/.test(u.update.error)));
    p.socket.destroy();
});

test("a call is saved as a session the plugin can list, read and search", { skip: !hasModel && "model not downloaded" }, async () => {
    const p = await plugin();
    await until(() => p.captionsOn() === true, 60_000);

    p.socket.write(encodeControl({ type: "voice", channel: { id: "20", name: "Lounge", guildId: "30", guildName: "Night Owls" } }));
    p.socket.write(encodeControl({ type: "name", userId: "1234", name: "Mira" }));
    const wav = readFileSync(join(modelDir("standard"), "test_wavs", "0.wav"));
    const pcm = new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length - (wav.length - 44) % 2));
    for (let off = 0; off < pcm.length; off += 1600) p.socket.write(encodeAudio("1234", pcm.subarray(off, off + 1600)));
    p.socket.write(encodeControl({ type: "utterance-end", userId: "1234" }));

    // The caption comes back to the plugin, and the session is announced.
    await until(() => p.messages.some(m => m.type === "caption" && m.final && /yellow lamps/i.test(m.text)), 60_000);
    await until(() => p.pushed("session").some(s => s.session));
    const started = p.pushed("session").find(s => s.session).session;
    assert.equal(started.title, "Night Owls - Lounge");

    // Folder layout: sessions/<year>/<date>/<time> <server - channel>/
    const id = started.id;
    assert.match(id, /^\d{4}\/\d{4}-\d{2}-\d{2}\/\d{2}-\d{2}-\d{2} Night Owls - Lounge$/);
    const dir = join(dataDir, "sessions", ...id.split("/"));
    await until(() => existsSync(join(dir, "transcript.jsonl")) && readFileSync(join(dir, "transcript.jsonl"), "utf8").includes("Mira"));
    // (A .tmp file can exist for a moment while session.json is saved.)
    assert.deepEqual(readdirSync(dir).filter(f => !f.endsWith(".tmp")).sort(), ["session.json", "transcript.jsonl", "transcript.txt"]);
    assert.match(readFileSync(join(dir, "transcript.txt"), "utf8"), /\] Mira: .*yellow lamps/i);

    // A chat message shown in the plugin's Live tab is saved with the session, and so is
    // how far you've read.
    const sent = await p.ask("add-message", {
        at: Date.now(), userId: "5678", name: "Jo", text: "link in chat",
        message: { id: "4242", channelId: "20", guildId: "30", channelName: "Lounge chat", attachments: [{ name: "a.png", url: "https://evil.example/x.png", image: true }] },
    });
    assert.equal(sent.result, true);
    assert.equal((await p.ask("add-message", { userId: "x", message: {} })).ok, false, "bad input is refused");
    const readAt = Date.now();
    assert.equal((await p.ask("mark-read", { t: readAt })).result, true);

    const list = await p.ask("list-sessions");
    assert.ok(list.result.some(s => s.id === id));
    await until(async () => (await p.ask("load-session", { id })).result.meta.readUpTo === readAt);
    const loaded = await p.ask("load-session", { id });
    const kinds = loaded.result.lines.map(l => l.event ? `[${l.event}]` : l.message ? "message" : "caption");
    assert.deepEqual(kinds, ["[started]", "caption", "message"]);
    assert.equal(loaded.result.lines[2].message.attachments[0].url, "", "only Discord's own image servers are kept");
    assert.equal(loaded.result.meta.participants["1234"], "Mira");
    const found = await p.ask("search", { query: "LAMPS" });
    assert.equal(found.result.length, 1);
    assert.equal(found.result[0].session, id);
    p.socket.destroy();
});

test("the Transcribe button in Discord turns captions off and on", { skip: !hasModel && "model not downloaded" }, async () => {
    const p = await plugin();
    await until(() => p.captionsOn() === true, 60_000);

    p.socket.write(encodeControl({ type: "set-captions", on: false }));
    await until(() => p.captionsOn() === false);

    const mark = p.messages.length;
    p.socket.write(encodeControl({ type: "set-captions", on: true }));
    p.socket.write(encodeControl({ type: "set-captions", on: true })); // a double click doesn't restart it
    await until(() => p.captionsOn() === true, 60_000);
    const states = p.pushed("state", mark).map(s => s.state.state);
    assert.equal(states.filter(s => s === "starting").length, 1);
    p.socket.destroy();
});
