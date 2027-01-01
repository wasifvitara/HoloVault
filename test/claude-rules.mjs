// The rules of the Edge Function ask-claude, without a server: what it agrees to ask, what that
// can cost, what an answer did cost, and what the phone is told. The cases are those of the
// Android shell's own tests (test/shell/CostTest, ReleaseTest, ErrorTest and RealAnswerTest),
// because the two guard the same money. The function itself is tested in test/cloud/claude.mjs.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import * as card from "../supabase/functions/_shared/card.js";
import {
  address,
  ANTHROPIC,
  checked,
  cost,
  harmless,
  keyFrom,
  MAX_ANSWER,
  MAX_IMAGE,
  MIN_IMAGE,
  most,
  ORIGIN,
  outcome,
  params,
  REJECTED,
  REJECTIONS,
} from "../supabase/functions/ask-claude/rules.js";

const OPUS = "claude-opus-5-6",
  SONNET = "claude-sonnet-5-6",
  HAIKU = "claude-haiku-5-5";
const read = (path) => readFile(new URL("../" + path, import.meta.url), "utf8");
const java = await read("android/java/Main.java");
let passed = 0;
function test(name, run) {
  try {
    run();
  } catch (e) {
    console.error("FAILED " + name);
    throw e;
  }
  passed++;
}
const format = jsonSchemaOutputFormat(card.SCHEMA);
const request = (model, image = "/9j/") => {
  const asked = params(model, image, format);
  return { asked, body: JSON.stringify(asked) };
};
const tenthMore = (n) => n + Math.floor((n + 9) / 10);

// ---- The same rules as the shell ---------------------------------------------------
test("the limits and lists are the shell's", () => {
  const number = (name) =>
    Number(new RegExp(`\\b${name} =\\s*(\\d+)L?;`).exec(java)?.[1] ?? assert.fail("no " + name));
  const list = (name) =>
    new RegExp(`\\b${name} = Arrays\\.asList\\(([^)]*)\\)`).exec(java)[1].match(/[a-z_]+|\d+/g);
  assert.deepEqual(list("REJECTED").map(Number), REJECTED);
  assert.deepEqual(list("REJECTIONS"), REJECTIONS);
  assert.equal(number("MAX_IMAGE"), MAX_IMAGE);
  assert.equal(number("IMAGE_TOKENS"), card.IMAGE_TOKENS);
  assert.equal(number("ADDED_TOKENS"), card.ADDED_TOKENS);
  assert.equal(number("LONG_PROMPT"), card.LONG_PROMPT);
  assert.match(java, /MAX_ANSWER = 1 << 20;/);
  assert.equal(MAX_ANSWER, 1 << 20);
  const other = /OTHER_PRICE = \{ ([^}]*) \}/.exec(java)[1].split(", ").map(Number);
  assert.deepEqual(other, card.OTHER_PRICE);
  for (const [model, price] of Object.entries(card.PRICES)) {
    const theirs = new RegExp(`"${model}",\\s*new long\\[\\] \\{ ([^}]*) \\}`).exec(java);
    assert.deepEqual(theirs[1].split(", ").map(Number), price, model);
    for (let j = 0; j < 4; j++) assert.ok(other[j] > price[j] && price[j] > 0);
  }
});

