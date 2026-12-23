// Recap: a few brief bullet points about a stretch of a call, written by a model on a free
// cloud service (Groq or Google Gemini, both with an OpenAI-style chat API). The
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
        // JSON mode alone "may not match your schema" (Groq's docs), which showed up as empty
        // recaps: strict mode makes these models' answers match it exactly.
        format: "strict",
        // Input (about 3,500 tokens) plus room for the answer and its thinking stays under the
        // free plan's 8,000 tokens a minute.
        maxChars: 14_000,
        maxTokens: 3000,
    },
    // Free plan (checked December 2026): what you send may be used to improve Google's
    // products. These free, stable models always think a little; "minimal" is near-off. (No 2.5
    // models: Google now keeps them for accounts that used them before.)
    gemini: {
        name: "Google Gemini",
        url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
        models: ["gemini-helium", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"],
        extra: () => ({ reasoning_effort: "minimal" }),
        // Gemini's OpenAI-style API documents JSON output by schema.
        format: "schema",
        maxChars: 40_000,
    },
};

/** The answer's shape as a JSON schema; strict (Groq) also closes every object, as it requires. */
function recapSchema(strict) {
    const closed = strict ? { additionalProperties: false } : {};
    return {
        type: "json_schema",
        json_schema: {
            name: "recap",
            ...(strict ? { strict: true } : {}),
            schema: {
                type: "object",
                properties: {
                    bullets: {
                        type: "array",
                        items: {
                            type: "object",
                            properties: { text: { type: "string" }, lines: { type: "array", items: { type: "integer" } } },
                            required: ["text", "lines"],
                            ...closed,
                        },
                    },
                },
                required: ["bullets"],
                ...closed,
            },
        },
    };
}

/** Where requests go: the service, or a test server (VC_RECAP_URL). */
const urlFor = provider => process.env.VC_RECAP_URL ?? provider.url;

const MAX_LINES = 600;

const ABOUT = `The lines are live speech-to-text captions (they contain recognition mistakes: read past them) and chat messages, each numbered.
Chat messages are marked "(in #channel)"; square brackets in them, like [image], [video: clip.mp4] or [link: "Some article"], stand for what was posted, which you can't see: mention it as posted when it matters, and don't guess what it showed.
Lines in brackets are events, for context: people joining or leaving, streams starting or stopping, and captions being turned off and back on (nothing was captured in between, so don't treat that gap as a topic). Use them to understand who was there and when; only mention them when it matters, e.g. who left before a decision.`;
const ANSWER = `Answer only with JSON: {"bullets":[{"text":"...","lines":[numbers of the lines it comes from]}]}`;

/**
 * Two styles. "brief": a few short points to catch up quickly, mid-call (what you missed, or
 * selected lines). "detailed": the whole call, read afterwards, so it covers every topic.
 */
const INSTRUCTIONS = {
    brief: `You summarise a stretch of a Discord voice call for someone who missed it.
${ABOUT}
Write 2 to 5 bullet points covering what actually matters: decisions, plans, questions asked, news, anything addressed to someone. Fewer points for short or trivial stretches.
Each point: at most 15 words, plain and specific, naming who said it when that matters. No intro, no filler, no opinions, nothing that wasn't said.
${ANSWER}`,
    detailed: `You write a detailed recap of a Discord voice call, to be read afterwards by someone who wasn't there.
${ABOUT}
Cover every topic that was discussed, in the order it came up, not just the highlights: decisions and who made them, plans and dates, questions and their answers, disagreements, news, jokes or stories that took up real time, and anything left open.
Write about 5 to 12 bullet points (fewer for a short or trivial stretch), one per topic. Each point is one or two full sentences (at most 40 words) with the specifics: who said what, names, numbers, times, and how it ended up. No intro, no filler, no opinions, nothing that wasn't said.
${ANSWER}`,
};
export const RECAP_STYLES = Object.keys(INSTRUCTIONS);

/**
 * The lines as the model reads them, from the first: as many as fit in one request. Returns
 * the text and how many lines it covers (the rest can be recapped next, from there).
 */
export function formatLines(lines, maxChars = PROVIDERS.groq.maxChars) {
    const out = [];
    let chars = 0;
    for (let i = 0; i < lines.length && out.length < MAX_LINES; i++) {
        const l = lines[i];
        const time = new Date(l.t).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
        const where = l.channel ? ` (in #${l.channel})` : "";
        const row = l.note
            ? `[${i + 1}] ${time} (${String(l.note).replace(/\s+/g, " ").trim()})`
            : `[${i + 1}] ${time} ${l.name}${where}: ${String(l.text).replace(/\s+/g, " ").trim()}`;
        if (chars + row.length > maxChars && out.length) break;
        out.push(row);
        chars += row.length + 1;
    }
    return { text: out.join("\n"), count: out.length };
}

/** The points written so far (newest kept if they're long), as context for the next part, so a
 * topic cut off between parts carries on rather than starting cold. */
