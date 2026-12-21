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

const { recap, formatLines, parseRecap, PROVIDERS } = await import("../core/recap.mjs");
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
    assert.deepEqual(seen[0].body.response_format, { type: "json_object" });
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

test("garbled or empty answers are refused", () => {
    assert.throws(() => parseRecap("not json", 3), /garbled/);
    assert.throws(() => parseRecap(JSON.stringify({ bullets: [{ text: "  " }] }), 3), /empty/);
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
