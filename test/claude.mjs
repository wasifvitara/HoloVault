// "Ask Claude" without a page: the real SDK, talking to a stand-in for the Android
// shell. Any real request would go through globalThis.fetch, which fails the test.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const page = new EventTarget();
globalThis.window = page;
globalThis.fetch = () => assert.fail("a request was made outside the shell");
const {
  ask,
  carry,
  claudeState,
  costOf,
  dollars,
  ENDPOINT,
  explain,
  meansFor,
  MODELS,
  monthName,
  PROMPT,
  readingFrom,
  SCHEMA,
  setBudget,
  SYSTEM,
} = await import("../src/claude.js");

let passed = 0;
async function test(name, run) {
  sent.length = 0;
  shell = () => assert.fail("nothing should be sent");
  try {
    await run();
  } catch (e) {
    console.error("FAILED " + name);
    throw e;
  }
  passed++;
  if (process.env.VERBOSE) console.log("  ok", name);
}

const STATE = {
  key: true,
  month: "2027-01",
  spent: 10000000,
  requests: 1,
  budget: 5000000000,
};
const sent = [];
let shell;
const port = {
  postMessage(text) {
    const [, verb, id, rest] = /^claude:([a-z]+):([0-9a-f]{16})(?::(.*))?$/s.exec(text);
    const message = verb === "send" ? JSON.parse(rest) : rest;
    sent.push({ verb, message });
    queueMicrotask(() => {
      const out = shell(message, verb);
      if (out) port.onmessage({ data: "claude:" + verb + ":" + id + ":" + JSON.stringify(out) });
    });
  },
};
page.dispatchEvent(Object.assign(new Event("message"), { data: "vault", ports: [port] }));

const OUT = {
  name: "Pikachu",
  number: "025",
  printed_total: "165",
  set_name: "151",
  confidence: "high",
  wear: ["whitening along the top edge of the back"],
};
const message = (over = {}) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-6",
  content: [
    { type: "thinking", thinking: "", signature: "x" },
    { type: "text", text: JSON.stringify(OUT) },
  ],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 2300, output_tokens: 90 },
  ...over,
});
const text = (t) => [{ type: "text", text: t }];
const ok = (m, status = 200) => ({
  status,
  requestId: "req_1",
  retryAfter: "",
  body: typeof m === "string" ? m : JSON.stringify(m),
  state: STATE,
});
const refused = (status, type, message = "") => ({
  ...ok({ type: "error", error: { type, message } }, status),
  requestId: "",
});
const PHOTO = new Blob([new Uint8Array([255, 216, 1, 2, 3])], { type: "image/jpeg" });
const [OPUS, SONNET, HAIKU] = MODELS.map((m) => m.id);
const code = (p) =>
  p.then(
    () => assert.fail("expected a rejection"),
    (e) => e.code,
  );

await test("a reply becomes a reading", async () => {
  shell = () => ok(message());
  assert.deepEqual(await ask(OPUS, PHOTO), {
    model: OPUS,
    name: "Pikachu",
    number: "025/165",
    set: "151",
    confidence: "high",
    wear: OUT.wear,
  });
  assert.deepEqual(claudeState(), STATE);
  assert.equal(sent.length, 1);
});

await test("wear is used only from the models that can be trusted with it", async () => {
  for (const [model, want] of [
    [OPUS, OUT.wear],
    [SONNET, OUT.wear],
    [HAIKU, undefined],
  ]) {
    shell = () => ok(message({ model }));
    const r = await ask(model, PHOTO);
    assert.equal(r.name, "Pikachu");
    assert.deepEqual(r.wear, want, model);
    assert.equal("wear" in r, !!want);
    assert.equal(MODELS.find((m) => m.id === model).wear, !!want);
  }
  // Judged by the model that was asked, whatever the answer calls itself.
  shell = () => ok(message({ model: "claude-haiku-5-5-x" }));
  assert.equal("wear" in (await ask(HAIKU, PHOTO)), false);
});

