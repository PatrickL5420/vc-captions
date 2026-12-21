// Recap: a few brief bullet points about a stretch of a call, written by a model on Groq's
// free tier (OpenAI-style chat API). The plugin sends the lines; the key stays in the app.
//
// Lines go to the model numbered ("[3] 14:02 Mira: ..."), and it answers in JSON with the
// numbers each point came from, so the plugin can jump to them.

const API = () => process.env.VC_GROQ_URL ?? "https://api.groq.com/openai/v1/chat/completions";

// Tried in order: Groq's best free model first, then a smaller one if it's busy, over its
// free limit or no longer offered. (Groq's free plan, checked December 2026: 10 requests a
// minute, 100 a day and 8,000 tokens a minute for each. These are reasoning models: low
// effort keeps them quick.)
export const RECAP_MODELS = ["openai/gpt-oss-120b", "openai/gpt-oss-20b"];

// About 3,500 words (roughly 4,500 tokens), so a recap fits in the free plan's 8,000 tokens a
// minute with the instructions and answer. Longer stretches keep their newest lines.
const MAX_CHARS = 18_000;
const MAX_LINES = 600;

const INSTRUCTIONS = `You summarise a stretch of a Discord voice call for someone who missed it.
The lines are live speech-to-text captions (they contain recognition mistakes: read past them) and chat messages, each numbered.
Write 2 to 5 bullet points covering what actually matters: decisions, plans, questions asked, news, anything addressed to someone. Fewer points for short or trivial stretches.
Each point: at most 15 words, plain and specific, naming who said it when that matters. No intro, no filler, no opinions, nothing that wasn't said.
Answer only with JSON: {"bullets":[{"text":"...","lines":[numbers of the lines it comes from]}]}`;

/** The lines as the model reads them; returns the text and how many lines were left out. */
export function formatLines(lines) {
    const out = [];
    let chars = 0;
    for (let i = lines.length - 1; i >= 0 && out.length < MAX_LINES; i--) {
        const l = lines[i];
        const time = new Date(l.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        const where = l.channel ? ` (in #${l.channel})` : "";
        const row = `[${i + 1}] ${time} ${l.name}${where}: ${String(l.text).replace(/\s+/g, " ").trim()}`;
        if (chars + row.length > MAX_CHARS && out.length) break;
        out.push(row);
        chars += row.length + 1;
    }
    return { text: out.reverse().join("\n"), skipped: lines.length - out.length };
}

/** Checks the model's answer: bullets with text, and line numbers that exist (as 0-based indexes). */
export function parseRecap(content, count) {
    let data;
    try { data = JSON.parse(content); } catch { throw new Error("The recap came back garbled. Try again."); }
    const bullets = (Array.isArray(data?.bullets) ? data.bullets : [])
        .map(b => ({
            text: String(b?.text ?? "").replace(/^[-•*\s]+/, "").trim().slice(0, 300),
            lines: (Array.isArray(b?.lines) ? b.lines : [])
                .map(Number)
                .filter(n => Number.isInteger(n) && n >= 1 && n <= count)
                .map(n => n - 1),
        }))
        .filter(b => b.text)
        .slice(0, 6);
    if (!bullets.length) throw new Error("The recap came back empty. Try again.");
    return bullets;
}

/** What to tell the person when Groq says no. */
function failure(status, body, headers) {
    if (status === 401 || status === 403) return "Groq refused the API key. Check it in VoiceCaptions' settings.";
    if (status === 429) {
        const wait = Number(headers.get("retry-after"));
        return `Groq's free limit is used up for now.${wait > 0 ? ` Try again in ${wait < 90 ? `${Math.ceil(wait)} seconds` : `${Math.ceil(wait / 60)} minutes`}.` : " Try again in a minute."}`;
    }
    const detail = body?.error?.message ? `: ${String(body.error.message).slice(0, 200)}` : "";
    return `Groq couldn't write the recap (HTTP ${status})${detail}`;
}

/**
 * Recaps lines: [{ t, name, text, channel? }], oldest first. Returns
 * { bullets: [{ text, lines: [indexes into lines] }], model, skipped }.
 */
export async function recap(lines, { key, signal, fetchImpl = fetch } = {}) {
    if (!key) throw new Error("Add a free Groq API key in VoiceCaptions' settings to use Recap.");
    if (!lines.length) throw new Error("There's nothing to recap.");
    const { text, skipped } = formatLines(lines);
    let last = "";
    for (const model of RECAP_MODELS) {
        let res;
        try {
            res = await fetchImpl(API(), {
                method: "POST",
                headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
                body: JSON.stringify({
                    model,
                    temperature: 0.2,
                    reasoning_effort: "low",
                    // Includes the model's (short) reasoning, which comes back separately.
                    max_tokens: 2000,
                    response_format: { type: "json_object" },
                    messages: [{ role: "system", content: INSTRUCTIONS }, { role: "user", content: text }],
                }),
                signal: signal ?? AbortSignal.timeout(30_000),
            });
        } catch (e) {
            if (e.name === "AbortError" || e.name === "TimeoutError") throw new Error("Groq took too long to answer. Try again.");
            throw new Error(`Couldn't reach Groq: ${e.message}`);
        }
        const body = await res.json().catch(() => null);
        if (res.ok) {
            const content = body?.choices?.[0]?.message?.content ?? "";
            return { bullets: parseRecap(content, lines.length), model, skipped };
        }
        last = failure(res.status, body, res.headers);
        // A bad key won't work with another model; busy, over the limit or retired might.
        if (res.status === 401 || res.status === 403) break;
        if (![404, 429, 500, 502, 503].includes(res.status) && !/model/i.test(body?.error?.code ?? body?.error?.message ?? "")) break;
    }
    throw new Error(last);
}