// ---- The request ---------------------------------------------------------------------
// A JPEG's first three bytes and its last two, at the least length that is taken.
const jpeg = (length, end = "/9k=") => "/9j/" + "A".repeat(length - 4 - end.length) + end;
const IMAGE = jpeg(MIN_IMAGE);
const good = { model: OPUS, image: IMAGE, asked: card.ASKED };
test("the three names and nothing else", () => {
  for (const model of card.MODEL_IDS)
    assert.deepEqual(checked(JSON.stringify({ ...good, model })), { model, image: good.image });
  const bad = { status: 400, error: "bad_request" };
  const shapes = {
    nothing: "",
    "not JSON": "{",
    null: "null",
    "a list": "[]",
    text: '"x"',
    "another name": JSON.stringify({ ...good, max_tokens: 9 }),
    "__proto__ as a name": JSON.stringify(good).slice(0, -1) + ',"__proto__":{}}',
    "another model": JSON.stringify({ ...good, model: "claude-opus-4-1" }),
    "a name every object has": JSON.stringify({ ...good, model: "constructor" }),
    "a model that is a list": JSON.stringify({ ...good, model: [OPUS] }),
    "an image that is not text": JSON.stringify({ ...good, image: 5 }),
    "an image that is a list": JSON.stringify({ ...good, image: [IMAGE] }),
    "no image": JSON.stringify({ ...good, image: "" }),
    "a version as text": JSON.stringify({ ...good, asked: "1" }),
    "a version of 1.5": JSON.stringify({ ...good, asked: 1.5 }),
    "a version of 0": JSON.stringify({ ...good, asked: 0 }),
    "a version of null": JSON.stringify({ ...good, asked: null }),
  };
  for (const name of Object.keys(good)) {
    const { [name]: _, ...rest } = good;
    shapes["without " + name] = JSON.stringify(rest);
  }
  for (const image of [
    "/9j",
    IMAGE + "A",
    "/9j/",
    jpeg(MIN_IMAGE - 4),
    jpeg(MIN_IMAGE, ""),
    jpeg(MIN_IMAGE, "/9g="),
    jpeg(MIN_IMAGE, "2f8="),
    "AAAA" + IMAGE,
    IMAGE + "AAAA",
    jpeg(MIN_IMAGE, "A==="),
    jpeg(MIN_IMAGE, "AA=A/9k="),
    jpeg(MIN_IMAGE, "AAA\n/9k="),
    jpeg(MIN_IMAGE, "/9k\n"),
    jpeg(MIN_IMAGE, "AA A/9k="),
    jpeg(MIN_IMAGE, "AAA-/9k="),
    jpeg(MIN_IMAGE, "AAA_/9k="),
    "data:image/jpeg;base64," + IMAGE,
    "data" + IMAGE,
    "iVBORw0KGgo=",
    jpeg(MIN_IMAGE, "AAA\u00e9/9k="),
    "====",
  ])
    shapes["the image " + JSON.stringify(image)] = JSON.stringify({ ...good, image });
  for (const [name, text] of Object.entries(shapes)) assert.deepEqual(checked(text), bad, name);
});
test("the end of a JPEG, however it falls in the last four characters", () => {
  // The length decides the padding: none, one or two.
  for (const extra of [0, 1, 2]) {
    const bytes = Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff]),
      Buffer.alloc(300 + extra, 7),
      Buffer.from([0xff, 0xd9]),
    ]);
    const image = bytes.toString("base64");
    assert.equal(checked(JSON.stringify({ ...good, image })).image, image, "extra " + extra);
    for (const cut of [1, 2, 3]) {
      const short = bytes.subarray(0, -cut).toString("base64");
      const { error } = checked(JSON.stringify({ ...good, image: short }));
      assert.equal(error, "bad_request", `extra ${extra}, cut ${cut}`);
    }
  }
});
test("another version is told the server's", () => {
  assert.deepEqual(checked(JSON.stringify({ ...good, asked: card.ASKED + 1 })), {
    status: 409,
    error: "version",
    asked: card.ASKED,
  });
});
test("an image at the limit, and one over", () => {
  const image = jpeg(MAX_IMAGE);
  assert.equal(checked(JSON.stringify({ ...good, image })).image, image);
  for (const more of ["A", "AAAA"])
    assert.deepEqual(checked(JSON.stringify({ ...good, image: image + more })), {
      status: 413,
      error: "too_large",
    });
});

// The phone's own request, caught where it would be handed to the shell, and this one, caught
// where it would go out.
{
  const page = new EventTarget();
  globalThis.window = page;
  const { ask } = await import("../src/claude.js");
  let phones;
  const port = {
    postMessage(text) {
      const [, id, rest] = /^claude:send:([0-9a-f]{16}):(.*)$/s.exec(text);
      phones = JSON.parse(rest);
      queueMicrotask(() =>
        port.onmessage({ data: `claude:send:${id}:{"status":0,"error":"failed"}` }),
      );
    },
  };
  page.dispatchEvent(Object.assign(new Event("message"), { data: "vault", ports: [port] }));
  const photo = new Blob([Uint8Array.of(0xff, 0xd8, 0xff, 0xe0, 1, 2)]);
  for (const model of card.MODEL_IDS) {
    await ask(model, photo).catch(() => {});
    const { asked, body } = request(model, "/9j/4AEC");
    let mine;
    await new Anthropic({
      apiKey: "x",
      authToken: null,
      baseURL: ANTHROPIC,
      maxRetries: 0,
      logLevel: "off",
      openTelemetry: false,
      fetch: async (url, init) => {
        mine = { url: String(url), ...init };
        return Response.json({});
      },
    }).messages.create(asked);
    test(model + ": the same request as the phone makes", () => {
      assert.deepEqual(JSON.parse(mine.body), JSON.parse(phones.body));
      assert.equal(mine.body, body, "the SDK sends exactly the text that was counted");
      assert.equal(mine.url, ANTHROPIC + "/v1/messages");
      assert.equal(mine.headers.get("anthropic-version"), phones.version);
      assert.equal(mine.headers.get("anthropic-beta") ?? "", phones.betas);
    });
  }
}

