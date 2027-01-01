// End-to-end checks of "Ask Claude" through the owner's server (supabase/README.md, section 8).
//
//   npm run test:cloud-claude        (needs the local stack: npx supabase start)
//
// It serves the real Edge Function on the local stack, with a made-up key and with a stand-in
// for Anthropic on this computer, so nothing is sent to Anthropic and nothing is paid for. It
// takes about two minutes, one of them spent waiting for the function to give up on an answer.
//
// One case can make a real, paid request. It is off unless asked for, and then it is the only
// one that runs, against a function that is already being served with a real key:
//
//   npx supabase functions serve --env-file <file with ANTHROPIC_API_KEY>     in one terminal
//   CLAUDE_REAL=1 node test/cloud/claude.mjs                                  in another
//
// CLAUDE_TEST_PHOTO names a JPEG to send instead of a tiny plain one, and CLAUDE_TEST_MODEL a
// model instead of Haiku. SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY and SUPABASE_SECRET_KEY point
// it at another project.
//
// It creates two throwaway users, makes one the owner, and removes everything it made. It
// refuses to run where a real owner is registered unless ALLOW_OWNER_RESET=1, and then puts that
// owner back. Keys, passwords and tokens are never printed.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { ASKED, MODEL_IDS, SCHEMA } from "../../supabase/functions/_shared/card.js";
import {
  MAX_IMAGE,
  most,
  ORIGIN,
  params,
  REJECTED,
  REJECTIONS,
} from "../../supabase/functions/ask-claude/rules.js";
import {
  admin,
  arrived,
  asideFor as asideOf,
  BASE,
  brief,
  changed,
  check,
  clear,
  closeAll,
  COST,
  DB,
  DEFAULT,
  docker,
  error,
  fixture,
  HAIKU,
  JWT_SECRET,
  KEY,
  listen,
  log,
  MONTH,
  OPUS,
  prepare,
  PUB,
  REAL,
  req,
  rows,
  rpc,
  run,
  RUNTIME,
  SECRET,
  secrets,
  sends,
  serve,
  signIn,
  sql,
  standsIn,
  state,
  unserve,
  wait,
} from "./claude-stack.mjs";

// --- asking ---------------------------------------------------------------------------
const JPEG =
  "/9j/4AAQSkZJRgABAQAASABIAAD/wAARCAAsACADASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQF" +
  "BgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkK" +
  "FhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZ" +
  "mqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEB" +
  "AQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEI" +
  "FEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3" +
  "eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq" +
  "8vP09fb3+Pn6/9sAQwAPDw8PDw8aDw8aJBoaGiQxJCQkJDE+MTExMTE+Sz4+Pj4+PktLS0tLS0tLWlpaWlpaaWlp" +
  "aWl2dnZ2dnZ2dnZ2/9sAQwESExMeHB40HBw0e1RFVHt7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7e3t7" +
  "e3t7e3t7e3t7e3t7e3t7/90ABAAC/9oADAMBAAIRAxEAPwDrrD/Un/e/oKvVRsP9Sf8Ae/oKvVlR+BGlX42FUb//" +
  "AFI/3v6Gr1Ub/wD1I/3v6Git8DCl8aP/0OusP9Sf97+gq9VGw/1J/wB7+gq9WVH4EaVfjYVRv/8AUj/e/oavVRv/" +
  "APUj/e/oaK3wMKXxo//R66w/1J/3v6Cr1UbD/Un/AHv6Cr1ZUfgRpV+NhVG//wBSP97+hq9VG/8A9SP97+horfAw" +
  "pfGj/9k=";
// The runtime retires a worker once it has used its share of CPU time, which these many requests
// do in seconds, and now and then answers 500 itself to one that arrives just then. One that
// plainly never got as far as the function's own work is asked again.
const ask = async (...args) => {
  const r = await askOnce(...args);
  const runtimes = r.status === 500 && r.json?.code === "Internal Server Error";
  return runtimes && !REAL && !arrived.length && !rows().length ? askOnce(...args) : r;
};
const askOnce = (who, over = {}, more = {}) =>
  req("/functions/v1/ask-claude", {
    method: "POST",
    headers: { origin: ORIGIN },
    ...(more.raw === undefined && { body: { model: OPUS, image: JPEG, asked: ASKED, ...over } }),
    ...who,
    ...more,
  });

