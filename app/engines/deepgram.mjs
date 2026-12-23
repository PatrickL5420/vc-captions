// Deepgram streaming engine: one WebSocket per speaker, opened when they first talk
// and closed after a quiet period so idle speakers don't hold connections.
import WebSocket from "ws";

import { SAMPLE_RATE } from "../protocol.mjs";

const KEEPALIVE_MS = 4000; // Deepgram closes a stream after ~10 s with no data.
const IDLE_CLOSE_MS = 60_000;
const MAX_QUEUED_BYTES = SAMPLE_RATE * 2 * 10; // 10 s of audio while connecting
const RETRY_MS = 5000;

export function createDeepgramEngine({ apiKey, model = "nova-3", language = "en", log }) {
    if (!apiKey) throw new Error("Set DEEPGRAM_API_KEY (or pass --deepgram-key) to use the Deepgram engine.");

    const params = new URLSearchParams({
        model,
        language,
        encoding: "linear16",
        sample_rate: String(SAMPLE_RATE),
        channels: "1",
        interim_results: "true",
        smart_format: "true",
        endpointing: "300",
        utterance_end_ms: "1000",
    });
    // DEEPGRAM_URL lets you point at a self-hosted Deepgram or a test server.
    const url = `${process.env.DEEPGRAM_URL ?? "wss://api.deepgram.com/v1/listen"}?${params}`;

    function createSession(userId, emit) {
        let ws = null;
        let open = false;
        let queue = [];
        let queuedBytes = 0;
        let lastAudio = 0;
        let lastSent = 0;
        let closed = false;
        let retryAt = 0;
        // Samples written to this session, and how many had been when the current connection
        // started: Deepgram's times count from each connection's start (it closes when the
        // person is quiet for a while and opens again when they talk).
        let written = 0;
        let connectionStart = 0;

        const timer = setInterval(() => {
            if (!ws || !open) return;
            const now = Date.now();
            if (now - lastAudio > IDLE_CLOSE_MS) {
                disconnect();
            } else if (now - lastSent > KEEPALIVE_MS) {
                ws.send(JSON.stringify({ type: "KeepAlive" }));
                lastSent = now;
            }
        }, 1000);

        function connect() {
            open = false;
            connectionStart = written;
            const socket = new WebSocket(url, { headers: { Authorization: `Token ${apiKey}` } });
            ws = socket;
            socket.on("open", () => {
                if (ws !== socket) return;
                open = true;
                for (const chunk of queue) socket.send(chunk);
                queue = [];
                queuedBytes = 0;
                lastSent = Date.now();
            });
            socket.on("message", data => {
                let msg;
                try { msg = JSON.parse(data.toString()); } catch { return; }
                if (msg.type !== "Results") return;
                const text = msg.channel?.alternatives?.[0]?.transcript?.trim();
                if (!text) return;
                // Where a finished line is in this speaker's audio, in samples since the session began.
                const at = Number(msg.start), len = Number(msg.duration);
                const where = msg.is_final && Number.isFinite(at) && Number.isFinite(len)
                    ? { from: connectionStart + Math.round(at * SAMPLE_RATE), to: connectionStart + Math.round((at + len) * SAMPLE_RATE) }
                    : {};
                emit({ text, final: !!msg.is_final, ...where });
            });
            socket.on("error", err => {
                // Back off so a bad key or network outage doesn't reconnect every 100 ms.
                retryAt = Date.now() + RETRY_MS;
                queue = [];
                queuedBytes = 0;
                const hint = /\b401\b/.test(err.message) ? " (check your API key)" : "";
                log(`Deepgram error for ${userId}: ${err.message}${hint}; retrying in ${RETRY_MS / 1000} s`);
            });
            socket.on("close", () => {
                if (ws === socket) {
                    ws = null;
                    open = false;
                }
            });
        }

        function disconnect() {
            if (!ws) return;
            const socket = ws;
            ws = null;
            open = false;
            try {
                if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: "CloseStream" }));
                setTimeout(() => socket.terminate(), 2000);
            } catch { /* already closed */ }
        }

        return {
            write(pcm) {
                if (closed) return;
                lastAudio = Date.now();
                if (!ws) {
                    if (Date.now() < retryAt) { written += pcm.length >> 1; return; }
                    connect();
                }
                written += pcm.length >> 1;
                if (open) {
                    ws.send(pcm);
                    lastSent = lastAudio;
                } else if (queuedBytes < MAX_QUEUED_BYTES) {
                    queue.push(Buffer.from(pcm));
                    queuedBytes += pcm.length;
                }
            },
            endUtterance() {
                // Ask Deepgram to return final results for what it has so far.
                const finalize = JSON.stringify({ type: "Finalize" });
                if (ws && open) ws.send(finalize);
                // Still connecting: queue it after the audio so it's sent in order.
                else if (ws && queue.length) queue.push(finalize);
            },
            close() {
                closed = true;
                clearInterval(timer);
                disconnect();
            },
        };
    }

    return { name: `deepgram (${model}, ${language})`, createSession, close() { } };
}
