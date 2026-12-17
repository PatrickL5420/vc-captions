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