// ---- The most it can cost ----------------------------------------------------------------
test("a token a byte, the image, the allowance and the answer", () => {
  const size = (b) => Buffer.byteLength(b.replace('"/9j/"', ""));
  for (const [model, input, output] of [
    [OPUS, 4000, 20000],
    [SONNET, 2000, 10000],
    [HAIKU, 100, 500],
  ]) {
    const { asked, body } = request(model);
    // Pokémon has a letter of two bytes.
    assert.ok(Buffer.byteLength(body) > body.length);
    const want = tenthMore((size(body) + 4784 + 2048) * input + 2048 * output);
    assert.equal(most(asked, body), want);
    const large = request(model, "/9j/" + "a/+b".repeat(500000));
    assert.equal(most(large.asked, large.body), want, "an image counts the same whatever its size");
  }
});

// ---- What an answer cost --------------------------------------------------------------------
const MOST = 77;
// All of an answer but its model and its usage.
const MESSAGE = '{"type":"message","content":[],"stop_reason":"end_turn",';
const usage = (model, text) => `${MESSAGE}"model":"${model}","usage":{${text}}}`;
const GLOBAL = '"inference_geo":"global",',
  TOKENS = '"input_tokens":1000,"output_tokens":100';
const costs = (name, answer, asked, want) =>
  test("cost: " + name, () => assert.equal(cost(answer, asked, MOST), want));
costs("Opus", usage(OPUS, GLOBAL + TOKENS), OPUS, 6000000);
costs("Sonnet", usage(SONNET, GLOBAL + TOKENS), SONNET, 3000000);
costs("Haiku", usage(HAIKU, GLOBAL + TOKENS), HAIKU, 150000);
costs(
  "Haiku, a prompt of 100,000",
  usage(HAIKU, GLOBAL + '"input_tokens":100000,"output_tokens":10'),
  HAIKU,
  10005000,
);
costs(
  "Haiku, a prompt of 100,001",
  usage(HAIKU, GLOBAL + '"input_tokens":100001,"output_tokens":10'),
  HAIKU,
  50025500,
);
costs(
  "what came from the cache is part of the prompt's length",
  usage(HAIKU, GLOBAL + '"input_tokens":99000,"cache_read_input_tokens":1001,"output_tokens":10'),
  HAIKU,
  50025500,
);
costs(
  "a cache write costs double, a read the input price",
  usage(OPUS, GLOBAL + TOKENS + ',"cache_creation_input_tokens":10,"cache_read_input_tokens":5'),
  OPUS,
  6100000,
);
costs(
  "no cache counts",
  usage(
    OPUS,
    GLOBAL + TOKENS + ',"cache_creation_input_tokens":null,"cache_read_input_tokens":null',
  ),
  OPUS,
  6000000,
);
costs(
  "the totals count, not a list of attempts",
  usage(OPUS, GLOBAL + TOKENS + ',"iterations":[{"input_tokens":9}]'),
  OPUS,
  6000000,
);
costs(
  "an answer's text cannot pose as its usage",
  usage(OPUS, GLOBAL + TOKENS).replace("[]", '[{"text":"{\\"output_tokens\\":999999}"}]'),
  OPUS,
  6000000,
);
costs(
  "another model is charged at the top rate",
  usage("claude-haiku-4-5", GLOBAL + TOKENS),
  HAIKU,
  24000000,
);
for (const model of ["x", SONNET, "constructor"])
  test("cost: a model not asked, never under what was set aside: " + model, () => {
    const answer = usage(model, GLOBAL + '"input_tokens":1,"output_tokens":0');
    assert.equal(cost(answer, OPUS, 50000), 50000);
  });
