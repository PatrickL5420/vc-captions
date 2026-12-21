// Ogg Opus files for recorded utterances: packets from a real Opus encoder (ffmpeg's), taken out
// of its file and written again by ogg.mjs, must decode to the same length. Skipped without ffmpeg.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { durationMs, oggOpus } from "../core/ogg.mjs";

const has = cmd => { try { execFileSync(cmd, ["-version"], { stdio: "ignore" }); return true; } catch { return false; } };
const ffmpeg = has("ffmpeg") && has("ffprobe");

/** The Opus packets in an Ogg file (skipping the two header packets). */
function packetsOf(file) {
    const buf = readFileSync(file);
    const packets = [];
    let partial = [];
    for (let off = 0; off < buf.length;) {
        assert.equal(buf.toString("ascii", off, off + 4), "OggS");
        const n = buf[off + 26];
        const lacing = buf.subarray(off + 27, off + 27 + n);
        let data = off + 27 + n;
        for (const len of lacing) {
            partial.push(buf.subarray(data, data + len));
            data += len;
            if (len < 255) { packets.push(Buffer.concat(partial)); partial = []; }
        }
        off = data;
    }
    return packets.slice(2);
}

test("writes Ogg Opus that a real decoder plays at the right length", { skip: !ffmpeg && "ffmpeg isn't installed" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "vcc-ogg-"));
    const src = join(dir, "src.ogg");
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=2.5", "-ac", "1", "-c:a", "libopus", "-b:a", "24k", "-frame_duration", "20", src]);
    const packets = packetsOf(src);
    assert.ok(packets.length > 100);
    const durations = packets.map(() => 20000);
    const out = join(dir, "out.ogg");
    writeFileSync(out, oggOpus(packets, durations));
    const probe = JSON.parse(execFileSync("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", out], { encoding: "utf8" }));
    assert.equal(probe.streams[0].codec_name, "opus");
    assert.equal(probe.streams[0].channels, 1);
    assert.ok(Math.abs(Number(probe.format.duration) - 2.5) < 0.1, `duration ${probe.format.duration}`);
    // Decodes all the way through, without errors.
    const errors = execFileSync("ffmpeg", ["-v", "error", "-i", out, "-f", "null", "-"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(errors.trim(), "");
    assert.equal(durationMs(durations), packets.length * 20);
});

test("refuses a clip with no audio", () => {
    assert.throws(() => oggOpus([], []), /No audio/);
});
