// Recap: a few brief bullet points about a stretch of a call, written by a model on a free
// cloud service (Groq, Cerebras or Google Gemini, all with an OpenAI-style chat API). The
// plugin sends the lines; the key stays in the app.
//
// Lines go to the model numbered ("[3] 14:02 Mira: ..."), and it answers in JSON with the
// numbers each point came from, so the plugin can jump to them.

/**
 * The services. Models are tried in order: the best free one first, then others if it's busy,
 * over its free limit or no longer offered. extra: settings each model needs (reasoning models
 * think briefly, so they stay quick). maxChars: how much of a long stretch is sent, to stay
 * inside each free plan's tokens a minute with the instructions and answer.
 */
export const PROVIDERS = {
    // Free plan (checked December 2026): 10 requests a minute, 100 a day, 8,000 tokens a minute.
    groq: {
        name: "Groq",
        url: "https://api.groq.com/openai/v1/chat/completions",
        models: ["openai/gpt-oss-120b", "openai/gpt-oss-20b"],
        extra: () => ({ reasoning_effort: "low" }),
        maxChars: 18_000,
    },
    // Not free for long (checked December 2026): $5 of trial credit that needs a payment method
    // and lasts 30 days, then pay as you go. Trial: 5 requests a minute, 30,000 tokens a minute.
    cerebras: {
        name: "Cerebras",
        url: "https://api.cerebras.ai/v1/chat/completions",
        models: ["gpt-oss-120b"],
        extra: () => ({ reasoning_effort: "low" }),
        maxChars: 40_000,
    },
    // Free plan (checked December 2026): what you send may be used to improve Google's
    // products. Gemini 3 and 4 models always think a little: "minimal" is the least
    // (gemini-helium only), "low" for the others; 2.5 models can switch it off.
    gemini: {
        name: "Google Gemini",
        url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        models: ["gemini-helium", "gemini-3.5-flash-lite", "gemini-2.5-flash-lite"],
        extra: model => ({
            reasoning_effort: model === "gemini-helium" ? "minimal" : model.startsWith("gemini-2.5") ? "none" : "low",
        }),
        // Gemini's OpenAI-style API documents JSON output by schema.
        format: "schema",
        maxChars: 40_000,
    },
};

/** The answer's shape, for services that take a JSON schema. */
const RECAP_SCHEMA = {
    type: "json_schema",
    json_schema: {
        name: "recap",
        schema: {
            type: "object",
            properties: {
                bullets: {
                    type: "array",
                    items: {
                        type: "object",
                        properties: { text: { type: "string" }, lines: { type: "array", items: { type: "integer" } } },
                        required: ["text", "lines"],
                    },
                },
            },
            required: ["bullets"],
        },
    },
};

/** Where requests go: the service, or a test server (VC_RECAP_URL). */
const urlFor = provider => process.env.VC_RECAP_URL ?? provider.url;

const MAX_LINES = 600;

const INSTRUCTIONS = `You summarise a stretch of a Discord voice call for someone who missed it.
The lines are live speech-to-text captions (they contain recognition mistakes: read past them) and chat messages, each numbered.
Write 2 to 5 bullet points covering what actually matters: decisions, plans, questions asked, news, anything addressed to someone. Fewer points for short or trivial stretches.
Each point: at most 15 words, plain and specific, naming who said it when that matters. No intro, no filler, no opinions, nothing that wasn't said.
Answer only with JSON: {"bullets":[{"text":"...","lines":[numbers of the lines it comes from]}]}`;

/** The lines as the model reads them; returns the text and how many lines were left out. */
export function formatLines(lines, maxChars = PROVIDERS.groq.maxChars) {
    const out = [];
    let chars = 0;
    for (let i = lines.length - 1; i >= 0 && out.length < MAX_LINES; i--) {
        const l = lines[i];
        const time = new Date(l.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        const where = l.channel ? ` (in #${l.channel})` : "";
        const row = `[${i + 1}] ${time} ${l.name}${where}: ${String(l.text).replace(/\s+/g, " ").trim()}`;
        if (chars + row.length > maxChars && out.length) break;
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

/** The key was refused (Gemini says so with a 400). */
function badKey(status, body) {
    if (status === 401 || status === 403) return true;
    const err = Array.isArray(body) ? body[0]?.error : body?.error;
    return status === 400 && /api[ _-]?key/i.test(`${err?.message ?? ""} ${err?.status ?? ""}`);
}

/** What to tell the person when the service says no. */
function failure(name, status, body, headers) {
    if (badKey(status, body)) return `${name} refused the API key. Check it in VoiceCaptions' settings.`;
    if (status === 429) {
        const wait = Number(headers.get("retry-after"));
        return `${name}'s free limit is used up for now.${wait > 0 ? ` Try again in ${wait < 90 ? `${Math.ceil(wait)} seconds` : `${Math.ceil(wait / 60)} minutes`}.` : " Try again in a minute."}`;
    }
    const err = Array.isArray(body) ? body[0]?.error : body?.error;
    const detail = err?.message ? `: ${String(err.message).slice(0, 200)}` : "";
    return `${name} couldn't write the recap (HTTP ${status})${detail}`;
}

/**
 * Recaps lines: [{ t, name, text, channel? }], oldest first, with a service ("groq",
 * "cerebras" or "gemini") and its key. Returns
 * { bullets: [{ text, lines: [indexes into lines] }], model, skipped }.
 */
export async function recap(lines, { provider: id = "groq", key, signal, fetchImpl = fetch } = {}) {
    const provider = PROVIDERS[id] ?? PROVIDERS.groq;
    const { name } = provider;
    if (!key) throw new Error(`Add a free ${name} API key in VoiceCaptions' settings to use Recap.`);
    if (!lines.length) throw new Error("There's nothing to recap.");
    const { text, skipped } = formatLines(lines, provider.maxChars);
    let last = "";
    for (const model of provider.models) {
        let res;
        try {
            res = await fetchImpl(urlFor(provider), {
                method: "POST",
                headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
                body: JSON.stringify({
                    model,
                    temperature: 0.2,
                    ...provider.extra(model),
                    // Includes a reasoning model's (short) reasoning, which comes back separately.
                    max_tokens: 2000,
                    response_format: provider.format === "schema" ? RECAP_SCHEMA : { type: "json_object" },
                    messages: [{ role: "system", content: INSTRUCTIONS }, { role: "user", content: text }],
                }),
                signal: signal ?? AbortSignal.timeout(30_000),
            });
        } catch (e) {
            if (e.name === "AbortError" || e.name === "TimeoutError") throw new Error(`${name} took too long to answer. Try again.`);
            throw new Error(`Couldn't reach ${name}: ${e.message}`);
        }
        const body = await res.json().catch(() => null);
        if (res.ok) {
            const content = body?.choices?.[0]?.message?.content ?? "";
            return { bullets: parseRecap(content, lines.length), model, skipped };
        }
        last = failure(name, res.status, body, res.headers);
        // A bad key won't work with another model; busy, over the limit or retired might.
        if (badKey(res.status, body)) break;
        const err = Array.isArray(body) ? body[0]?.error : body?.error;
        if (![404, 429, 500, 502, 503].includes(res.status) && !/model/i.test(`${err?.code ?? ""} ${err?.message ?? ""}`)) break;
    }
    throw new Error(last);
}
