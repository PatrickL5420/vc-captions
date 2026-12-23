// Session recording rules: segments, "captions started/stopped" markers, merging
// sessions of the same channel, Discord reloads, chat messages and the read position.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { Recorder } from "../core/recorder.mjs";

const MERGE = 300;
const GRACE = 120;
const sleep = ms => new Promise(r => setTimeout(r, ms));

function setup({ recordAudio = () => false } = {}) {
    const root = mkdtempSync(join(tmpdir(), "vcc-rec-"));
    const service = new EventEmitter();
    service.state = "stopped";
    const rec = new Recorder(service, root, { mergeMs: MERGE, graceMs: GRACE, recordAudio });
    const sessions = [];
    rec.on("session", s => { if (s && !sessions.includes(s.id)) sessions.push(s.id); });
    let t = Date.now();
    const at = () => (t += 1000);
    const captions = on => { service.state = on ? "running" : "stopped"; service.emit("state", { state: service.state }); };
    const call = id => service.emit("discord", { connected: true, channel: id ? { id, name: `ch${id}`, guildId: "9", guildName: "S" } : null });
    const say = text => service.emit("caption", { final: true, userId: "1", name: "Mira", text, at: at() });
    const lines = id => readFileSync(join(root, ...id.split("/"), "transcript.jsonl"), "utf8").trim().split("\n").map(l => JSON.parse(l));
    const shape = id => lines(id).map(l => l.event ? `[${l.event}]` : l.message ? `msg:${l.text}` : l.text);
    return { rec, service, sessions, captions, call, say, lines, shape, at, root };
}

test("stopping and starting captions in the same call keeps one session, with markers", async () => {
    const s = setup();
    s.call("100");
    s.captions(true);
    s.say("one");
    s.captions(false);
    s.captions(true);
    s.say("two");
    s.captions(false);
    s.rec.close();
    assert.equal(s.sessions.length, 1);
    assert.deepEqual(s.shape(s.sessions[0]), ["[started]", "one", "[stopped]", "[started]", "two", "[stopped]"]);
});

test("captions turned on and off in silence leave no session", () => {
    const s = setup();
    s.call("100");
    s.captions(true);
    s.captions(false);
    s.rec.close();
    assert.equal(s.sessions.length, 0);
});

test("leaving and rejoining the same channel within the window continues the session", async () => {
    const s = setup();
    s.captions(true);
    s.call("100");
    s.say("before");
    s.call(null); // left
    await sleep(MERGE / 3);
    s.call("100"); // back
    s.say("after");
    s.rec.close();
    assert.equal(s.sessions.length, 1);
    assert.deepEqual(s.shape(s.sessions[0]), ["[started]", "before", "[stopped]", "[started]", "after", "[stopped]"]);
});

test("another channel, or coming back too late, starts a new session", async () => {
    const s = setup();
    s.captions(true);
    s.call("100");
    s.say("in 100");
    s.call("200"); // straight to another channel
    s.say("in 200");
    s.call(null);
    await sleep(MERGE + 150); // gone longer than the window
    s.call("200");
    s.say("200 again");
    s.rec.close();
    assert.equal(s.sessions.length, 3);
    assert.deepEqual(s.shape(s.sessions[0]), ["[started]", "in 100", "[stopped]"]);
    assert.deepEqual(s.shape(s.sessions[1]), ["[started]", "in 200", "[stopped]"]);
    // The ended session's end time is when captions stopped, not when the window ran out.
    const meta = JSON.parse(readFileSync(join(s.root, ...s.sessions[1].split("/"), "session.json"), "utf8"));
    assert.equal(meta.end, meta.lastStopped);
});

test("a Discord reload in the same call isn't a stop", async () => {
    const s = setup();
    s.captions(true);
    s.call("100");
    s.say("one");
    s.service.emit("discord", { connected: false, channel: null });
    await sleep(GRACE / 3);
    s.call("100");
    s.say("two");
    s.rec.close();
    assert.equal(s.sessions.length, 1);
    assert.deepEqual(s.shape(s.sessions[0]), ["[started]", "one", "two", "[stopped]"]);
});

test("chat messages are saved while captions record, and the read position is kept", () => {
    const s = setup();
    const msg = text => ({ at: s.at(), userId: "2", name: "Jo", text, message: { id: "5", channelId: "100", guildId: "9", channelName: "ch100 chat", attachments: [] } });
    s.call("100");
    assert.equal(s.rec.addMessage(msg("captions off")), false, "not saved while captions are off");
    s.captions(true);
    assert.equal(s.rec.addMessage(msg("hello")), true);
    s.say("hi Jo");
    const readAt = s.at();
    assert.equal(s.rec.markRead(readAt), true);
    s.rec.markRead(readAt - 5000); // never goes back
    s.rec.flush();
    const id = s.sessions[0];
    assert.deepEqual(s.shape(id), ["[started]", "msg:hello", "hi Jo"]);
    assert.equal(s.lines(id)[1].message.channelName, "ch100 chat");
    const meta = JSON.parse(readFileSync(join(s.root, ...id.split("/"), "session.json"), "utf8"));
    assert.equal(meta.readUpTo, readAt);
    assert.equal(meta.lines, 2, "markers aren't counted as lines");
    s.rec.close();
});

