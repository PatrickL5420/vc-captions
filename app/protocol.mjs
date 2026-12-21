// Wire format between the plugin's native.ts and the VoiceCaptions app (TCP, localhost).
//
// Plugin -> app, length-prefixed frames:
//   [uint32 BE length of (type + payload)] [uint8 type] [payload]
//   type 1 (audio):   [uint64 BE user ID] [int16 LE mono PCM, 16 kHz]
//   type 2 (control): UTF-8 JSON, one of
//       { type: "name", userId, name, avatar? }   avatar: a Discord CDN image URL
//       { type: "utterance-end", userId }
//       { type: "user-left", userId }
//       { type: "voice", channel: { id, name, guildId, guildName } | null }   the call you're in
//       { type: "set-captions", on }   the Transcribe button: turn captions on or off
//       { type: "hello", plugin, token }   plugin 0.6+: its version and the app's token
//           (from <data>/plugin-token). Without the token, only the messages above work.
//       { type: "request", id, cmd, args }   needs the token. cmd: "state", "save",
//           "download", "cancel", "remove", "list-sessions", "load-session", "search",
//           "open-session", "open-data", "open-logs", "check-update", "install-update",
//           "restart", "start", "stop", "adopt-vesktop" (point Vesktop at the app's plugin
//           build), "add-message" (a chat message shown in the Live tab,
//           saved with the session while captions record), "add-presence" ({ at, userId,
//           name, avatar, presence: "joined"|"left", self }: someone joined or left the
//           call, saved with its session), "recap" ({ lines: [{ t, name, text, channel? } or { t, note }], style?: "brief" | "detailed",
//           before?: [earlier points, for Continue] }:
//           a few bullet points by a model on Groq or Gemini (settings.recapProvider), from
//           the first line, answered with { bullets: [{ text, lines: [indexes] }], model,
//           next: index to carry on from, or null when it covered every line }), "add-clip" ({ userId, start, end, data: base64 Opus packets, sizes, durations }:
//           a recorded utterance, saved as .ogg with the call when recording voice is on;
//           answered with { session, file, ... } or null), "read-clip" ({ id, file }:
//           { data: base64 .ogg }), "delete-audio" ({ id }), "folder-path" ({ which: "session" (with id) | "sessions" |
//           "logs" | "data" }: answered with { path }, for the plugin to open), "save-recap" ({ id, recap }: keep a call's recap with it), "delete-recap" ({ id }),
//           "mark-read" ({ t }: read up to)
//
// App -> plugin, newline-delimited JSON:
//   { type: "caption", userId, text, final }
//   { type: "captions", on, state, error }   plugin only sends audio while captions are on
//   { type: "error", message }
//   { type: "hello", app, authed }   answer to the plugin's hello
//   { type: "response", id, ok, result | error }   answer to a request
//   { type: "app", msg }   with the token: changes the app announces (settings, models,
//       update, state, session, sessions, log), the same messages its page gets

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
