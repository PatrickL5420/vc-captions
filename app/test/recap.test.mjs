// Recap: what's sent to the service (Groq, Cerebras or Gemini), how its answer is checked, falling back to a second model,
// and the messages for a refused key or the free limit. Uses a mock server, not Groq.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { after, before, test } from "node:test";

let server;
let handler = () => ({ status: 500, body: {} });
const seen = [];

before(async () => {
    server = createServer((req, res) => {
        let raw = "";
        req.on("data", d => { raw += d; });
        req.on("end", () => {
            const body = JSON.parse(raw);
            seen.push({ auth: req.headers.authorization, body });
            const out = handler(body);
            res.writeHead(out.status, { "Content-Type": "application/json", ...out.headers });
            res.end(JSON.stringify(out.body));
        });
    });
    await new Promise(r => server.listen(0, "127.0.0.1", r));
    process.env.VC_RECAP_URL = `http://127.0.0.1:${server.address().port}/openai/v1/chat/completions`;
});
after(() => server.close());

const { recap, formatLines, formatPrior, parseRecap, PROVIDERS } = await import("../core/recap.mjs");
const RECAP_MODELS = PROVIDERS.groq.models;

const t0 = Date.UTC(2026, 0, 1, 14, 0);
const lines = [
    { t: t0, name: "Mira", text: "okay so we push the batch tonight" },
    { t: t0 + 60_000, name: "Jo", text: "sounds good, I'll test the installer first" },
    { t: t0 + 120_000, name: "Jo", text: "here's the build", channel: "general" },
];
const answer = bullets => ({ status: 200, body: { choices: [{ message: { content: JSON.stringify({ bullets }) } }] } });

