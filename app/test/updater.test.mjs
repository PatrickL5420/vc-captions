// The updater, against a fake GitHub API and a fake install folder.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const appDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const { version } = JSON.parse(readFileSync(join(appDir, "package.json"), "utf8"));
const tmp = mkdtempSync(join(tmpdir(), "vcc-update-"));
const longName = `${"deep/".repeat(12)}a-file-with-a-name-long-enough-to-need-a-long-path-header.js`;

// A fake install: <root>/current.txt and <root>/versions/<version>/ with the app's code in it.
const root = join(tmp, "VoiceCaptions");
const running = join(root, "versions", version);
mkdirSync(running, { recursive: true });
cpSync(join(appDir, "core"), join(running, "core"), { recursive: true });
cpSync(join(appDir, "package.json"), join(running, "package.json"));
writeFileSync(join(root, "current.txt"), version);
for (const old of ["0.0.1", "0.0.2", "0.0.3.partial"]) mkdirSync(join(root, "versions", old));

// The update file, laid out the way CI builds it.
const pkg = join(tmp, "pkg");
mkdirSync(join(pkg, "node"), { recursive: true });
writeFileSync(join(pkg, "app.mjs"), "// new version\n");
writeFileSync(join(pkg, "node", "node.exe"), "not really node");
writeFileSync(join(pkg, "empty.txt"), "");
mkdirSync(join(pkg, dirname(longName)), { recursive: true });
writeFileSync(join(pkg, longName), "long");
const tarball = join(tmp, "update.tar.gz");
writeFileSync(tarball, makeTarGz(pkg));

/** A gzipped tar of a folder, with GNU long-name entries like GNU tar writes. */
function makeTarGz(dir) {
    const blocks = [];
    const header = (name, size, type) => {
        const h = Buffer.alloc(512);
        h.write(name.slice(0, 100), 0);
        h.write("0000644\0", 100);
        h.write("0000000\0", 108);
        h.write("0000000\0", 116);
        h.write(size.toString(8).padStart(11, "0") + "\0", 124);
        h.write("00000000000\0", 136);
        h.write("        ", 148);
        h.write(type, 156);
        h.write("ustar  \0", 257);
        let sum = 0;
        for (const b of h) sum += b;
        h.write(sum.toString(8).padStart(6, "0") + "\0 ", 148);
        return h;
    };
    const pad = n => Buffer.alloc((512 - (n % 512)) % 512);
    const add = (name, data) => {
        if (Buffer.byteLength(name) > 100) {
            const long = Buffer.from(name + "\0");
            blocks.push(header("././@LongLink", long.length, "L"), long, pad(long.length));
        }
        blocks.push(header(name, data.length, "0"), data, pad(data.length));
    };
    const walk = rel => {
        for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
            const path = rel ? `${rel}/${e.name}` : e.name;
            if (e.isDirectory()) walk(path);
            else add(`./${path}`, readFileSync(join(dir, path)));
        }
    };
    walk("");
    blocks.push(Buffer.alloc(1024));
    return gzipSync(Buffer.concat(blocks));
}