costs(
  "one token in all is enough, and it may be from the cache",
  usage(OPUS, GLOBAL + '"input_tokens":0,"cache_read_input_tokens":1,"output_tokens":0'),
  OPUS,
  4000,
);
for (const where of [
  "",
  '"inference_geo":null,',
  '"inference_geo":"us",',
  '"inference_geo":"not_available",',
  '"inference_geo":"Global",',
  '"inference_geo":7,',
])
  costs("a tenth more for [" + where + "]", usage(OPUS, where + TOKENS), OPUS, 6600000);
const whole = usage(OPUS, GLOBAL + TOKENS);
for (const answer of [
  "",
  "[]",
  "null",
  "<html>",
  "data: " + whole,
  whole + "x",
  whole.slice(0, -1),
  MESSAGE + '"model":"claude-opus-5-6"}',
  MESSAGE + `"usage":{${GLOBAL + TOKENS}}}`,
  // Successes that are not a complete answer of Claude's.
  '{"model":"claude-opus-5-6","usage":{"input_tokens":0,"output_tokens":0}}',
  whole.replace('"type":"message",', ""),
  whole.replace('"message"', '"error"'),
  whole.replace('"message"', "null"),
  whole.replace('"content":[],', ""),
  whole.replace("[]", "null"),
  whole.replace("[]", "{}"),
  whole.replace("[]", '"[]"'),
  whole.replace('"stop_reason":"end_turn",', ""),
  whole.replace('"end_turn"', "null"),
  whole.replace('"end_turn"', '""'),
  whole.replace('"end_turn"', "5"),
  usage(OPUS, '"input_tokens":5'),
  usage(OPUS, '"output_tokens":5'),
  usage(OPUS, '"input_tokens":-5,"output_tokens":1'),
  usage(OPUS, '"input_tokens":"5","output_tokens":1'),
  usage(OPUS, '"input_tokens":9e18,"output_tokens":1'),
  usage(OPUS, '"input_tokens":1000000001,"output_tokens":1'),
  usage(OPUS, TOKENS + ',"cache_read_input_tokens":1.5'),
  usage(OPUS, TOKENS + ',"cache_creation_input_tokens":-1'),
  // Only what is written as a whole number.
  usage(OPUS, '"input_tokens":5.0,"output_tokens":1'),
  usage(OPUS, '"input_tokens":1e3,"output_tokens":1'),
  // A photo cannot come to no tokens at all.
  usage(OPUS, GLOBAL + '"input_tokens":0,"output_tokens":0'),
  usage(OPUS, GLOBAL + '"input_tokens":0,"output_tokens":5'),
  usage(
    OPUS,
    '"input_tokens":0,"cache_read_input_tokens":0,"cache_creation_input_tokens":0,"output_tokens":5',
  ),
  MESSAGE + '"model":"claude-opus-5-6","usage":[]}',
])
  costs("not clear in " + answer, answer, OPUS, null);

// ---- Three real answers -------------------------------------------------------------------------
for (const [model, want, reading] of [
  [OPUS, 1464 * 4000 + 48 * 20000, "Charizard"],
  [SONNET, 1464 * 2000 + 52 * 10000, "Charizard"],
  [HAIKU, 1422 * 100 + 89 * 500, "Charizard"],
]) {
  const text = await read(`test/fixtures/claude/${model}.json`);
  test(model + ": a real answer", () => {
    const { asked, body } = request(model);
    const aside = most(asked, body);
    assert.equal(want, { [OPUS]: 6816000, [SONNET]: 3448000, [HAIKU]: 186700 }[model]);
    assert.ok(aside > want, "more was set aside");
    const o = outcome({ status: 200, text }, model, aside);
    assert.equal(o.cost, want);
    assert.equal(o.say.status, "ok");
    assert.equal(o.say.model, model);
    assert.equal(o.say.output.name, reading);
    assert.deepEqual(o.say.output, JSON.parse(JSON.parse(text).content[0].text));
  });
}

// ---- What is released and what is said --------------------------------------------------------------
const KEPT = null;
const error = (type, message = '""') =>
  `{"type":"error","error":{"type":"${type}","message":${message}}}`;
