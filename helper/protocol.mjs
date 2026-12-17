// Wire format between the plugin's native.ts and this helper (TCP, localhost).
//
// Plugin -> helper, length-prefixed frames:
//   [uint32 BE length of (type + payload)] [uint8 type] [payload]
//   type 1 (audio):   [uint64 BE user ID] [int16 LE mono PCM, 16 kHz]
//   type 2 (control): UTF-8 JSON, one of
//       { type: "name", userId, name }
//       { type: "utterance-end", userId }
//       { type: "user-left", userId }
//
// Helper -> plugin, newline-delimited JSON:
//   { type: "caption", userId, text, final }
//   { type: "error", message }

export const FRAME_AUDIO = 1;
export const FRAME_JSON = 2;
export const SAMPLE_RATE = 16000;
const MAX_FRAME = 1 << 20;

/** Incrementally parses frames from a TCP stream. */
export class FrameParser {
    constructor(onFrame) {
        this.onFrame = onFrame;
        this.buf = Buffer.alloc(0);
    }

    push(data) {
        this.buf = this.buf.length ? Buffer.concat([this.buf, data]) : data;
        while (this.buf.length >= 4) {
            const len = this.buf.readUInt32BE(0);
            if (len < 1 || len > MAX_FRAME) throw new Error(`bad frame length ${len}`);
            if (this.buf.length < 4 + len) break;
            const type = this.buf.readUInt8(4);
            const payload = this.buf.subarray(5, 4 + len);
            this.buf = this.buf.subarray(4 + len);
            this.onFrame(type, payload);
        }
    }
}

export function encodeFrame(type, payload) {
    const header = Buffer.alloc(5);
    header.writeUInt32BE(payload.length + 1, 0);
    header.writeUInt8(type, 4);
    return Buffer.concat([header, payload]);
}

export function encodeAudio(userId, pcmInt16) {
    const id = Buffer.alloc(8);
    id.writeBigUInt64BE(BigInt(userId));
    return encodeFrame(FRAME_AUDIO, Buffer.concat([id, Buffer.from(pcmInt16.buffer, pcmInt16.byteOffset, pcmInt16.byteLength)]));
}

export function encodeControl(message) {
    return encodeFrame(FRAME_JSON, Buffer.from(JSON.stringify(message), "utf8"));
}
