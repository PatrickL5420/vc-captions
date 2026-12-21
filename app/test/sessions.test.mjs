// Session storage: folder layout, reading back, search, and crash recovery.
import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { SessionStore } from "../core/sessions.mjs";

const fresh = () => new SessionStore(join(mkdtempSync(join(tmpdir(), "vcc-sessions-")), "sessions"));
const start = new Date(2026, 4, 9, 21, 5, 7).getTime();

test("each call gets its own dated folder with readable files", () => {
    const store = fresh();
    const s = store.create({ channel: { name: "General", guildName: "My: Server?" }, start, engine: "test" });
    assert.equal(s.meta.id, "2026/2026-05-09/21-05-07 My Server - General");
    store.addLine(s, { at: start + 1000, userId: "1", name: "Mira", text: "hello there" });
    store.addLine(s, { at: start + 2000, userId: "2", name: "Sam", text: "hi Mira" });
    store.end(s, start + 60_000);

    const dir = store.dirFor(s.meta.id);
    const meta = JSON.parse(readFileSync(join(dir, "session.json"), "utf8"));
    assert.equal(meta.lines, 2);
    assert.equal(meta.end, start + 60_000);
    assert.deepEqual(meta.participants, { 1: "Mira", 2: "Sam" });
    const txt = readFileSync(join(dir, "transcript.txt"), "utf8");
    assert.match(txt, /^My: Server\? - General\n/);
    assert.match(txt, /\] Mira: hello there\n/);
    assert.match(txt, /Ended /);

    // A second call in the same second gets its own folder.
    const again = store.create({ channel: { name: "General", guildName: "My: Server?" }, start });
    assert.equal(again.meta.id, `${s.meta.id} (2)`);
});

test("lists newest first, reads lines back and searches every session", async () => {
    const store = fresh();
    const a = store.create({ channel: { name: "Old" }, start });
    store.addLine(a, { at: start, userId: "1", name: "Mira", text: "the build is green" });
    store.end(a, start + 1000);
    const b = store.create({ channel: { name: "New" }, start: start + 86_400_000 });
    store.addLine(b, { at: start + 86_400_000, userId: "2", name: "Sam", text: "Green light for release" });
    store.end(b, start + 86_401_000);

    assert.deepEqual(store.list().map(m => m.title), ["New", "Old"]);
    assert.equal(store.read(a.meta.id)[0].text, "the build is green");

    const hits = await store.search("GREEN");
    assert.deepEqual(hits.map(h => h.title), ["New", "Old"]);
    assert.equal((await store.search("sam")).length, 1, "matches speaker names too");
    assert.deepEqual(await store.search("   "), []);

    // A newer search stops an older one that is still running.
    const [older, newer] = await Promise.all([store.search("green"), store.search("build")]);
    assert.ok(older === null || older.length === 2);
    assert.equal(newer.length, 1);
});

test("refuses ids that point outside the sessions folder", () => {
    const store = fresh();
    assert.throws(() => store.dirFor("../settings.json"));
    assert.throws(() => store.dirFor("2026/../../x"));
});

test("recovers a session a crash left open and skips a half-written line", () => {
    const store = fresh();
    const s = store.create({ channel: { name: "Lounge" }, start });
    store.addLine(s, { at: start + 5000, userId: "1", name: "Mira", text: "still here" });
    // Simulate a crash: session.json never got the line, and the last write was cut off.
    appendFileSync(join(s.dir, "transcript.jsonl"), '{"t":123,"userId":"1","na');

    assert.equal(store.read(s.meta.id).length, 1);
    assert.equal(store.recover(), 1);
    const meta = store.list()[0];
    assert.equal(meta.end, start + 5000);
    assert.equal(meta.lines, 1);
    assert.equal(meta.recovered, true);
    assert.equal(store.recover(), 0, "already closed");
    assert.ok(existsSync(join(s.dir, "transcript.txt")));
});

test("a call's recap is saved with it (plus a readable copy), read back, and deleted", () => {
    const store = fresh();
    const s = store.create({ channel: { id: "1", name: "General", guildId: "2", guildName: "Owls" } });
    const id = s.meta.id;
    assert.equal(store.readRecap(id), null);
    const t = Date.UTC(2026, 0, 1, 14, 0);
    const saved = store.saveRecap(id, {
        style: "detailed", title: "the whole call", covered: 40, total: 90,
        parts: [{ from: t, to: t + 60_000, bullets: [{ text: "Mira and Jo plan tennis on Saturday", keys: [0, 3, "x", -1] }, { text: "  " }] }],
        extra: "ignored",
    });
    assert.deepEqual(saved.parts[0].bullets, [{ text: "Mira and Jo plan tennis on Saturday", keys: [0, 3] }]);
    assert.equal(saved.extra, undefined);
    const back = store.readRecap(id);
    assert.equal(back.style, "detailed");
    assert.deepEqual(back.parts, saved.parts);
    const txt = readFileSync(join(store.dirFor(id), "recap.txt"), "utf8");
    assert.match(txt, /- Mira and Jo plan tennis on Saturday/);
    assert.match(txt, /Covers the first 40 of 90 lines/);
    assert.throws(() => store.saveRecap(id, { parts: [] }), /no recap/);
    assert.throws(() => store.saveRecap("2000/nope/missing", saved), /isn't there/);
    assert.throws(() => store.saveRecap("../x", saved), /Bad session id/);
    store.deleteRecap(id);
    assert.equal(store.readRecap(id), null);
    assert.equal(existsSync(join(store.dirFor(id), "recap.txt")), false);
});

test("recorded voice: clips are saved with a call, read back, deleted, and kept within limits", () => {
    const store = fresh();
    const day = 86_400_000, now = Date.UTC(2026, 5, 1);
    const call = start => { const s = store.create({ channel: { id: "1", name: "General", guildId: "2", guildName: "Owls" }, start }); store.end(s, start + 60_000); store.flush(s); return s; };
    const old = call(now - 40 * day), mid = call(now - 5 * day), recent = call(now - 1 * day);
    const ogg = n => Buffer.alloc(n, 1);
    for (const s of [old, mid, recent]) {
        store.addClip(s, { userId: "42", start: s.meta.start + 1000, end: s.meta.start + 3000, data: ogg(1000) });
        store.flush(s);
    }
    assert.deepEqual(store.readClips(mid.meta.id).map(c => c.file), [`${mid.meta.start + 1000}-42.ogg`]);
    assert.equal(store.readClip(mid.meta.id, `${mid.meta.start + 1000}-42.ogg`).length, 1000);
    assert.throws(() => store.readClip(mid.meta.id, "../session.json"), /Bad clip/);
    // Older than 30 days: deleted. Then oldest first past the size limit (1,500 bytes): mid.
    assert.equal(store.pruneAudio({ keepDays: 30, maxBytes: 1500, keep: recent.meta.id, now }), 2);
    assert.deepEqual([old, mid, recent].map(s => store.readClips(s.meta.id).length), [0, 0, 1]);
    // The captions stay; deleting a call's audio by hand works too.
    assert.ok(existsSync(join(store.dirFor(old.meta.id), "session.json")));
    store.deleteAudio(recent.meta.id);
    assert.equal(store.readClips(recent.meta.id).length, 0);
});