test("the open session says whether it's recording right now", async () => {
    const s = setup();
    const seen = [];
    s.rec.on("session", m => seen.push(m?.recording ?? null));
    s.call("100");
    s.captions(true);
    s.say("one");
    assert.equal(s.rec.current().recording, true);
    s.captions(false); // stopped, still in the call: the session waits, not recording
    assert.equal(s.rec.current().recording, false);
    s.captions(true);
    assert.equal(s.rec.current().recording, true);
    s.call(null); // left the call
    assert.equal(s.rec.current().recording, false);
    assert.deepEqual(seen.slice(-4), [true, false, true, false]);
    await sleep(MERGE + 100);
    assert.equal(s.rec.current(), null);
    s.rec.close();
});

test("joins and leaves are saved with the call, yours from before captions started too", async () => {
    const s = setup();
    const p = (userId, name, presence, self = false) => s.rec.addPresence({ at: s.at(), userId, name, avatar: null, presence, self });
    assert.equal(p("1", "Mira", "joined"), false, "not in a call: nothing to save");
    s.call("100");
    p("9", "Me", "joined", true); // you join; captions aren't on yet
    p("2", "Jo Park", "joined");
    s.captions(true);
    s.say("hello");
    p("2", "Jo Park", "left");
    p("9", "Me", "left", true);
    s.call(null);
    const id = s.sessions[0];
    assert.deepEqual(s.lines(id).map(l => l.presence ? `${l.name} ${l.presence}${l.self ? " (you)" : ""}` : l.event ? `[${l.event}]` : l.text),
        ["Me joined (you)", "Jo Park joined", "[started]", "hello", "Jo Park left", "Me left (you)", "[stopped]"]);
    assert.match(readFileSync(join(s.root, ...id.split("/"), "transcript.txt"), "utf8"), /Jo Park joined the call/);
    // A call where captions never ran leaves no session behind.
    s.call("200");
    p("9", "Me", "joined", true);
    s.call(null);
    await sleep(MERGE + 100);
    assert.equal(s.sessions.length, 1);
    s.rec.close();
});

test("mutes, deafens, streams and cameras are saved like joins", async () => {
    const s = setup();
    const p = (userId, name, presence, self = false) => s.rec.addPresence({ at: s.at(), userId, name, avatar: null, presence, self });
    s.call("100");
    s.captions(true);
    s.say("hello");
    for (const kind of ["muted", "unmuted", "deafened", "undeafened", "streaming", "stream-ended", "camera-on"]) p("2", "Jo Park", kind);
    p("9", "Me", "camera-off", true);
    s.call(null);
    const id = s.sessions[0];
    assert.deepEqual(s.lines(id).filter(l => l.presence).map(l => l.presence), ["muted", "unmuted", "deafened", "undeafened", "streaming", "stream-ended", "camera-on", "camera-off"]);
    const txt = readFileSync(join(s.root, ...id.split("/"), "transcript.txt"), "utf8");
    assert.match(txt, /Jo Park started streaming/);
    assert.match(txt, /Jo Park turned on their camera/);
    assert.match(txt, /You turned off your camera/);
    s.rec.close();
});

test("recorded clips are kept only with recording on, in a call, while captions record", () => {
    let on = false;
    const s = setup({ recordAudio: () => on });
    const clip = () => s.rec.addClip({ userId: "1", start: s.at(), end: s.at(), data: Buffer.from("ogg") });
    s.call("100");
    s.captions(true);
    assert.equal(clip(), null, "recording voice is off");
    on = true;
    s.say("hello");
    const kept = clip();
    assert.ok(kept && kept.session === s.sessions[0] && /^\d+-1\.ogg$/.test(kept.file));
    s.captions(false);
    assert.ok(clip(), "the last utterance, finishing just after captions stop, still belongs to the call");
    s.call(null);
    assert.equal(clip(), null, "not in a call");
    assert.equal(s.rec.store.readClips(s.sessions[0]).length, 2);
    s.rec.close();
});

test("caption lines and clips keep where they are in the speaker's audio", () => {
    const s = setup({ recordAudio: () => true });
    s.call("100");
    s.captions(true);
    s.service.emit("caption", { final: true, userId: "1", name: "Mira", text: "first", at: s.at(), from: 0, to: 24000 });
    s.service.emit("caption", { final: true, userId: "1", name: "Mira", text: "second", at: s.at(), from: 24000, to: 40000 });
    s.service.emit("caption", { final: true, userId: "1", name: "Mira", text: "no position", at: s.at() });
    s.rec.addClip({ userId: "1", start: s.at(), end: s.at(), data: Buffer.from("ogg"), fromSample: 0, samples: 40000 });
    const id = s.sessions[0];
    const said = s.lines(id).filter(l => l.text);
    assert.deepEqual(said.map(l => [l.text, l.from, l.to]), [["first", 0, 24000], ["second", 24000, 40000], ["no position", undefined, undefined]]);
    const [clip] = s.rec.store.readClips(id);
    assert.equal(clip.fromSample, 0);
    assert.equal(clip.samples, 40000);
    s.rec.close();
});
