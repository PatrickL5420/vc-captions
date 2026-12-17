// Model downloads are checked against their SHA-256 before anything is kept.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "vcc-models-"));
let server;
let models;
let requested = [];
before(async () => {
    server = createServer((req, res) => {
        requested.push(req.url);
        res.end(Buffer.alloc(64 * 1024, 7)); // not the real archive
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    process.env.VC_CAPTIONS_MODEL_URL = `http://127.0.0.1:${server.address().port}`;
    process.env.VC_CAPTIONS_MODELS = dir;
    process.env.VC_CAPTIONS_DATA = dir;
    models = await import("../core/models.mjs");
});
after(() => server?.close());

test("every model in the catalog has a checksum", () => {
    for (const m of [...models.MODELS, models.PUNCTUATION]) assert.match(m.sha256, /^[0-9a-f]{64}$/, m.id);
});

test("a damaged model download is rejected and leaves nothing behind", async () => {
    const small = models.MODELS.find(m => m.id === "small");
    await assert.rejects(models.downloadModel("small"), /checksum|damaged/i);
    assert.deepEqual(requested, [`/${small.release}/${small.folder}.tar.bz2`]);
    assert.equal(models.isInstalled("small"), false);
    assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], []);
});