let server;
let api;
let checksum = createHash("sha256").update(readFileSync(tarball)).digest("hex");
let updater;
before(async () => {
    server = createServer((req, res) => {
        if (req.url.startsWith("/repos/PatrickL5420/vc-captions/releases")) {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify([
                { tag_name: "plugin-v99.0.0", assets: [] },
                { tag_name: "app-v98.0.0", prerelease: true, assets: [] },
                { tag_name: "app-v9.1.0", html_url: "https://example.invalid/r", body: "Fixes things.\n\nRequires plugin 0.6.0 or newer.", assets: [
                    { name: "VoiceCaptions-Setup-9.1.0.exe", browser_download_url: `${api}/setup.exe`, size: 1 },
                    { name: "VoiceCaptions-update-v9.1.0.tar.gz", browser_download_url: `${api}/update.tar.gz`, size: readFileSync(tarball).length },
                    { name: "VoiceCaptions-update-v9.1.0.tar.gz.sha256", browser_download_url: `${api}/update.tar.gz.sha256`, size: 100 },
                ] },
                { tag_name: "app-v9.0.0", assets: [] },
            ]));
        } else if (req.url === "/update.tar.gz.sha256") {
            res.end(`${checksum}  VoiceCaptions-update-v9.1.0.tar.gz\n`);
        } else if (req.url === "/update.tar.gz") {
            res.end(readFileSync(tarball));
        } else {
            res.writeHead(404).end();
        }
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    api = `http://127.0.0.1:${server.address().port}`;
    process.env.VC_CAPTIONS_UPDATE_API = api;
    updater = await import(pathToFileURL(join(running, "core", "updater.mjs")).href);
});
after(() => server?.close());

test("compares versions numerically", async () => {
    const { compareVersions } = updater;
    assert.ok(compareVersions("0.10.0", "0.9.9") > 0);
    assert.equal(compareVersions("1.2.3", "1.2.3"), 0);
    assert.ok(compareVersions("1.2.3", "1.3.0") < 0);
});

test("finds the newest app release and its update file", async () => {
    assert.equal(updater.canSelfUpdate(), true);
    const info = await updater.checkForUpdate();
    assert.equal(info.latest, "9.1.0");
    assert.equal(info.available, true);
    assert.equal(info.asset.url, `${api}/update.tar.gz`);
    assert.equal(info.asset.sha256Url, `${api}/update.tar.gz.sha256`);
});

test("refuses an update whose checksum doesn't match", async () => {
    const good = checksum;
    checksum = "0".repeat(64);
    try {
        const info = await updater.checkForUpdate();
        await assert.rejects(updater.installUpdate(info), /checksum|doesn't match|mismatch/i);
        assert.equal(readFileSync(join(root, "current.txt"), "utf8"), version, "current.txt is unchanged");
        assert.equal(existsSync(join(root, "versions", "9.1.0")), false);
        assert.equal(existsSync(join(root, "versions", "9.1.0.partial")), false);
    } finally {
        checksum = good;
    }
});

test("installs the update next to the running version and switches to it", async () => {
    const info = await updater.checkForUpdate();
    const progress = [];
    await updater.installUpdate(info, { onProgress: p => progress.push(p) });
    const installed = join(root, "versions", "9.1.0");
    assert.equal(readFileSync(join(installed, "app.mjs"), "utf8"), "// new version\n");
    assert.ok(existsSync(join(installed, "node", "node.exe")));
    assert.equal(readFileSync(join(installed, "empty.txt"), "utf8"), "");
    assert.equal(readFileSync(join(installed, longName), "utf8"), "long");
    assert.equal(readFileSync(join(root, "current.txt"), "utf8"), "9.1.0");
    assert.ok(existsSync(join(running, "core")), "the running version is left alone");
    assert.ok(progress.length > 0);
    assert.equal(updater.launcherPath(), join(root, "VoiceCaptions.cmd"));
});

test("keeps the running and previous versions and removes older ones", () => {
    updater.cleanOldVersions();
    assert.deepEqual(readdirSync(join(root, "versions")).sort(), ["0.0.2", "9.1.0", version].sort());
});

test("doesn't offer a version that failed to start", async () => {
    writeFileSync(join(root, "bad.txt"), "9.1.0");
    const info = await updater.checkForUpdate();
    assert.equal(info.failed, true);
    assert.equal(info.available, false);
    updater.markGood();
    assert.equal(readFileSync(join(root, "good.txt"), "utf8"), version);
    assert.ok(existsSync(join(root, "bad.txt")), "bad.txt names another version, so it stays");
});

test("replaces an old launcher, but not while it may still be running", () => {
    const launcher = join(root, "VoiceCaptions.cmd");
    const shipped = "@echo off\r\nrem new launcher\r\n";
    mkdirSync(join(running, "launcher"), { recursive: true });
    writeFileSync(join(running, "launcher", "VoiceCaptions.cmd"), shipped);
    writeFileSync(launcher, "@echo off\r\nrem old launcher\r\n");

    // Started by the old launcher, which waits on the app: hand off to a helper instead.
    const calls = [];
    assert.equal(updater.refreshLauncher({ launcherRunning: true, spawnHelper: (...a) => calls.push(a) }), "scheduled");
    assert.deepEqual(calls, [[process.ppid, join(running, "launcher", "VoiceCaptions.cmd"), launcher]]);
    assert.match(readFileSync(launcher, "utf8"), /old launcher/);

    // Started in the background by the new launcher, which has exited: replace it now.
    assert.equal(updater.refreshLauncher(), "updated");
    assert.equal(readFileSync(launcher, "utf8"), shipped);
    assert.equal(updater.refreshLauncher({ launcherRunning: true, spawnHelper: () => assert.fail("nothing to do") }), "current");
});

test("installs the windowless starter, points old shortcuts at it once, and starts hidden", () => {
    const shipped = Buffer.from("MZ pretend exe");
    mkdirSync(join(running, "launcher"), { recursive: true });
    writeFileSync(join(running, "launcher", "VoiceCaptions.exe"), shipped);
    const exe = join(root, "VoiceCaptions.exe");
    // No starter yet (an install updated in the app from before 2.9.0): hidden cmd.
    const before = updater.hiddenStart(join(root, "VoiceCaptions.cmd"), ["--no-open"]);
    assert.equal(before.file, "cmd.exe");
    assert.equal(before.options.env.VC_CAPTIONS_HIDDEN, "1");
    assert.equal(before.args.at(-1), `""${join(root, "VoiceCaptions.cmd")}" "--no-open""`);

    assert.equal(updater.refreshStarter(), "updated");
    assert.deepEqual(readFileSync(exe), shipped);
    assert.equal(updater.refreshStarter(), "current");
    const scripts = [];
    assert.equal(updater.retargetShortcuts({ run: s => scripts.push(s) }), true);
    assert.match(scripts[0], /\$link\.TargetPath -ieq \$cmd/);
    assert.ok(scripts[0].includes(`$exe = '${exe.replaceAll("'", "''")}'`));
    // With the starter: it's what's started.
    assert.deepEqual(updater.hiddenStart(join(root, "VoiceCaptions.cmd"), ["--no-open"]), { file: exe, args: ["--no-open"], options: {} });
});

test("the launcher helper copies the file only after the old launcher exits", async () => {
    const { spawn } = await import("node:child_process");
    const dir = mkdtempSync(join(tmpdir(), "vcc-launcher-"));
    const source = join(dir, "new.cmd");
    const target = join(dir, "VoiceCaptions.cmd");
    const logFile = join(dir, "log.txt");
    writeFileSync(source, "new");
    writeFileSync(target, "old");
    // Stands in for cmd.exe running the old launcher.
    const launcher = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    const helper = spawn(process.execPath, ["-e", updater.LAUNCHER_HELPER, String(launcher.pid), source, target, logFile], { stdio: "ignore" });
    const helperExit = new Promise(r => helper.on("exit", r));
    await new Promise(r => setTimeout(r, 2500));
    assert.equal(readFileSync(target, "utf8"), "old", "not while the launcher runs");
    launcher.kill();
    assert.equal(await helperExit, 0);
    assert.equal(readFileSync(target, "utf8"), "new");
    assert.equal(existsSync(`${target}.tmp`), false);
    assert.match(readFileSync(logFile, "utf8"), /waiting for the old launcher[\s\S]*updated the launcher/);
});

test("reads which plugin version a release needs from its notes", async () => {
    const info = await updater.checkForUpdate();
    assert.equal(info.requiresPlugin, "0.6.0");
});