await test("the request holds the instructions, the answer shape and one photo", async () => {
  for (const model of [OPUS, SONNET, HAIKU]) {
    sent.length = 0;
    shell = () => ok(message({ model }));
    await ask(model, PHOTO);
    const m = sent[0].message;
    assert.deepEqual(Object.keys(m).sort(), ["beta", "betas", "body", "version"]);
    assert.equal(m.version, "2026-10-21");
    // Exactly these, whatever a later SDK would like to add: the shell refuses others.
    assert.deepEqual(
      Object.keys(JSON.parse(m.body)).sort(),
      ["max_tokens", "messages", "model", "output_config", "system"],
    );
    const { output_config, ...body } = JSON.parse(m.body);
    assert.deepEqual(body, {
      model,
      max_tokens: 2048,
      system: SYSTEM,
      messages: [
        {
          role: "user",
          content: [
            {
              type: "image",
              source: { type: "base64", media_type: "image/jpeg", data: "/9gBAgM=" },
            },
            { type: "text", text: PROMPT },
          ],
        },
      ],
    });
    assert.deepEqual(Object.keys(output_config).sort(), ["effort", "format"]);
    assert.equal(output_config.effort, "low");
    const { type, schema, ...rest } = output_config.format;
    assert.equal(type, "json_schema");
    assert.deepEqual(rest, {});
    assert.deepEqual(Object.keys(schema.properties), Object.keys(SCHEMA.properties));
    assert.deepEqual(schema.required, Object.keys(SCHEMA.properties));
    assert.equal(schema.additionalProperties, false);
    // No beta of any kind, at the plain address: `carry` takes no other.
    assert.equal(m.beta, false);
    assert.equal(m.betas, "");
    assert.doesNotMatch(JSON.stringify(m), /held-by|authorization|bearer/i);
  }
});

await test("the request is one the shell accepts", async () => {
  // Main.java refuses anything else before it sends. Its version is read from it, so
  // that the two cannot drift apart.
  const java = await readFile(new URL("../android/java/Main.java", import.meta.url), "utf8");
  const [, version] = /\bCLAUDE_VERSION\s*=\s*"([^"]+)"/.exec(java) || [];
  assert(version, "CLAUDE_VERSION is in Main.java");
  const keys = (o) => Object.keys(o).sort();
  for (const model of [OPUS, SONNET, HAIKU]) {
    sent.length = 0;
    shell = () => ok(message({ model }));
    await ask(model, PHOTO);
    const { message: m } = sent[0],
      body = JSON.parse(m.body);
    assert.equal(m.version, version);
    assert.deepEqual([m.beta, m.betas], [false, ""]);
    assert.deepEqual(keys(body), ["max_tokens", "messages", "model", "output_config", "system"]);
    assert.equal(body.model, model);
    assert(Number.isInteger(body.max_tokens) && body.max_tokens >= 1 && body.max_tokens <= 2048);
    assert.equal(typeof body.system, "string");
    assert(body.system.length <= 4000);
    assert.equal(body.messages.length, 1);
    const [turn] = body.messages;
    assert.deepEqual(keys(turn), ["content", "role"]);
    assert.equal(turn.role, "user");
    assert.equal(turn.content.length, 2);
    const [image, words] = turn.content;
    assert.deepEqual(keys(image), ["source", "type"]);
    assert.equal(image.type, "image");
    assert.deepEqual(keys(image.source), ["data", "media_type", "type"]);
    assert.deepEqual([image.source.type, image.source.media_type], ["base64", "image/jpeg"]);
    assert.match(image.source.data, /^[A-Za-z0-9+/]+={0,2}$/);
    assert.deepEqual(keys(words), ["text", "type"]);
    assert.equal(words.type, "text");
    assert(words.text.length <= 500);
    const { effort, format } = body.output_config;
    assert.deepEqual(keys(body.output_config), ["effort", "format"]);
    assert.equal(effort, "low");
    assert.deepEqual(keys(format), ["schema", "type"]);
    assert.equal(format.type, "json_schema");
    assert(JSON.stringify(format.schema).length <= 8000);
  }
});

