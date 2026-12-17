// The updater, against a fake GitHub API and a fake install folder.
import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
let updater;
before(async () => {
    server = createServer((req, res) => {
        if (req.url.startsWith("/repos/PatrickL5420/vc-captions/releases")) {
            res.setHeader("Content-Type", "application/json");
            res.end(JSON.stringify([
                { tag_name: "plugin-v99.0.0", assets: [] },
                { tag_name: "app-v98.0.0", prerelease: true, assets: [] },
                { tag_name: "app-v9.1.0", html_url: "https://example.invalid/r", assets: [
                    { name: "VoiceCaptions-Setup-9.1.0.exe", browser_download_url: `${api}/setup.exe`, size: 1 },
                    { name: "VoiceCaptions-update-v9.1.0.tar.gz", browser_download_url: `${api}/update.tar.gz`, size: readFileSync(tarball).length },
                ] },
                { tag_name: "app-v9.0.0", assets: [] },
            ]));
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