// ============================================================================
// The one real request
// ============================================================================
async function real() {
  const { asA } = await prepare();
  const model = process.env.CLAUDE_TEST_MODEL || HAIKU;
  const image = process.env.CLAUDE_TEST_PHOTO
    ? readFileSync(process.env.CLAUDE_TEST_PHOTO).toString("base64")
    : JPEG;
  await check("a real request through the real function, and its real cost", async () => {
    const asked = params(model, image, jsonSchemaOutputFormat(SCHEMA));
    const aside = most(asked, JSON.stringify(asked));
    console.log(`       ${model}: at most ${aside / 1e9} US dollars`);
    const r = await ask(asA, { model, image });
    console.log("       " + brief(r));
    assert.equal(r.status, 200);
    assert.equal(r.json.status, "ok");
    assert.equal(r.json.model, model);
    assert.deepEqual(Object.keys(r.json.output).sort(), [...SCHEMA.required].sort());
    assert.equal(r.json.state.requests, 1);
    assert.ok(
      r.json.state.spent > 0 && r.json.state.spent < aside,
      "the cost took the place of what was set aside",
    );
    console.log(`       it cost ${r.json.state.spent / 1e9} US dollars`);
  });
}

// ============================================================================
// Everything else, on the local stack
// ============================================================================
// Each case says how the next requests are answered.
let answerWith = null;
const standIn = standsIn((r, q) => answerWith(r, q));
// One that nothing should ever reach.
let strays = 0;
const elsewhere = createServer((q, r) => {
  strays++;
  r.end("{}");
});
const asideFor = (model, image = JPEG) => asideOf(model, image);

