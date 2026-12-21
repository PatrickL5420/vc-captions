// Searches session transcripts off the main thread, so a big search never
// holds up captions. workerData: { root, sessions: [{ id, title, start }], query, limit }
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parentPort, workerData } from "node:worker_threads";

const { root, sessions, query, limit } = workerData;
const q = query.toLowerCase();
const hits = [];

search: for (const s of sessions) {
    let text;
    try { text = readFileSync(join(root, ...s.id.split("/"), "transcript.jsonl"), "utf8"); } catch { continue; }
    // Cheap check before parsing each line.
    if (!text.toLowerCase().includes(q)) continue;
    for (const raw of text.split("\n")) {
        if (!raw || !raw.toLowerCase().includes(q)) continue;
        let line;
        try { line = JSON.parse(raw); } catch { continue; }
        if (line.event || line.presence) continue; // "captions started/stopped" markers, joins and leaves
        if (String(line.text).toLowerCase().includes(q) || String(line.name).toLowerCase().includes(q)) {
            hits.push({ session: s.id, title: s.title, start: s.start, ...line });
            if (hits.length >= limit) break search;
        }
    }
}
parentPort.postMessage(hits);