await test("the measured instructions are unchanged, with wear added", () => {
  assert(
    SYSTEM.startsWith(
      "You read photographs of Pokémon trading cards for a collector's catalogue. Report what is printed on the card. The collector number is small print near the bottom edge, such as 238/191, 4/102 or SWSH020. When something is hard to read, give your best reading and lower the confidence; leave a field empty only if nothing is there. ",
    ),
  );
  assert.match(SYSTEM, /at most six/);
  assert.match(SYSTEM, /do not grade the card or judge whether it is genuine\.$/);
  assert.equal(PROMPT, "Read this card.");
});

await test("only the one address is carried", async () => {
  const post = { method: "POST", body: "{}" };
  for (const [url, init] of [
    ["https://api.anthropic.com/v1/messages/count_tokens", post],
    ["https://api.anthropic.com/v1/messages?beta=true&x=1", post],
    ["https://api.anthropic.com/v1/messages?beta=true", post],
    ["https://api.anthropic.com/v1/messages#x", post],
    ["http://api.anthropic.com/v1/messages", post],
    ["https://api.anthropic.com.example.org/v1/messages", post],
    ["https://example.org/v1/messages", post],
    [ENDPOINT, { method: "GET" }],
    [ENDPOINT, { method: "PUT", body: "{}" }],
    [ENDPOINT, { method: "POST", body: new Uint8Array(2) }],
    [ENDPOINT, undefined],
  ])
    assert.equal(await code(carry(url, init)), "rejected", url);
  assert.deepEqual(sent, []);
  shell = () => ({ ...ok("{}", 429), retryAfter: "7" });
  const r = await carry(new URL(ENDPOINT), {
    method: "post",
    headers: { "anthropic-version": "v", "anthropic-beta": "a,b", authorization: "secret" },
    body: "{}",
  });
  assert.deepEqual(sent[0].message, { beta: false, version: "v", betas: "a,b", body: "{}" });
  assert.deepEqual(
    [r.status, r.headers.get("request-id"), r.headers.get("retry-after"), await r.text()],
    [429, "req_1", "7", "{}"],
  );
});