const says = (status, text) => outcome({ status, text }, OPUS, MOST);
test("released only when the status and the type both say rejected", () => {
  for (const status of [
    400, 401, 402, 403, 404, 413, 429, 302, 408, 409, 418, 422, 499, 500, 503, 504, 529,
  ])
    for (const type of [
      ...REJECTIONS,
      "timeout_error",
      "api_error",
      "overloaded_error",
      "conflict_error",
      "new_error",
    ])
      assert.deepEqual(
        says(status, error(type)),
        {
          cost: REJECTED.includes(status) && REJECTIONS.includes(type) ? 0 : KEPT,
          say: { status: "anthropic", code: status, type, message: "" },
        },
        status + " " + type,
      );
});
test("an answer that is not Anthropic's kind of error", () => {
  for (const text of [
    "",
    "<html>",
    "[]",
    '{"type":"error"}',
    '{"type":"error","error":"x"}',
    '{"type":"error","error":{"type":5}}',
    '{"type":"message","error":{"type":"rate_limit_error"}}',
    error("rate_limit_error") + "x",
    error("rate_limit_error").slice(0, -1),
    error("Rate_Limit"),
    error("sk-ant-x"),
    error("a".repeat(41)),
    error('a\\"b'),
    error("Bad", '"hello"'),
  ])
    assert.deepEqual(
      says(429, text),
      { cost: KEPT, say: { status: "anthropic", code: 429, type: "api_error", message: "" } },
      text,
    );
});

const message = (over) =>
  JSON.stringify({
    type: "message",
    model: OPUS,
    content: [{ type: "text", text: '{"name":"Mew"}' }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1000, output_tokens: 100, inference_geo: "global" },
    ...over,
  });
test("answers of Claude's that cannot be used are counted at their cost", () => {
  const text = (...t) => t.map((text) => ({ type: "text", text }));
  for (const [over, status] of [
    [{ stop_reason: "refusal", content: [] }, "refusal"],
    [{ stop_reason: "max_tokens" }, "cut"],
    [{ stop_reason: "model_context_window_exceeded" }, "cut"],
    [{ stop_reason: "schema_enforcement_failed" }, "schema"],
    [{ stop_reason: "pause_turn" }, "stopped"],
    [{ stop_reason: "constructor" }, "stopped"],
    [{ content: [] }, "schema"],
    [{ content: [null] }, "schema"],
    [{ content: text('{"name":"Me') }, "schema"],
    [{ content: text("[1]") }, "schema"],
    [{ content: text('"x"') }, "schema"],
  ])
    assert.deepEqual(
      says(200, message(over)),
      { cost: 6000000, say: { status } },
      JSON.stringify(over),
    );
  assert.deepEqual(
    says(200, message({ content: [{ type: "thinking", thinking: "{}" }, ...text('{"a":1}')] })).say
      .output,
    { a: 1 },
  );
});
test("an answer without a readable cost is passed on, and keeps what was set aside", () => {
  const o = says(200, message({ usage: { input_tokens: "5" } }));
  assert.equal(o.cost, KEPT);
  assert.deepEqual(o.say, { status: "ok", model: OPUS, output: { name: "Mew" } });
});
test("a message that says it used nothing keeps what was set aside", () => {
  const o = says(200, message({ usage: { input_tokens: 0, output_tokens: 0 } }));
  assert.deepEqual([o.cost, o.say.status], [KEPT, "ok"]);
});
test("another model that answers is named, and never counted under what was set aside", () => {
  const o = outcome({ status: 200, text: message({ model: "claude-new" }) }, OPUS, 50000000);
  assert.deepEqual([o.cost, o.say.model], [50000000, "claude-new"]);
});
test("no complete answer, or a success that is not an answer", () => {
  const failed = { cost: KEPT, say: { status: "failed" } };
  assert.deepEqual(outcome(null, OPUS, MOST), failed);
  for (const text of [
    "",
    "<html>",
    "[]",
    message({}).slice(0, -1),
    error("invalid_request_error"),
    message({ type: "other" }),
    message({ content: "x" }),
    message({ stop_reason: null }),
    message({ stop_reason: undefined }),
    '{"model":"claude-opus-5-6","usage":{"input_tokens":0,"output_tokens":0}}',
  ])
    assert.deepEqual(says(200, text), failed, text);
});

