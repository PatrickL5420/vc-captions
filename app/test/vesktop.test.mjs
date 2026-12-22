// Setting Vesktop up for VoiceCaptions, against fake Vesktop folders and a fake release.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const tmp = mkdtempSync(join(tmpdir(), "vcc-vesktop-"));
const vesktopData = join(tmp, "vesktop");
const root = join(tmp, "VoiceCaptions");
process.env.VC_VESKTOP_DATA = vesktopData;
process.env.VC_CAPTIONS_DATA = join(tmp, "data");

let server;
let installer = Buffer.from("pretend installer");
let v;
before(async () => {
    server = createServer((req, res) => {
        if (req.url === "/latest.yml") {
            const sha = createHash("sha512").update(installer).digest("base64");
            res.end(`version: 9.9.9\nfiles:\n  - url: Vesktop-Setup-9.9.9.exe\n    sha512: ${sha}\npath: Vesktop-Setup-9.9.9.exe\nsha512: ${sha}\n`);
        } else if (req.url === "/Vesktop-Setup-9.9.9.exe") {
            res.end(installer);
        } else res.writeHead(404).end();
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    process.env.VC_VESKTOP_RELEASES = `http://127.0.0.1:${server.address().port}`;
    v = await import("../core/vesktop.mjs");
});
after(() => server?.close());

const json = f => JSON.parse(readFileSync(f, "utf8"));

test("copies the plugin build into place once per version", () => {
    const from = join(tmp, "build");
    mkdirSync(from, { recursive: true });
    writeFileSync(join(from, "vencordDesktopMain.js"), "// v1");
    const to = join(root, "vencord");
    assert.equal(v.syncVencord(from, to, "2.0.0"), true);
    assert.equal(readFileSync(join(to, "vencordDesktopMain.js"), "utf8"), "// v1");
    assert.equal(v.vencordVersion(to), "2.0.0");
    assert.equal(v.syncVencord(from, to, "2.0.0"), false, "same version: nothing to do");
    writeFileSync(join(from, "vencordDesktopMain.js"), "// v2");
    assert.equal(v.syncVencord(from, to, "2.0.1"), true);
    assert.equal(readFileSync(join(to, "vencordDesktopMain.js"), "utf8"), "// v2");
    assert.equal(existsSync(`${to}.old`) || existsSync(`${to}.next`), false);
});

test("points Vesktop at the build, turns the plugin on, and undoes it on uninstall", () => {
    mkdirSync(join(vesktopData, "settings"), { recursive: true });
    writeFileSync(join(vesktopData, "state.json"), JSON.stringify({ windowBounds: { x: 1 }, vencordDir: "C:/my/own/vencord" }));
    writeFileSync(join(vesktopData, "settings", "settings.json"), JSON.stringify({ themeLinks: ["a"], plugins: { Other: { enabled: true }, VoiceCaptions: { enabled: false, fontSize: 30 } } }));
    const dir = join(root, "vencord");

    assert.equal(v.pointVesktopAt(dir), true);
    assert.equal(v.pointVesktopAt(dir), false);
    assert.equal(v.vesktopUses(dir), true);
    assert.deepEqual(json(join(vesktopData, "state.json")).windowBounds, { x: 1 }, "the rest of Vesktop's state is kept");

    assert.equal(v.enablePlugin(), true);
    const s = json(join(vesktopData, "settings", "settings.json"));
    assert.deepEqual(s.plugins.VoiceCaptions, { enabled: true, fontSize: 30 }, "its other settings are kept");
    assert.deepEqual(s.plugins.Other, { enabled: true });
    assert.deepEqual(s.themeLinks, ["a"]);
    assert.equal(v.enablePlugin(), false);

    // The previous location no longer exists, so Vesktop goes back to its own Vencord.
    v.restoreVesktop(dir);
    const state = json(join(vesktopData, "state.json"));
    assert.equal("vencordDir" in state, false);
    assert.deepEqual(state.windowBounds, { x: 1 });
});

test("a previous Vencord Location that still exists is put back", () => {
    const own = join(tmp, "own-vencord");
    mkdirSync(own, { recursive: true });
    writeFileSync(join(vesktopData, "state.json"), JSON.stringify({ vencordDir: own }));
    v.pointVesktopAt(join(root, "vencord"));
    v.restoreVesktop(join(root, "vencord"));
    assert.equal(json(join(vesktopData, "state.json")).vencordDir, own);
});

test("installs Vesktop only if its installer matches the release's SHA-512", async () => {
    let ran = null;
    const version = await v.installVesktop({ run: async file => { ran = readFileSync(file, "utf8"); }, waitMs: 0 });
    assert.equal(version, "9.9.9");
    assert.equal(ran, "pretend installer");

    const good = installer;
    installer = Buffer.from("tampered installer");
    const yml = await (await fetch(`${process.env.VC_VESKTOP_RELEASES}/latest.yml`)).text();
    installer = good;
    // Serve the old checksum with a different file: refused, and nothing is run.
    const fake = createServer((req, res) => req.url === "/latest.yml" ? res.end(yml) : res.end(Buffer.from("something else")));
    await new Promise(r => fake.listen(0, "127.0.0.1", r));
    const before = process.env.VC_VESKTOP_RELEASES;
    try {
        process.env.VC_VESKTOP_RELEASES = `http://127.0.0.1:${fake.address().port}`;
        let ran2 = false;
        await assert.rejects(v.installVesktop({ run: async () => { ran2 = true; }, waitMs: 0 }), /checksum|damaged/i);
        assert.equal(ran2, false);
    } finally {
        process.env.VC_VESKTOP_RELEASES = before;
        fake.close();
    }
});

test("reads electron-builder's latest.yml and refuses odd file names", () => {
    assert.deepEqual(v.parseLatestYml("version: 1.7.2\npath: Vesktop-Setup-1.7.2.exe\nsha512: abc==\nreleaseDate: '2026-11-27'\n"), { path: "Vesktop-Setup-1.7.2.exe", sha512: "abc==", version: "1.7.2" });
    assert.throws(() => v.parseLatestYml("path: ../../evil.exe\nsha512: x\n"));
    assert.throws(() => v.parseLatestYml("version: 1\n"));
});

test("setup.mjs sets Vesktop up and uninstalling undoes it", async () => {
    const { spawnSync } = await import("node:child_process");
    const app = join(import.meta.dirname, "..");
    const fresh = join(tmp, "fresh-vesktop");
    const env = { ...process.env, VC_VESKTOP_DATA: fresh, VC_CAPTIONS_DATA: join(tmp, "data2"), VC_CAPTIONS_NO_LAUNCH: "1" };
    const run = (...a) => spawnSync(process.execPath, ["setup.mjs", "--root", root, ...a], { cwd: app, env, encoding: "utf8" });
    const r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(json(join(fresh, "state.json")).vencordDir, join(root, "vencord"));
    assert.equal(json(join(fresh, "settings", "settings.json")).plugins.VoiceCaptions.enabled, true);
    const u = run("--uninstall");
    assert.equal(u.status, 0, u.stdout + u.stderr);
    assert.equal("vencordDir" in json(join(fresh, "state.json")), false);
});

test("a portable Vesktop in use (settings beside its exe) is set up too, and given back its own on uninstall", async () => {
    const { spawnSync } = await import("node:child_process");
    const app = join(import.meta.dirname, "..");
    // A portable Vesktop: no "Uninstall Vesktop.exe" beside it, so its settings are in Data\,
    // where it still points at a hand-made folder with an old plugin.
    const portable = join(tmp, "PortableVesktop");
    const handMade = join(tmp, "my-old-vencord");
    mkdirSync(join(portable, "Data"), { recursive: true });
    mkdirSync(handMade, { recursive: true });
    writeFileSync(join(portable, "Vesktop.exe"), "");
    writeFileSync(join(portable, "Data", "state.json"), JSON.stringify({ vencordDir: handMade, firstLaunch: false }));
    assert.equal(v.dataDirForExe(join(portable, "Vesktop.exe")), join(portable, "Data"));
    // An installed one keeps the usual settings folder.
    writeFileSync(join(portable, "Uninstall Vesktop.exe"), "");
    assert.equal(v.dataDirForExe(join(portable, "Vesktop.exe")), vesktopData);
    rmSync(join(portable, "Uninstall Vesktop.exe"));

    const fresh = join(tmp, "vesktop-data-3");
    mkdirSync(fresh, { recursive: true });
    const root = join(tmp, "install-3");
    mkdirSync(join(root, "versions"), { recursive: true });
    const env = { ...process.env, VC_VESKTOP_DATA: fresh, VC_CAPTIONS_DATA: join(tmp, "data3"), VC_CAPTIONS_NO_LAUNCH: "1", VC_VESKTOP_RUNNING: join(portable, "Vesktop.exe") };
    const run = (...a) => spawnSync(process.execPath, ["setup.mjs", "--root", root, ...a], { cwd: app, env, encoding: "utf8" });
    const r = run();
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const state = json(join(portable, "Data", "state.json"));
    assert.equal(state.vencordDir, join(root, "vencord"), "the Vesktop in use loads the app's plugin");
    assert.equal(state.firstLaunch, false, "its other settings are kept");
    assert.equal(json(join(portable, "Data", "settings", "settings.json")).plugins.VoiceCaptions.enabled, true);
    assert.equal(json(join(fresh, "state.json")).vencordDir, join(root, "vencord"), "and the usual one too");

    const u = run("--uninstall");
    assert.equal(u.status, 0, u.stdout + u.stderr);
    assert.equal(json(join(portable, "Data", "state.json")).vencordDir, handMade, "its own folder is put back");
    assert.equal("vencordDir" in json(join(fresh, "state.json")), false);
});