test("sends numbered lines and returns bullets pointing at them", async () => {
    seen.length = 0;
    handler = () => answer([{ text: "- Mira: push the patch tonight", lines: [1] }, { text: "Jo tests the installer first", lines: [2, 3, 99] }]);
    const out = await recap(lines, { key: "gsk_test" });
    assert.equal(seen[0].auth, "Bearer gsk_test");
    assert.equal(seen[0].body.model, RECAP_MODELS[0]);
    // Strict schema: Groq makes the answer match it exactly (JSON mode alone may not).
    const format = seen[0].body.response_format;
    assert.equal(format.type, "json_schema");
    assert.equal(format.json_schema.strict, true);
    assert.equal(format.json_schema.schema.additionalProperties, false);
    assert.equal(format.json_schema.schema.properties.bullets.items.additionalProperties, false);
    assert.equal(seen[0].body.reasoning_effort, "low");
    const sent = seen[0].body.messages[1].content;
    assert.match(sent, /^\[1\] .* Mira: okay so we push the batch tonight$/m);
    assert.match(sent, /^\[3\] .* Jo \(in #general\): here's the build$/m);
    assert.deepEqual(out.bullets, [{ text: "Mira: push the patch tonight", lines: [0] }, { text: "Jo tests the installer first", lines: [1, 2] }]);
});

test("falls back to the smaller model when the first is busy or gone", async () => {
    seen.length = 0;
    handler = body => body.model === RECAP_MODELS[0]
        ? { status: 404, body: { error: { message: "The model has been decommissioned", code: "model_decommissioned" } } }
        : answer([{ text: "A point", lines: [1] }]);
    const out = await recap(lines, { key: "k" });
    assert.equal(out.model, RECAP_MODELS[1]);
    assert.deepEqual(seen.map(s => s.body.model), RECAP_MODELS);
});

test("a refused key isn't retried, and says what to do", async () => {
    seen.length = 0;
    handler = () => ({ status: 401, body: { error: { message: "Invalid API Key" } } });
    await assert.rejects(recap(lines, { key: "bad" }), /refused the API key/);
    assert.equal(seen.length, 1);
});

test("the free limit says when to try again", async () => {
    handler = () => ({ status: 429, headers: { "retry-after": "20" }, body: { error: { message: "Rate limit reached" } } });
    await assert.rejects(recap(lines, { key: "k" }), /free limit.*20 seconds/);
});

test("no key or nothing to recap: clear messages, nothing sent", async () => {
    seen.length = 0;
    await assert.rejects(recap(lines, { key: "" }), /Groq API key/);
    await assert.rejects(recap([], { key: "k" }), /nothing to recap/);
    assert.equal(seen.length, 0);
});

test("answers in a slightly different shape are still read; an empty list is no error", () => {
    assert.throws(() => parseRecap("not json", 3), /garbled/);
    assert.throws(() => parseRecap("", 3), /garbled/);
    assert.throws(() => parseRecap(JSON.stringify({ something: "else" }), 3), /empty/);
    assert.deepEqual(parseRecap(JSON.stringify({ bullets: ["- Plain string point"] }), 3), [{ text: "Plain string point", lines: [] }]);
    assert.deepEqual(parseRecap(JSON.stringify({ points: [{ point: "Other names", lines: [2] }] }), 3), [{ text: "Other names", lines: [1] }]);
    assert.deepEqual(parseRecap("```json\n" + JSON.stringify({ bullets: [{ text: "Fenced", lines: [] }] }) + "\n```", 3), [{ text: "Fenced", lines: [] }]);
    assert.deepEqual(parseRecap(JSON.stringify({ bullets: [] }), 3), []);
});

test("an unusable answer (empty, cut off while thinking) tries the next model and is logged", async () => {
    seen.length = 0;
    const notes = [];
    handler = body => body.model === RECAP_MODELS[0]
        ? { status: 200, body: { choices: [{ finish_reason: "length", message: { content: "" } }] } }
        : answer([{ text: "From the second model", lines: [1] }]);
    const out = await recap(lines, { key: "k", onNote: n => notes.push(n) });
    assert.equal(out.model, RECAP_MODELS[1]);
    assert.equal(out.bullets[0].text, "From the second model");
    assert.match(notes[0], /unusable answer \(finish: length, 0 characters\)/);
    handler = () => ({ status: 200, body: { choices: [{ message: { content: "{}" } }] } });
    await assert.rejects(recap(lines, { key: "k" }), /came back empty/);
});

test("a long stretch is recapped from the start, and says how far it got", async () => {
    const many = Array.from({ length: 5000 }, (_, i) => ({ t: t0, name: "A", text: `line ${i} ${"x".repeat(40)}` }));
    const { text, count } = formatLines(many);
    assert.ok(count > 0 && count < many.length);
    assert.match(text, /^\[1\] .*line 0 /);
    assert.match(text, new RegExp(`\\[${count}\\] .*line ${count - 1} `));
    assert.doesNotMatch(text, new RegExp(`\\[${count + 1}\\] `));
    seen.length = 0;
    handler = () => answer([{ text: "Early point", lines: [1, count + 5] }]);
    const out = await recap(many, { key: "k" });
    assert.equal(out.count, count);
    assert.deepEqual(out.bullets[0].lines, [0], "line numbers past what was sent are dropped");
});

test("Gemini: when every model fails, the error is the useful one, not the last fallback's", async () => {
    assert.deepEqual(PROVIDERS.gemini.models, ["gemini-helium", "gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]);
    const notes = [];
    const gone = { status: 404, body: { error: { code: 404, message: "Gemini 2.5 Flash is deprecated. Use Gemini 3.5 instead.", status: "NOT_FOUND" } } };
    // Over the free limit on one model: that's what to wait for.
    seen.length = 0;
    handler = body => body.model === "gemini-helium" ? { status: 503, body: { error: { message: "The model is overloaded." } } }
        : body.model === "gemini-3.5-flash-lite" ? { status: 429, headers: { "retry-after": "30" }, body: { error: { message: "Quota exceeded" } } }
            : gone;
    await assert.rejects(recap(lines, { provider: "gemini", key: "k", onNote: n => notes.push(n) }), /free limit.*30 seconds/);
    assert.equal(seen.length, 3, "tried every model");
    assert.equal(notes.length, 3, "each failure is logged");
    // Otherwise the first model's problem.
    handler = body => body.model === "gemini-helium" ? { status: 503, body: { error: { message: "The model is overloaded." } } } : gone;
    await assert.rejects(recap(lines, { provider: "gemini", key: "k" }), /overloaded/);
    // And a fallback that works is used.
    handler = body => body.model === "gemini-helium" ? { status: 503, body: { error: { message: "The model is overloaded." } } } : answer([{ text: "Fine", lines: [1] }]);
    assert.equal((await recap(lines, { provider: "gemini", key: "k" })).model, "gemini-3.5-flash-lite");
});

test("the detailed style (a whole call, read afterwards) asks for every topic, in more words", async () => {
    seen.length = 0;
    handler = () => answer(Array.from({ length: 12 }, (_, i) => ({ text: `Topic ${i}: ${"detail ".repeat(20)}`, lines: [1] })));
    const brief = await recap(lines, { key: "k" });
    const detailed = await recap(lines, { key: "k", style: "detailed" });
    assert.match(seen[0].body.messages[0].content, /2 to 5 bullet points/);
    assert.match(seen[1].body.messages[0].content, /every topic/);
    assert.equal(detailed.bullets.length, 12);
    assert.ok(detailed.bullets[0].text.length > 100);
    assert.equal(brief.bullets.length, 12, "the limit is the same; the instructions differ");
});

test("Continue sends the points so far as context, to build on a topic cut off between parts", async () => {
    seen.length = 0;
    handler = () => answer([{ text: "Continuing the Saturday plan: Jo books the court", lines: [1] }]);
    const before = ["Mira and Jo plan to play tennis on Saturday", "They hadn't picked a time yet"];
    await recap(lines, { key: "k", before });
    const sent = seen[0].body.messages[1].content;
    assert.match(sent, /^Recap of the call so far, for context\. This part may start in the middle of one of these topics/);
    assert.match(sent, /build on them/);
    assert.match(sent, /- Mira and Jo plan to play tennis on Saturday\n- They hadn't picked a time yet\n\nThe call continues:\n\[1\] /);
    // It shares the room with the lines, and is capped (newest points kept).
    const long = Array.from({ length: 100 }, (_, i) => `Point ${i} ${"x".repeat(60)}`);
    const prior = formatPrior(long);
    assert.ok(prior.length < 2300);
    assert.match(prior, /Point 99 /);
    assert.doesNotMatch(prior, /Point 0 /);
    assert.equal(formatPrior([]), "");
});

test("events are sent in brackets as context, and the model is told what they are", async () => {
    seen.length = 0;
    handler = () => answer([{ text: "Jo joined and agreed", lines: [2] }]);
    const withNotes = [
        { t: t0, note: "Jo Park joined the call" },
        { t: t0 + 1000, name: "Jo Park", text: "count me in" },
        { t: t0 + 2000, note: "captions were turned off: nothing was captured until they're back on" },
        { t: t0 + 9000, note: "captions back on" },
    ];
    await recap(withNotes, { key: "k" });
    const sent = seen[0].body.messages[1].content;
    assert.match(sent, /^\[1\] .* \(Jo Park joined the call\)$/m);
    assert.match(sent, /^\[2\] .* Jo Park: count me in$/m);
    assert.match(sent, /^\[4\] .* \(captions back on\)$/m);
    assert.match(seen[0].body.messages[0].content, /Lines in brackets are events/);
});