async function main() {
  const { A, B, asA, asB } = await prepare();
  const port = await listen(standIn),
    other = await listen(elsewhere);
  const settings = {
    ANTHROPIC_API_KEY: KEY,
    CLAUDE_STAND_IN_PORT: port,
    // Names the SDK reads by itself. None of them may have a say.
    ANTHROPIC_BASE_URL: "http://host.docker.internal:" + other,
    ANTHROPIC_AUTH_TOKEN: "made-up-token",
    ANTHROPIC_LOG: "debug",
  };
  await serve(settings);

  // One request: what the phone is told, and what is counted for it.
  const exchange = async (
    name,
    reply,
    want,
    counted,
    { model = OPUS, aside = asideFor(model) } = {},
  ) => {
    clear();
    answerWith = reply;
    const r = await ask(asA, { model });
    assert.equal(r.status, 200, name + ": " + brief(r));
    assert.equal(r.headers.get("cache-control"), "no-store", name);
    const spent = counted ?? aside;
    assert.deepEqual(r.json, { ...want, state: state(spent) }, name);
    assert.equal(arrived.length, 1, name + ": sent once");
    assert.deepEqual(
      rows(),
      [{ aside, cost: counted ?? null, open: false, model, month: MONTH() }],
      name,
    );
    return r;
  };
  // Nothing reserved, nothing sent.
  const untouched = (why) => {
    assert.deepEqual(rows(), [], why + ": something was reserved");
    assert.equal(arrived.length, 0, why + ": something was sent");
  };
  answerWith = sends(200, fixture(OPUS));

  // --- who may ask -------------------------------------------------------------------------
  await check("no token, a malformed one, a key instead of one, or a forged one: 401", async () => {
    clear();
    const part = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      sub: A.id,
      role: "authenticated",
      aud: "authenticated",
      iss: BASE + "/auth/v1",
    };
    const mint = (c, secret, alg = "HS256") => {
      const head = part({ alg, typ: "JWT" }) + "." + part({ ...claims, ...c });
      return (
        head +
        "." +
        (alg === "none" ? "" : createHmac("sha256", secret).update(head).digest("base64url"))
      );
    };
    const late = { iat: now - 7200, exp: now - 3600 };
    for (const [why, headers] of Object.entries({
      "no token": {},
      "an empty one": { authorization: "Bearer " },
      "not a token": { authorization: "Bearer x" },
      "three parts of nothing": { authorization: "Bearer a.b.c" },
      "another scheme": { authorization: "Basic " + Buffer.from("a:b").toString("base64") },
      "the publishable key": { authorization: "Bearer " + PUB },
      "the secret key": { authorization: "Bearer " + SECRET },
      "a token cut short": { authorization: "Bearer " + asA.bearer.slice(0, -6) },
      "another secret": {
        authorization: "Bearer " + mint({ iat: now, exp: now + 300 }, "x".repeat(40)),
      },
      "no signature": { authorization: "Bearer " + mint({ iat: now, exp: now + 300 }, "", "none") },
      "an expired token": { authorization: "Bearer " + mint(late, JWT_SECRET) },
      "a token without a user": {
        authorization:
          "Bearer " + mint({ sub: undefined, role: "anon", iat: now, exp: now + 300 }, JWT_SECRET),
      },
    })) {
      const r = await ask({}, {}, { headers });
      assert.equal(r.status, 401, why + ": " + brief(r));
      untouched(why);
    }
    // The expired one fails for its age: the same one in date is good.
    const session = JSON.parse(Buffer.from(asA.bearer.split(".")[1], "base64url")).session_id;
    const fresh = await ask({
      bearer: mint({ iat: now, exp: now + 300, session_id: session }, JWT_SECRET),
    });
    assert.equal(fresh.json?.status, "ok", "a minted token in date: " + brief(fresh));
  });
  await check(
    "a signed-in account that is not the owner: 403, and nothing is reserved",
    async () => {
      clear();
      const r = await ask(asB);
      assert.deepEqual([r.status, r.json], [403, { error: "not_owner" }], brief(r));
      untouched("a stranger");
      assert.equal(
        sql(`select count(*) from private.claude_requests where owner = '${B.id}'`),
        "0",
      );
    },
  );
  await check(
    "no session, the owner's included, can reserve, settle, or touch the tables",
    async () => {
      clear();
      for (const [who, as] of [
        ["the owner", asA],
        ["a stranger", asB],
        ["nobody", {}],
      ]) {
        for (const [fn, args] of [
          ["claude_reserve", { p_uid: A.id, p_model: OPUS, p_most: 5 }],
          ["claude_settle", { p_uid: A.id, p_id: 1, p_cost: 0 }],
        ]) {
          const r = await rpc(fn, args, as);
          assert.ok(
            [401, 403].includes(r.status) && r.json.code === "42501",
            who + ", " + fn + ": " + brief(r),
          );
        }
        for (const table of ["claude_requests", "claude_settings"])
          for (const headers of [{}, { "accept-profile": "private", "content-profile": "private" }])
            for (const [method, body] of [["GET"], ["POST", { owner: A.id }], ["DELETE"]]) {
              const r = await req(`/rest/v1/${table}?owner=eq.${A.id}`, {
                method,
                body,
                headers,
                ...as,
              });
              assert.ok(!r.ok, `${who} reached ${table} with ${method}: ${brief(r)}`);
            }
      }
      for (const as of [asB, {}])
        for (const [fn, args] of [
          ["claude_state", {}],
          ["claude_set_budget", { p_budget: 5 }],
        ])
          assert.ok([401, 403].includes((await rpc(fn, args, as)).status), fn);
      untouched("the tables");
    },
  );

  await check(
    "a token kept after signing out moves no money; a refreshed session does",
    async () => {
      clear();
      const calls = [
        ["claude_state", {}],
        ["claude_set_budget", { p_budget: 50000000000 }],
      ];
      const first = await signIn(A);
      for (const [fn] of calls)
        assert.deepEqual(
          (await rpc(fn, { ...(fn !== "claude_state" && { p_budget: DEFAULT }) }, first)).json,
          state(0, 0),
        );
      const r = await req("/auth/v1/token?grant_type=refresh_token", {
        method: "POST",
        body: { refresh_token: first.refresh },
      });
      assert.ok(r.ok, "refresh: HTTP " + r.status);
      const next = { bearer: r.json.access_token };
      secrets.add(next.bearer);
      secrets.add(r.json.refresh_token);
      assert.deepEqual((await rpc("claude_state", {}, next)).json, state(0, 0), "refreshed");
      assert.equal((await ask(next)).json?.status, "ok", "refreshed");
      clear();
      // As the app signs out.
      const out = await req("/auth/v1/logout?scope=local", { method: "POST", ...next });
      assert.ok(out.ok, "sign-out: " + brief(out));
      for (const kept of [first, next]) {
        // The token itself is still good: it gets as far as being refused a table, where one that
        // is not gets 401.
        const table = await req("/rest/v1/vault_items?select=id", kept);
        assert.deepEqual([table.status, table.json.code], [403, "42501"], brief(table));
        for (const [fn, args] of calls) {
          const no = await rpc(fn, args, kept);
          assert.deepEqual([no.status, no.json.code], [401, "PT401"], fn + ": " + brief(no));
        }
        assert.equal((await ask(kept)).status, 401);
      }
      untouched("a signed-out session");
      assert.deepEqual(
        (await rpc("claude_state", {}, asA)).json,
        state(0, 0),
        "another session goes on, and the budget is as it was",
      );
    },
  );

  // --- what may be asked ----------------------------------------------------------------------
  await check("the request is exactly the three names, one JPEG and this version", async () => {
    clear();
    const good = { model: OPUS, image: JPEG, asked: ASKED };
    const full = "/9j/" + "A".repeat(MAX_IMAGE - 8) + "/9k=";
    for (const [why, raw, status, body] of [
      ["nothing", "", 400, "bad_request"],
      ["not JSON", "{", 400, "bad_request"],
      ["a list", "[]", 400, "bad_request"],
      ["another name", JSON.stringify({ ...good, max_tokens: 1 }), 400, "bad_request"],
      ["no version", JSON.stringify({ model: OPUS, image: JPEG }), 400, "bad_request"],
      ["another model", JSON.stringify({ ...good, model: "claude-fable-5-2" }), 400, "bad_request"],
      ["not base64", JSON.stringify({ ...good, image: "/9j/ is not base64" }), 400, "bad_request"],
      ["a PNG", JSON.stringify({ ...good, image: "iVBORw0KGgoAAAANSUhEUgAA" }), 400, "bad_request"],
      ["a JPEG's start alone", JSON.stringify({ ...good, image: "/9j/" }), 400, "bad_request"],
      ["one cut short", JSON.stringify({ ...good, image: JPEG.slice(0, -8) }), 400, "bad_request"],
      ["another version", JSON.stringify({ ...good, asked: ASKED + 1 }), 409, "version"],
      ["four characters over", JSON.stringify({ ...good, image: full + "AAAA" }), 413, "too_large"],
      [
        "far over",
        JSON.stringify({ ...good, image: full + "A".repeat(3000000) }),
        413,
        "too_large",
      ],
    ]) {
      const r = await ask(asA, {}, { raw });
      const want = { error: body, ...(body === "version" && { asked: ASKED }) };
      assert.deepEqual([r.status, r.json], [status, want], why + ": " + brief(r));
      assert.equal(r.headers.get("cache-control"), "no-store");
      untouched(why);
    }
    for (const method of ["GET", "PUT", "DELETE"])
      assert.equal((await req("/functions/v1/ask-claude", { method, ...asA })).status, 405, method);
    untouched("another method");
    const r = await ask(asA, { image: full });
    assert.equal(r.json?.status, "ok", "the largest image: " + brief(r));
    assert.equal(JSON.parse(arrived[0].body).messages[0].content[0].source.data, full);
    assert.equal(
      rows()[0].aside,
      asideFor(OPUS),
      "an image is set aside for the same whatever its size",
    );
  });

  // --- what is sent --------------------------------------------------------------------------------
  await check(
    "the request to Anthropic is the phone's, and the money is set aside before it",
    async () => {
      for (const model of MODEL_IDS) {
        await exchange(
          model,
          sends(200, fixture(model)),
          {
            status: "ok",
            model,
            output: JSON.parse(JSON.parse(fixture(model)).content[0].text),
          },
          COST[model],
          { model },
        );
        const [q] = arrived;
        assert.equal(q.method + " " + q.url, "POST /v1/messages");
        // This version of the SDK sends a key as a bearer token.
        assert.equal(q.headers.authorization, "Bearer " + KEY);
        assert.equal(q.headers["anthropic-version"], "2026-10-21");
        for (const name of ["x-api-key", "anthropic-beta", "origin"])
          assert.equal(q.headers[name], undefined, name);
        assert.deepEqual(
          JSON.parse(q.body),
          JSON.parse(JSON.stringify(params(model, JPEG, jsonSchemaOutputFormat(SCHEMA)))),
        );
        assert.deepEqual(q.held, [
          { aside: asideFor(model), cost: null, open: true, model, month: MONTH() },
        ]);
      }
      assert.equal(strays, 0, "ANTHROPIC_BASE_URL was followed");
    },
  );

  // --- money -------------------------------------------------------------------------------------------
  const output = { name: "Mew" };
  const block = (o) => [{ type: "text", text: JSON.stringify(o) }];
  await check("answers that cannot be used are counted at their real cost", async () => {
    for (const [name, over, status] of [
      ["a refusal", { stop_reason: "refusal", content: [] }, "refusal"],
      ["cut off at the limit", { stop_reason: "max_tokens" }, "cut"],
      ["not the schema", { stop_reason: "schema_enforcement_failed" }, "schema"],
      ["not JSON", { content: [{ type: "text", text: '{"name":"M' }] }, "schema"],
      ["another stop", { stop_reason: "pause_turn" }, "stopped"],
    ])
      await exchange(name, sends(200, changed(over)), { status }, COST[OPUS]);
  });
  await check(
    "unreadable usage keeps what was set aside; another model is never under it",
    async () => {
      const usage = JSON.parse(fixture(OPUS)).usage;
      for (const [name, over] of [
        ["no usage", { usage: null }],
        ["a count as text", { usage: { ...usage, input_tokens: "5" } }],
        ["nothing used", { usage: { ...usage, input_tokens: 0, output_tokens: 0 } }],
      ])
        await exchange(
          name,
          sends(200, changed({ ...over, content: block(output) })),
          { status: "ok", model: OPUS, output },
          null,
        );
      // Written as 1464.0: no different from 1464 once it has been parsed.
      await exchange(
        "a count with a point",
        sends(200, fixture(OPUS).replace("1464", "1464.0")),
        {
          status: "ok",
          model: OPUS,
          output: JSON.parse(JSON.parse(fixture(OPUS)).content[0].text),
        },
        null,
      );
      await exchange(
        "another model, small",
        sends(200, changed({ model: "claude-new", content: block(output) })),
        { status: "ok", model: "claude-new", output },
        asideFor(OPUS),
      );
      await exchange(
        "another model, large",
        sends(
          200,
          changed({
            model: "claude-new",
            content: block(output),
            usage: { ...usage, input_tokens: 10000 },
          }),
        ),
        { status: "ok", model: "claude-new", output },
        10000 * 16000 + 48 * 80000,
      );
    },
  );
  await check(
    "an error is released only when its status and its type both say rejected",
    async () => {
      const pairs = [];
      for (const status of [400, 401, 402, 403, 404, 413, 429, 302, 408, 409, 422, 500, 503, 529])
        for (const type of ["rate_limit_error", "overloaded_error"]) pairs.push([status, type]);
      for (const type of [...REJECTIONS, "timeout_error", "api_error", "new_error"])
        for (const status of [400, 500]) pairs.push([status, type]);
      for (const [status, type] of pairs)
        await exchange(
          status + " " + type,
          sends(status, error(type), { location: "http://host.docker.internal:" + other }),
          { status: "anthropic", code: status, type, message: "" },
          REJECTED.includes(status) && REJECTIONS.includes(type) ? 0 : null,
        );
      await exchange(
        "a web page",
        sends(413, "<html>"),
        { status: "anthropic", code: 413, type: "api_error", message: "" },
        null,
      );
      await exchange(
        "Anthropic's words",
        sends(400, error("invalid_request_error", "Your credit balance is too low.")),
        {
          status: "anthropic",
          code: 400,
          type: "invalid_request_error",
          message: "Your credit balance is too low.",
        },
        0,
      );
      assert.equal(strays, 0, "a redirect was followed");
    },
  );
  await check("no complete answer: what was set aside stays", async () => {
    const failed = { status: "failed" };
    const text = fixture(OPUS);
    await exchange("dropped before an answer", (r) => r.destroy(), failed, null);
    await exchange(
      "dropped in the middle, with a length",
      (r) => {
        r.writeHead(200, { "content-length": text.length });
        r.write(text.slice(0, 300), () => setTimeout(() => r.destroy(), 100));
      },
      failed,
      null,
    );
    await exchange(
      "dropped in the middle, without one",
      (r) => {
        r.writeHead(200);
        r.write(text.slice(0, 300), () => setTimeout(() => r.destroy(), 100));
      },
      failed,
      null,
    );
    await exchange(
      "a rejection dropped in the middle",
      (r) => {
        r.writeHead(429, { "content-length": 500 });
        r.write(error("rate_limit_error"), () => setTimeout(() => r.destroy(), 100));
      },
      failed,
      null,
    );
    await exchange("too long", sends(200, text + " ".repeat(1 << 20)), failed, null);
    await exchange(
      "usage of nothing, on something that is not a message",
      sends(200, `{"model":"${OPUS}","usage":{"input_tokens":0,"output_tokens":0}}`),
      failed,
      null,
    );
    await exchange(
      "no reason for stopping",
      sends(200, changed({ stop_reason: null })),
      failed,
      null,
    );
    await exchange("a page marked as a success", sends(200, "<html>"), failed, null);
  });
  await check("the phone goes away: the answer is still counted at its cost", async () => {
    clear();
    answerWith = (r) => setTimeout(() => sends(200, fixture(OPUS))(r), 2000);
    const gone = new AbortController();
    const asking = ask(asA, {}, { signal: gone.signal }).catch((e) => e.name);
    while (!arrived.length) await wait(50);
    gone.abort();
    assert.equal(await asking, "AbortError");
    assert.equal(rows()[0].open, true);
    for (let n = 0; n < 60 && rows()[0].open; n++) await wait(100);
    assert.equal(rows()[0].cost, COST[OPUS]);
  });

  // --- the budget -----------------------------------------------------------------------------------------
  const budget = async (n) => (await rpc("claude_set_budget", { p_budget: n }, asA)).json;
  await check(
    "the budget: nothing at 0, Haiku but not Opus when there is little, and the owner's to change",
    async () => {
      clear();
      answerWith = sends(200, fixture(HAIKU));
      assert.deepEqual((await rpc("claude_state", {}, asA)).json, state(0, 0));
      assert.deepEqual(await budget(50000000001), state(0, 0), "out of range changes nothing");
      assert.deepEqual(await budget(0), state(0, 0, 0));
      for (const model of MODEL_IDS)
        assert.deepEqual(
          (await ask(asA, { model })).json,
          { status: "budget", state: state(0, 0, 0) },
          model,
        );
      untouched("a budget of 0");
      const little = asideFor(OPUS) - 1;
      await budget(little);
      assert.deepEqual((await ask(asA)).json, { status: "budget", state: state(0, 0, little) });
      untouched("one short");
      const r = await ask(asA, { model: HAIKU });
      assert.equal(r.json.status, "ok", brief(r));
      assert.deepEqual(r.json.state, state(COST[HAIKU], 1, little));
      assert.deepEqual(await budget(DEFAULT), state(COST[HAIKU]));
    },
  );

  // --- one at a time, and not too many ------------------------------------------------------------------------
  await check("asked at once, one goes out and the others are told to wait", async () => {
    // With new workers: see `ask`.
    await unserve();
    await serve(settings);
    clear();
    answerWith = (r) => setTimeout(() => sends(200, fixture(OPUS))(r), 1500);
    const all = (await Promise.all(Array.from({ length: 6 }, () => ask(asA))))
      .map((r) => r.json?.status ?? brief(r))
      .sort();
    assert.deepEqual(all, [...Array(5).fill("busy"), "ok"]);
    assert.equal(arrived.length, 1);
    assert.equal(rows().length, 1);
  });
  await check("the database itself lets in one of many, whoever asks it", async () => {
    clear();
    const all = await Promise.all(
      Array.from({ length: 12 }, () =>
        rpc("claude_reserve", { p_uid: A.id, p_model: OPUS, p_most: 5 }, admin),
      ),
    );
    assert.deepEqual(all.map((r) => r.json.status).sort(), [...Array(11).fill("busy"), "ok"]);
    assert.equal(rows().length, 1);
  });
  await check("the sixty-first request in five minutes is refused", async () => {
    clear();
    sql(`insert into private.claude_requests (owner, month, model, set_aside, cost, started_at, finished_at)
      select '${A.id}', '${MONTH()}', '${OPUS}', 1, 0, clock_timestamp(), clock_timestamp() from generate_series(1, 59)`);
    answerWith = sends(200, fixture(OPUS));
    const both = (await Promise.all([ask(asA), ask(asA)])).map((r) => r.json.status).sort();
    assert.ok(both.includes("ok") && !both.every((s) => s === "ok"), both.join());
    assert.deepEqual((await ask(asA)).json, { status: "slow_down", state: state(COST[OPUS], 60) });
    assert.equal(arrived.length, 1);
  });

  // --- what the browser is allowed ------------------------------------------------------------------------------
  // The local gateway answers preflights itself and allows everyone, which a hosted project's
  // does not. So these go to the function past the gateway, from inside Docker's network.
  const direct = (method, headers) => {
    const text = [
      `${method} /ask-claude HTTP/1.1`,
      "Host: x",
      "Connection: close",
      ...Object.entries(headers).map(([k, v]) => k + ": " + v),
      "",
      "",
    ].join("\\r\\n");
    const out = docker(
      "exec",
      DB,
      "bash",
      "-c",
      `exec 3<>/dev/tcp/${RUNTIME}/8081; printf '${text}' >&3; cat <&3`,
    );
    const [status, ...lines] = out.split("\r\n\r\n")[0].split("\r\n");
    return {
      status: Number(status.split(" ")[1]),
      headers: Object.fromEntries(
        lines.map((l) => [l.split(":")[0].toLowerCase(), l.slice(l.indexOf(":") + 1).trim()]),
      ),
    };
  };
  await check("the app's page may ask, and no other page", async () => {
    const wants = {
      "Access-Control-Request-Method": "POST",
      "Access-Control-Request-Headers": "apikey,authorization,content-type",
    };
    const yes = direct("OPTIONS", { Origin: ORIGIN, ...wants });
    assert.equal(yes.status, 204);
    assert.equal(yes.headers["access-control-allow-origin"], ORIGIN);
    assert.equal(yes.headers["access-control-allow-methods"], "POST");
    for (const name of ["apikey", "authorization", "content-type"])
      assert.ok(yes.headers["access-control-allow-headers"].split(", ").includes(name), name);
    // An answer needs the permission too, a refusal included.
    const post = direct("POST", { Origin: ORIGIN, "Content-Length": 0 });
    assert.equal(post.status, 401);
    assert.equal(post.headers["access-control-allow-origin"], ORIGIN);
    for (const origin of [
      "https://evil.example",
      "null",
      ORIGIN + ".evil.example",
      "http://appassets.androidplatform.net",
    ])
      for (const r of [
        direct("OPTIONS", { Origin: origin, ...wants }),
        direct("POST", { Origin: origin, "Content-Length": 0 }),
      ])
        assert.deepEqual(
          Object.keys(r.headers).filter((h) => h.startsWith("access-control")),
          [],
          origin,
        );
    const through = await req("/functions/v1/ask-claude", {
      method: "OPTIONS",
      headers: { origin: ORIGIN, ...wants },
    });
    assert.ok(through.ok, "through the gateway");
  });

  // --- a slow answer, and the function killed ----------------------------------------------------------------------
  await check("no answer in a minute: given up, and what was set aside stays", async () => {
    clear();
    answerWith = () => {};
    const began = Date.now();
    const asking = ask(asA);
    while (!arrived.length) await wait(50);
    assert.deepEqual((await ask(asA)).json, { status: "busy", state: state(asideFor(OPUS)) });
    const r = await asking;
    const took = Date.now() - began;
    assert.deepEqual(r.json, { status: "failed", state: state(asideFor(OPUS)) }, brief(r));
    assert.ok(took > 55000 && took < 70000, took + " ms");
    assert.deepEqual(
      rows().map((x) => [x.cost, x.open]),
      [[null, false]],
    );
  });
  await check(
    "the function killed while it waits: what was set aside stays, and blocks for three minutes",
    async () => {
      clear();
      answerWith = () => {};
      const asking = ask(asA).catch(() => null);
      while (!arrived.length) await wait(50);
      docker("kill", "--signal", "KILL", RUNTIME);
      const r = await asking;
      assert.ok(!r?.ok, "an answer came from nowhere");
      assert.deepEqual(
        rows().map((x) => [x.aside, x.cost, x.open]),
        [[asideFor(OPUS), null, true]],
      );
      await unserve();
      await serve(settings);
      answerWith = sends(200, fixture(OPUS));
      assert.deepEqual((await ask(asA)).json, { status: "busy", state: state(asideFor(OPUS)) });
      sql(
        `update private.claude_requests set started_at = started_at - interval '3 minutes' where owner = '${A.id}'`,
      );
      const next = await ask(asA);
      assert.equal(next.json.status, "ok", brief(next));
      assert.deepEqual(next.json.state, state(asideFor(OPUS) + COST[OPUS], 2));
    },
  );

  // --- the project's own services out of reach ------------------------------------------------------------------------
  const paused = async (name, fn) => {
    docker("pause", name);
    try {
      await fn();
    } finally {
      docker("unpause", name);
    }
  };
  await check(
    "the project's own Auth or database out of reach: 503 and nothing sent, or what was set aside stays",
    async () => {
      clear();
      answerWith = sends(200, fixture(OPUS));
      for (const name of ["supabase_auth_holovault", "supabase_rest_holovault"]) {
        await paused(name, async () => {
          const r = await ask(asA);
          assert.deepEqual([r.status, r.json], [503, { error: "server" }], name + ": " + brief(r));
          assert.equal(arrived.length, 0, name);
        });
      }
      // The database may have been given the last one's message, and take it up now.
      await wait(1000);
      clear();
      let r;
      try {
        answerWith = (out) => {
          docker("pause", "supabase_rest_holovault");
          sends(200, fixture(OPUS))(out);
        };
        r = await ask(asA);
      } finally {
        docker("unpause", "supabase_rest_holovault");
      }
      assert.equal(r.json?.status, "ok", brief(r));
      assert.deepEqual(
        r.json.state,
        state(asideFor(OPUS)),
        "the answer comes with the amount set aside",
      );
    },
  );

  // --- nothing kept, nothing told -------------------------------------------------------------------------------------
  await check(
    "the photo, the answer and the key are nowhere in the database or in any log",
    async () => {
      clear();
      const marker = "Marker" + randomBytes(8).toString("hex");
      // In the image as text, and so that its own base64 letters can be looked for too.
      const image = Buffer.concat([
        Buffer.from([0xff, 0xd8, 0xff]),
        Buffer.from(marker.repeat(12)),
        Buffer.from([0xff, 0xd9]),
      ]).toString("base64");
      const traces = [marker, image.slice(4, 40), KEY, KEY.slice(7, 40), asA.bearer.slice(-40)];
      const echo = JSON.stringify({
        type: "error",
        error: { type: "authentication_error", message: `bad key ${KEY} for ${marker}` },
        request_id: KEY,
      });
      for (const reply of [
        sends(200, changed({ content: block({ name: marker }) })),
        sends(200, changed({ stop_reason: "refusal", content: block({ name: marker }) })),
        sends(200, marker),
        sends(401, echo, { "x-echo": KEY }),
        sends(500, echo),
        sends(400, marker + KEY),
        (r) => r.destroy(),
      ]) {
        answerWith = reply;
        const r = await ask(asA, { image });
        assert.equal(r.status, 200, brief(r));
        assert.ok(!r.text.includes("sk-ant") && !r.text.includes("MadeUp"), "the key came back");
        assert.ok(![...r.headers].flat().join().includes("MadeUp"));
        if (r.json.status !== "ok") assert.ok(!r.text.includes(marker), brief(r));
      }
      assert.ok(
        arrived.every((q) => q.body.includes(image)),
        "the marker was sent",
      );
      await ask(asA, { image: image + "!" });
      await ask(asA, {}, { raw: '{"model":"' + marker });
      await wait(1000);
      assert.equal(rows().length, 7);
      const dump = docker(
        "exec",
        DB,
        "pg_dump",
        "-U",
        "postgres",
        "--data-only",
        "--schema=private",
        "--schema=public",
        "postgres",
      );
      assert.ok(
        dump.includes("claude_requests") && dump.includes(OPUS),
        "the dump has the new tables",
      );
      for (const t of traces) assert.ok(!dump.includes(t), "in the database");
      const names = docker("ps", "--format", "{{.Names}}")
        .split("\n")
        .filter((n) => /^supabase_.*_holovault$/.test(n));
      assert.ok(names.includes(RUNTIME));
      for (const name of names) {
        const r = spawnSync("docker", ["logs", name], { encoding: "utf8", maxBuffer: 1 << 28 });
        assert.equal(r.status, 0);
        for (const t of traces)
          assert.ok(!(r.stdout + r.stderr).includes(t), "in the log of " + name);
      }
      assert.match(log, /Serving functions/);
      for (const t of traces) assert.ok(!log.includes(t), "in the log of the function");
    },
  );

  // --- without a key ----------------------------------------------------------------------------------------------------
  await unserve();
  for (const [why, key] of [
    ["no key", null],
    ["an admin key", "sk-ant-admin01-" + "MadeUp_".repeat(10)],
  ]) {
    const { ANTHROPIC_API_KEY: _, ...rest } = settings;
    await serve(key ? { ...rest, ANTHROPIC_API_KEY: key } : rest);
    await check(why + " on the server: unavailable, and nothing is reserved", async () => {
      clear();
      const r = await ask(asA);
      assert.deepEqual([r.status, r.json], [200, { status: "unavailable" }], brief(r));
      assert.equal((await ask({})).status, 401);
      untouched(why);
    });
    await unserve();
  }
  assert.equal(strays, 0);
}

await run(REAL ? real : main, () => closeAll(standIn, elsewhere));