await test("each way an answer can fail has its own sentence, and none is retried", async () => {
  const cases = {
    "no-key": { status: 0, error: "no-key", state: STATE },
    budget: { status: 0, error: "budget", state: STATE },
    offline: { status: 0, error: "offline", state: STATE },
    locked: { status: 0, error: "locked", state: STATE },
    busy: { status: 0, error: "busy", state: STATE },
    "too-large": { status: 0, error: "too-large", state: STATE },
    failed: { status: 0, error: "failed", state: STATE },
    refusal: ok(message({ stop_reason: "refusal", content: [] })),
    // Cut off in the middle of the JSON.
    cut: ok(message({ stop_reason: "max_tokens", content: text('{"name":"Pik') })),
    schema: ok(message({ stop_reason: "schema_enforcement_failed", content: text('{"na') })),
    stopped: ok(message({ stop_reason: "pause_turn" })),
    key: refused(401, "authentication_error"),
    billing: refused(402, "billing_error"),
    access: refused(403, "permission_error"),
    model: refused(404, "not_found_error"),
    limit: refused(429, "rate_limit_error"),
    down: refused(529, "overloaded_error"),
    rejected: refused(400, "invalid_request_error"),
  };
  const said = new Set();
  for (const model of [OPUS, HAIKU])
    for (const [want, reply] of Object.entries(cases)) {
      sent.length = 0;
      shell = () => reply;
      const e = await ask(model, PHOTO).catch((e) => e);
      assert.equal(e.code, want, want);
      assert.equal(sent.length, 1, want + " was sent again");
      const words = explain(e);
      said.add(words);
      assert.match(words, /^[A-Z].*\.$/);
      assert.doesNotMatch(words, /!|undefined|status|error|JSON|schema/);
    }
  assert.equal(said.size, Object.keys(cases).length);
  // The rest fall under the same headings.
  for (const [want, reply] of [
    ["failed", { status: 0, error: "constructor", state: STATE }],
    ["too-large", refused(413, "request_too_large")],
    ["down", refused(500, "api_error")],
    ["refusal", ok(message({ stop_reason: "refusal", content: text('{"name":') }))],
    ["refusal", ok(message({ stop_reason: "refusal" }))],
    ["cut", ok(message({ stop_reason: "max_tokens" }))],
    ["schema", ok(message({ stop_reason: "schema_enforcement_failed" }))],
    ["schema", ok(message({ content: [] }))],
    ["schema", ok(message({ content: text("not json") }))],
    ["schema", ok(message({ content: text(JSON.stringify({ ...OUT, confidence: "sure" })) }))],
    ["schema", ok(message({ content: text("null") }))],
    ["schema", ok("{}")],
  ]) {
    shell = () => reply;
    assert.equal(await code(ask(OPUS, PHOTO)), want, JSON.stringify(reply).slice(0, 200));
  }
  // Nothing comes back at all.
  shell = () => null;
  assert.equal(await code(ask(OPUS, PHOTO, { ms: 30 })), "late");
  assert.match(explain(new Error("x")), /connection to Claude failed/);
});

await test("Anthropic's own words follow ours, for its refusals only", async () => {
  const LOW = "Your credit balance is too low to access the Anthropic API.";
  const says = async (reply, model = OPUS) => {
    shell = () => reply;
    return explain(await ask(model, PHOTO).catch((e) => e));
  };
  const ours = "Anthropic could not accept this request.";
  assert.equal(
    await says(refused(400, "invalid_request_error", LOW)),
    ours + " Anthropic said: “" + LOW + "”",
  );
  assert.equal(await says(refused(400, "invalid_request_error")), ours);
  assert.equal(await says(refused(400, "invalid_request_error", " \n ")), ours);
  for (const status of [401, 402, 403, 404, 413, 429, 500, 529]) {
    const plain = await says(refused(status, "x"));
    assert.equal(await says(refused(status, "x", LOW), HAIKU), plain + " Anthropic said: “" + LOW + "”");
  }
  const long = await says(refused(400, "invalid_request_error", "y".repeat(5000)));
  assert.equal(long, ours + " Anthropic said: “" + "y".repeat(300) + "”");
  // The shell's refusals, a lost connection and an answer not used have none.
  for (const reply of [
    { status: 0, error: "budget", body: JSON.stringify({ error: { message: LOW } }), state: STATE },
    { status: 0, error: "too-large", state: STATE },
    { status: 0, error: "failed", state: STATE },
    ok(message({ stop_reason: "refusal", error: { message: LOW } })),
  ])
    assert.doesNotMatch(await says(reply), /Anthropic said/);
});

await test("the budget refusal names the budget", async () => {
  shell = () => ({ status: 0, error: "budget", state: { ...STATE, budget: 2500000000 } });
  const e = await ask(OPUS, PHOTO).catch((e) => e);
  assert.equal(
    explain(e),
    "Not enough of this month’s Claude budget of US$2.50 is left for this model, so nothing was sent. A cheaper model or a higher budget in Settings may let it through.",
  );
});

