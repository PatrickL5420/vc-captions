// Ogg Opus files from Opus packets (RFC 7845), for recorded utterances. The plugin encodes
// audio with Chromium's Opus encoder (WebCodecs) and sends the packets; this wraps them in a
// standard .ogg file that any player, and Chromium's decodeAudioData, can play.

// Ogg's CRC-32: polynomial 0x04c11db7, not reflected, starting at 0.
const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let r = i << 24;
        for (let k = 0; k < 8; k++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
        t[i] = r >>> 0;
    }
    return t;
})();

function crc32(buf) {
    let crc = 0;
    for (let i = 0; i < buf.length; i++) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ buf[i]) & 0xff]) >>> 0;
    return crc >>> 0;
}

/** One Ogg page holding whole packets. flags: 2 first page, 4 last page. */
function page(packets, { granule, serial, sequence, flags }) {
    const lacing = [];
    for (const p of packets) {
        let n = p.length;
        while (n >= 255) { lacing.push(255); n -= 255; }
        lacing.push(n);
    }
    const header = Buffer.alloc(27 + lacing.length);
    header.write("OggS", 0, "ascii");
    header[4] = 0; // version
    header[5] = flags;
    header.writeBigInt64LE(BigInt(granule), 6);
    header.writeUInt32LE(serial, 14);
    header.writeUInt32LE(sequence, 18);
    header.writeUInt32LE(0, 22); // CRC, filled in below
    header[26] = lacing.length;
    Buffer.from(lacing).copy(header, 27);
    const out = Buffer.concat([header, ...packets]);
    out.writeUInt32LE(crc32(out), 22);
    return out;
}

/** Samples at 48 kHz (Opus' clock) a packet of this many microseconds holds. */
const samples48k = us => Math.round(us * 48 / 1000);

/**
 * Builds an Ogg Opus file. packets: Buffers of Opus packets in order; durations: each one's
 * length in microseconds; inputRate: the encoder's input sample rate (for players' info);
 * preSkip: encoder delay to drop at the start, at 48 kHz (libopus: 312).
 */
export function oggOpus(packets, durations, { inputRate = 16000, preSkip = 312, serial = (Math.random() * 0xffffffff) >>> 0 } = {}) {
    if (!packets.length) throw new Error("No audio in the clip");
    const head = Buffer.alloc(19);
    head.write("OpusHead", 0, "ascii");
    head[8] = 1; // version
    head[9] = 1; // channels
    head.writeUInt16LE(preSkip, 10);
    head.writeUInt32LE(inputRate, 12);
    head.writeInt16LE(0, 16); // output gain
    head[18] = 0; // channel mapping family
    const vendor = Buffer.from("VoiceCaptions", "utf8");
    const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
    tags.write("OpusTags", 0, "ascii");
    tags.writeUInt32LE(vendor.length, 8);
    vendor.copy(tags, 12);
    tags.writeUInt32LE(0, 12 + vendor.length); // no comments

    const pages = [page([head], { granule: 0, serial, sequence: 0, flags: 2 }), page([tags], { granule: 0, serial, sequence: 1, flags: 0 })];
    let sequence = 2;
    let granule = 0;
    let batch = [];
    let segments = 0;
    const flush = last => {
        pages.push(page(batch, { granule, serial, sequence: sequence++, flags: last ? 4 : 0 }));
        batch = [];
        segments = 0;
    };
    packets.forEach((p, i) => {
        const need = Math.floor(p.length / 255) + 1;
        // A page holds at most 255 lacing values; about a second of audio per page.
        if (batch.length && (segments + need > 255 || batch.length >= 50)) flush(false);
        batch.push(p);
        segments += need;
        granule += samples48k(durations[i] ?? 20000);
    });
    flush(true);
    return Buffer.concat(pages);
}

/** Total length of the packets, in milliseconds. */
export const durationMs = durations => Math.round(durations.reduce((a, d) => a + (d || 20000), 0) / 1000);