const MAX_PRIOR_CHARS = 2000;
export function formatPrior(before) {
    const points = (Array.isArray(before) ? before : []).map(p => String(p).replace(/\s+/g, " ").trim()).filter(Boolean);
    const kept = [];
    let chars = 0;
    for (let i = points.length - 1; i >= 0; i--) {
        if (chars + points[i].length + 3 > MAX_PRIOR_CHARS) break;
        kept.unshift(`- ${points[i]}`);
        chars += points[i].length + 3;
    }
    if (!kept.length) return "";
    return `Recap of the call so far, for context. This part may start in the middle of one of these topics (the call was split into parts): use them to understand what's being talked about, and build on them, e.g. "Continuing the plan for Saturday, ..." or how a question raised earlier was answered.\n${kept.join("\n")}`;
}

/** Checks the model's answer: bullets with text, and line numbers that exist (as 0-based indexes). */
export function parseRecap(content, count) {
    let data;
    // Some models wrap JSON in a code fence.
    const json = String(content ?? "").trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
    try { data = JSON.parse(json); } catch { throw new RecapAnswerError("The recap came back garbled. Try again."); }
    // Read past small differences in shape: points as plain strings, or under another name.
    const list = Array.isArray(data) ? data
        : [data?.bullets, data?.points, data?.recap, data?.summary, data?.items].find(Array.isArray);
    if (!list) throw new RecapAnswerError("The recap came back empty. Try again.");
    return list
        .map(b => ({
            text: String(typeof b === "string" ? b : b?.text ?? b?.point ?? b?.summary ?? b?.content ?? "").replace(/^[-•*\s]+/, "").trim().slice(0, 400),
            lines: (Array.isArray(b?.lines) ? b.lines : [])
                .map(Number)
                .filter(n => Number.isInteger(n) && n >= 1 && n <= count)
                .map(n => n - 1),
        }))
        .filter(b => b.text)
        .slice(0, 14);
}

/** An answer that came back but couldn't be used: worth trying the next model. */
export class RecapAnswerError extends Error { }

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
 * Recaps lines: [{ t, name, text, channel? }], oldest first, with a service ("groq" or
 * "gemini") and its key. A long stretch is recapped from its start: count says how many
 * lines this covers. Returns { bullets: [{ text, lines: [indexes into lines] }], model, count }.
 */
export async function recap(lines, { provider: id = "groq", style = "brief", before = [], key, signal, fetchImpl = fetch, onNote } = {}) {
    const provider = PROVIDERS[id] ?? PROVIDERS.groq;
    const { name } = provider;
    if (!key) throw new Error(`Add a free ${name} API key in VoiceCaptions' settings to use Recap.`);
    if (!lines.length) throw new Error("There's nothing to recap.");
    // Continue: the points written about the earlier part, so a topic cut off between parts is
    // understood and built on. They share the request's room with the lines, so a part with
    // context covers a few fewer lines.
    const prior = formatPrior(before);
    const { text: body, count } = formatLines(lines, provider.maxChars - prior.length);
    const text = prior ? `${prior}\n\nThe call continues:\n${body}` : body;
    // Why each model failed: if all do, the most useful one is shown (see below).
    const failures = [];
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
                    max_tokens: provider.maxTokens ?? 4000,
                    response_format: provider.format ? recapSchema(provider.format === "strict") : { type: "json_object" },
                    messages: [{ role: "system", content: INSTRUCTIONS[style] ?? INSTRUCTIONS.brief }, { role: "user", content: text }],
                }),
                signal: signal ?? AbortSignal.timeout(30_000),
            });
        } catch (e) {
            if (e.name === "AbortError" || e.name === "TimeoutError") throw new Error(`${name} took too long to answer. Try again.`);
            throw new Error(`Couldn't reach ${name}: ${e.message}`);
        }
        const body = await res.json().catch(() => null);
        if (res.ok) {
            const choice = body?.choices?.[0];
            try {
                return { bullets: parseRecap(choice?.message?.content, count), model, count };
            } catch (e) {
                if (!(e instanceof RecapAnswerError)) throw e;
                // Empty or garbled (often the model ran out of room while thinking): say why in
                // the log, and try the next model.
                onNote?.(`${name} ${model}: unusable answer (finish: ${choice?.finish_reason ?? "?"}, ${String(choice?.message?.content ?? "").length} characters)`);
                failures.push({ status: 200, message: e.message });
                continue;
            }
        }
        const message = failure(name, res.status, body, res.headers);
        failures.push({ status: res.status, message });
        onNote?.(`${name} ${model}: ${message}`);
        // A bad key won't work with another model; busy, over the limit or retired might.
        if (badKey(res.status, body)) break;
        const err = Array.isArray(body) ? body[0]?.error : body?.error;
        if (![404, 429, 500, 502, 503].includes(res.status) && !/model/i.test(`${err?.code ?? ""} ${err?.message ?? ""}`)) break;
    }
    // The free limit if any model hit it (that's what to wait for); otherwise the first model's
    // problem, not the last fallback's (which could be a model that's no longer offered).
    throw new Error((failures.find(f => f.status === 429) ?? failures[0])?.message ?? `${name} couldn't write the recap.`);
}