await test("an answer is checked and tidied before it is used", () => {
  const read = (over) => readingFrom({ ...OUT, ...over }, OPUS);
  for (const bad of [
    null,
    { name: 5 },
    { number: null },
    { confidence: "certain" },
    { wear: "none" },
    { wear: [1] },
  ])
    assert.equal(bad ? read(bad) : readingFrom(null, OPUS), null);
  assert.equal(read({ number: "SWSH020", printed_total: "" }).number, "SWSH020");
  assert.equal(read({ number: "238/191", printed_total: "191" }).number, "238/191");
  assert.equal(read({ number: "# 4", printed_total: "/102" }).number, "4/102");
  assert.equal(read({ number: "", printed_total: "102" }).number, "");
  assert.equal(read({ name: " Mew\n ex " }).name, "Mew ex");
  const many = Array.from({ length: 9 }, (_, k) => "scratch " + k);
  assert.equal(read({ wear: many }).wear.length, 6);
  assert.deepEqual(
    read({
      wear: [
        "looks near mint",
        "Beckett would like it",
        "SGC slab",
        "the card looks real",
        "print looks legit",
        "seems legitimate",
        "a forged signature",
        "possible forgery",
        "may be a reprint",
        "bootleg print",
        "gem condition",
        "about 9.5/10",
        "10 / 10 corners",
        "PSA 9 candidate",
        "print suggests a counterfeit",
        "appears authentic",
        "",
        "crease at the left edge",
        "crease at the left edge",
      ],
    }).wear,
    ["crease at the left edge"],
  );
});

await test("money is whole nano-dollars", async () => {
  shell = (n) => ({ ...STATE, budget: +n });
  for (const [typed, want] of [
    [5, "5000000000"],
    [0, "0"],
    [0.07, "70000000"],
    [19.99, "19990000000"],
    [50, "50000000000"],
  ]) {
    sent.length = 0;
    assert.equal((await setBudget(typed)).budget, +want);
    assert.equal(sent[0].message, want);
  }
  assert.equal(monthName("2027-02"), "February 2027");
  assert.equal(monthName("2026-12"), "December 2026");
  for (const odd of ["2027-13", "2027-00", "", undefined]) assert.equal(monthName(odd), "This month");
  assert.equal(dollars(0), "US$0.00");
  assert.equal(dollars(333000), "US$0.0003");
  assert.equal(dollars(5e9), "US$5.00");
});

await test("what a batch costs is said in round figures", () => {
  const [opus, sonnet, haiku] = MODELS;
  for (const [model, n, want] of [
    [opus, 1, "about 0.8 US cents"],
    [sonnet, 23, "about 9.2 US cents"],
    [opus, 23, "about 18 US cents"],
    [opus, 300, "about US$2.40"],
    [haiku, 1, "less than a tenth of a US cent"],
    [haiku, 40, "about 1.2 US cents"],
  ])
    assert.equal(costOf(model, n), want);
});

await test("every refusal says what it means for the photos after it", () => {
  for (const [code, want] of [
    ["server:budget", "stop"],
    ["budget", "stop"],
    ["no-key", "stop"],
    ["key", "stop"],
    ["rejected", "stop"],
    ["server:signed-out", "stop"],
    ["server:not-owner", "stop"],
    ["server:version", "stop"],
    ["server:unavailable", "stop"],
    ["server:stuck", "stop"],
    ["server:slow_down", "wait"],
    ["server:busy", "wait"],
    ["locked", "wait"],
    ["refusal", "next"],
    ["server:bad-request", "next"],
    ["photo", "next"],
    ["failed", "unsure"],
    ["server:late", "unsure"],
    ["interrupted", "unsure"],
    ["server:trouble", "unsure"],
    // Not one of ours: nobody can say whether it was charged.
    ["something else", "unsure"],
    [undefined, "unsure"],
  ])
    assert.equal(meansFor(code), want, code);
  // Anthropic's 429: only its words tell a limit that passes from one that does not.
  for (const at of ["limit", "server:limit"]) {
    assert.equal(meansFor(at), "wait");
    assert.equal(meansFor(at, "This request would exceed your rate limit."), "wait");
    assert.equal(meansFor(at, "You have reached your specified API usage limits."), "stop");
  }
});

console.log("Claude request tests passed: " + passed);