// ---- Anthropic's words ------------------------------------------------------------------------------
const KEY = "sk-ant-" + "MadeUp_".repeat(14);
test("harmless messages are shown whole", () => {
  const regain = " You will regain access on 2027-02-01 at 00:00 UTC.";
  for (const text of [
    "Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
    "You have reached your specified workspace API usage limits." + regain,
    "You have reached your specified API usage limits." + regain,
    "You have reached your API usage limits: your organization has crossed its monthly API usage threshold, set based on your organization's API tier." +
      regain,
    "a.,:;'\"()/%$&?!+=_- 9",
    "word ".repeat(60),
    "a".repeat(19) + "." + "b".repeat(19),
  ]) {
    assert.equal(harmless(text), text);
    assert.equal(says(400, error("invalid_request_error", JSON.stringify(text))).say.message, text);
  }
});
test("anything that could be part of a key is left out", () => {
  const escaped = [...KEY]
    .map((c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
    .join("");
  for (const text of [
    KEY,
    KEY.slice(0, 50) + " " + KEY.slice(50),
    KEY.slice(50),
    "invalid x-api-key: " + KEY + ", check it.",
    escaped,
    "invalid key " + escaped + ".",
    "a key starts sk-ant",
    "SK-ANT",
    "s\\u006b-ant",
    "sk\\u200b-ant",
    "a".repeat(20),
    "word ".repeat(60) + "x",
    "one\\ntwo",
    "one\\n",
    "one\\ttwo",
    "<b>hi</b>",
    "\\u003cb\\u003ehi",
    "caf\\u00e9",
    "\\uff53\\uff4b",
    "a\\\\b",
  ])
    assert.equal(says(400, error("invalid_request_error", '"' + text + '"')).say.message, "", text);
  for (const json of ["5", "null", '["hi"]', '{"a":"hi"}'])
    assert.equal(says(400, error("invalid_request_error", json)).say.message, "", json);
});

// ---- Settings ------------------------------------------------------------------------------------------
test("what counts as a key", () => {
  assert.equal(keyFrom(KEY), KEY);
  assert.equal(keyFrom(KEY + "\n"), KEY);
  for (const text of [
    undefined,
    "",
    "x",
    "sk-ant-admin01-" + "a".repeat(40),
    "sk-ant-short",
    KEY + " " + KEY,
  ])
    assert.equal(keyFrom(text), null, text);
});
test("no setting can send the request elsewhere on a hosted project", () => {
  const at = (env) => address((name) => env[name]);
  const local = { SUPABASE_URL: "http://kong:8000", CLAUDE_STAND_IN_PORT: "54390" };
  assert.equal(at(local), "http://host.docker.internal:54390");
  assert.equal(at({ SUPABASE_URL: "http://kong:8000" }), ANTHROPIC);
  for (const over of [
    { SUPABASE_URL: "https://abcdefghijklmnopqrst.supabase.co" },
    { SUPABASE_URL: undefined },
    { SUPABASE_URL: "http://kong:8000.evil.example" },
    { DENO_DEPLOYMENT_ID: "x_y_1" },
    { SB_REGION: "ap-southeast-2" },
    { CLAUDE_STAND_IN_PORT: "" },
    { CLAUDE_STAND_IN_PORT: "80@evil.example" },
    { CLAUDE_STAND_IN_PORT: "54390/x" },
  ])
    assert.equal(at({ ...local, ...over }), ANTHROPIC, JSON.stringify(over));
});
const pinned = await read("node_modules/@anthropic-ai/sdk/package.json");
const imports = await read("supabase/functions/ask-claude/deno.json");
const source = await read("supabase/functions/ask-claude/index.ts");
const shared = await read("supabase/functions/_shared/card.js");
const rules = await read("supabase/functions/ask-claude/rules.js");
test("nothing in the function can write to its log", () => {
  for (const text of [source, shared, rules]) assert.doesNotMatch(text, /console\s*[.[]|Deno\.std/);
});
test("one version of the SDK, and the page's own origin", () => {
  const { version } = JSON.parse(pinned);
  for (const at of Object.values(JSON.parse(imports).imports))
    assert.match(
      at,
      new RegExp("^npm:@anthropic-ai/sdk@" + version.replaceAll(".", "\\.") + "(/|$)"),
    );
  assert.ok(java.includes(ORIGIN));
});

console.log(passed + " rules of the server's Ask Claude passed");
