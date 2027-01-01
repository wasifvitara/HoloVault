// What the two suites for the owner's server have in common: the local stack, its throwaway
// users, the real Edge Function served with a made-up key, a stand-in for Anthropic on this
// computer, and putting everything back. Used by claude.mjs (scripts ask) and claude-app.mjs
// (the app asks). The rules about a registered owner are at the top of claude.mjs.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { MODEL_IDS, SCHEMA } from "../../supabase/functions/_shared/card.js";
import { most, params } from "../../supabase/functions/ask-claude/rules.js";

export const REAL = process.env.CLAUDE_REAL === "1";
const ROOT = fileURLToPath(new URL("../..", import.meta.url));
export const [OPUS, SONNET, HAIKU] = MODEL_IDS;
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// --- target -----------------------------------------------------------------
export let BASE = process.env.SUPABASE_URL,
  PUB = process.env.SUPABASE_PUBLISHABLE_KEY,
  SECRET = process.env.SUPABASE_SECRET_KEY,
  JWT_SECRET;
if (!REAL || !BASE || !PUB || !SECRET) {
  let st;
  try {
    const out = execFileSync("npx", ["--no-install", "supabase", "status", "-o", "json"], {
      cwd: ROOT,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    });
    st = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
  } catch {
    console.error("No local stack. Run: npx supabase start");
    process.exit(2);
  }
  BASE = st.API_URL;
  PUB = st.PUBLISHABLE_KEY;
  SECRET = st.SECRET_KEY;
  JWT_SECRET = st.JWT_SECRET;
}
BASE = BASE.replace(/\/+$/, "");
const DOMAIN = process.env.SECURITY_TEST_EMAIL_DOMAIN || "example.com";
const TEST_EMAIL = /^hv-claude-[0-9a-f]{8}-[ab]@/;

// --- output that cannot leak -------------------------------------------------
// As long as a real key and of the same characters, and plainly not one.
export const KEY = "sk-ant-" + "MadeUp_".repeat(14);
export const secrets = new Set([PUB, SECRET, JWT_SECRET].filter(Boolean));
export const scrub = (s) => {
  let t = String(s);
  for (const x of secrets) t = t.split(x).join("<redacted>");
  return t
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, "<jwt>")
    .replace(/sb_(secret|publishable)_[\w-]+/g, "<key>")
    .replace(/sk-ant-[\w-]+/g, "<key>");
};
const tally = { pass: 0, fail: 0 };
export async function check(name, fn) {
  try {
    await fn();
    tally.pass++;
    console.log("ok   - " + name);
  } catch (e) {
    tally.fail++;
    console.log(
      "FAIL - " +
        name +
        "\n       " +
        scrub(e?.message || e)
          .slice(0, 2000)
          .split("\n")
          .join("\n       "),
    );
  }
}

// --- http ---------------------------------------------------------------------
export async function req(
  path,
  { method = "GET", key = PUB, bearer, body, raw, headers = {}, signal } = {},
) {
  const h = { ...headers };
  if (key) h.apikey = key;
  if (bearer) h.authorization = "Bearer " + bearer;
  if (body !== undefined || raw !== undefined) h["content-type"] = "application/json";
  const res = await fetch(BASE + path, {
    method,
    headers: h,
    body: raw ?? (body && JSON.stringify(body)),
    signal,
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: res.status, ok: res.ok, json, text, headers: res.headers };
}
export const brief = (r) => "HTTP " + r.status + " " + scrub(r.text.slice(0, 200));
export const admin = { key: SECRET, bearer: SECRET };
export const rpc = (fn, args, who) =>
  req("/rest/v1/rpc/" + fn, { method: "POST", body: args, ...who });

// --- users --------------------------------------------------------------------------
const tag = randomBytes(4).toString("hex");
const users = [];
let previousOwner = null,
  ownerTouched = false;
async function createUser(letter) {
  const email = `hv-claude-${tag}-${letter}@${DOMAIN}`,
    password = randomBytes(24).toString("base64url");
  secrets.add(password);
  const r = await req("/auth/v1/admin/users", {
    method: "POST",
    ...admin,
    body: { email, password, email_confirm: true },
  });
  assert.ok(r.ok && r.json?.id, "admin could not create a test user: " + brief(r));
  users.push(r.json.id);
  return { id: r.json.id, email, password };
}
export async function signIn({ email, password }) {
  const r = await req("/auth/v1/token?grant_type=password", {
    method: "POST",
    body: { email, password },
  });
  assert.ok(r.ok && r.json?.access_token, "sign-in failed: HTTP " + r.status);
  secrets.add(r.json.access_token);
  secrets.add(r.json.refresh_token);
  return { bearer: r.json.access_token, refresh: r.json.refresh_token };
}
async function setOwner(uid) {
  const r = await rpc("admin_set_owner", { p_uid: uid }, admin);
  assert.ok(r.ok, "could not register the owner: " + brief(r));
}
export async function prepare() {
  console.log("target: " + new URL(BASE).host);
  const cur = await rpc("admin_get_owner", {}, admin);
  assert.ok(cur.ok, "secret key cannot reach admin_get_owner: " + brief(cur));
  if (cur.json) {
    const who = await req("/auth/v1/admin/users/" + cur.json, admin);
    if (!(who.ok && TEST_EMAIL.test(who.json?.email || ""))) {
      if (process.env.ALLOW_OWNER_RESET !== "1") {
        console.error("An owner is already registered on this project. Refusing to run.");
        console.error("Set ALLOW_OWNER_RESET=1 to run anyway; the owner is restored afterwards.");
        process.exit(2);
      }
      previousOwner = cur.json;
    }
  }
  // Left over from an interrupted run.
  const listed = await req("/auth/v1/admin/users?page=1&per_page=200", admin);
  for (const u of listed.json?.users || [])
    if (TEST_EMAIL.test(u.email || ""))
      await req("/auth/v1/admin/users/" + u.id, { method: "DELETE", ...admin });
  const A = await createUser("a"),
    B = await createUser("b");
  ownerTouched = true;
  owner = A.id;
  await setOwner(A.id);
  return { A, B, asA: await signIn(A), asB: await signIn(B) };
}

export const DB = "supabase_db_holovault",
  RUNTIME = "supabase_edge_runtime_holovault";
export const docker = (...args) =>
  execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 1 << 28,
  });
export const sql = (statement) =>
  docker(
    "exec",
    DB,
    "psql",
    "-U",
    "postgres",
    "-X",
    "-q",
    "-At",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    statement,
  ).trim();

// --- the stand-in for Anthropic ---------------------------------------------------------
// What arrives is kept in `arrived`, and reply(response, request) answers it.
export const arrived = [];
export const standsIn = (reply) =>
  createServer((q, r) => {
    // Before a byte of the body has been read: what does the database say?
    const held = rows();
    const chunks = [];
    q.on("data", (c) => chunks.push(c));
    q.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      arrived.push({ method: q.method, url: q.url, headers: q.headers, body, held });
      reply(r, arrived.at(-1));
    });
    q.on("error", () => {});
    r.on("error", () => {});
  });
export const sends =
  (status, text, headers = {}) =>
  (r) => {
    r.writeHead(status, { "content-type": "application/json", ...headers });
    r.end(text);
  };
export const listen = (server) =>
  new Promise((ok) => server.listen(0, () => ok(server.address().port)));

// --- the function ------------------------------------------------------------------------
export const dir = mkdtempSync(join(tmpdir(), "hv-claude-"));
let serving = null;
export let log = "";
export async function serve(env) {
  const file = join(dir, "env");
  writeFileSync(
    file,
    Object.entries(env)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(""),
    { mode: 0o600 },
  );
  const p = spawn("npx", ["--no-install", "supabase", "functions", "serve", "--env-file", file], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  serving = p;
  for (const s of [p.stdout, p.stderr]) s.on("data", (d) => (log += d));
  for (let n = 0; n < 240; n++) {
    await wait(500);
    assert.equal(p.exitCode, null, "the function could not be served:\n" + scrub(log.slice(-1500)));
    const r = await req("/functions/v1/ask-claude", { method: "POST", body: {} }).catch(() => null);
    if (r?.status === 401 && r.json?.error === "unauthorized") return;
  }
  throw new Error("the function did not start:\n" + scrub(log.slice(-1500)));
}
export async function unserve() {
  const p = serving;
  serving = null;
  if (!p) return;
  if (p.exitCode === null && p.signalCode === null) {
    const gone = new Promise((r) => p.once("exit", r));
    try {
      process.kill(-p.pid, "SIGINT");
    } catch {}
    await Promise.race([gone, wait(15000)]);
  }
  // Only this suite's container: the stack was started without one (edge_runtime is off).
  spawnSync("docker", ["rm", "-f", RUNTIME], { stdio: "ignore" });
}

// --- the record ----------------------------------------------------------------------------
let owner = null;
export const MONTH = () => new Date().toISOString().slice(0, 7);
// Each as {aside, cost, open}.
export const rows = () =>
  JSON.parse(
    sql(`select coalesce(json_agg(json_build_object('aside', set_aside, 'cost', cost, 'open', finished_at is null,
      'model', model, 'month', month) order by id), '[]') from private.claude_requests where owner = '${owner}'`),
  );
export const clear = () => {
  sql(`delete from private.claude_requests where owner = '${owner}'`);
  arrived.length = 0;
}; // The image is counted apart from the rest of the request, and the same whatever its size.
export const asideFor = (model, image) => {
  const asked = params(model, image, jsonSchemaOutputFormat(SCHEMA));
  return most(asked, JSON.stringify(asked));
};
export const fixture = (model) =>
  readFileSync(join(ROOT, `test/fixtures/claude/${model}.json`), "utf8");
export const COST = { [OPUS]: 6816000, [SONNET]: 3448000, [HAIKU]: 186700 };
export const changed = (over, model = OPUS) =>
  JSON.stringify({ ...JSON.parse(fixture(model)), ...over });
export const error = (type, message = "") =>
  JSON.stringify({ type: "error", error: { type, message } });
export const DEFAULT = 5000000000;
export const state = (spent, requests = 1, budget = DEFAULT) => ({
  month: MONTH(),
  spent,
  requests,
  budget,
});
async function cleanup(close) {
  const problems = [];
  const step = async (what, fn) => {
    try {
      await fn();
    } catch (e) {
      problems.push(what + ": " + scrub(e?.message || e));
    }
  };
  if (!REAL) {
    await step("stop the function", unserve);
    await step("stop the rest", close);
  }
  rmSync(dir, { recursive: true, force: true });
  for (const id of users)
    await step("delete user", async () => {
      const r = await req("/auth/v1/admin/users/" + id, { method: "DELETE", ...admin });
      assert.ok(r.ok || r.status === 404, brief(r));
    });
  if (ownerTouched) {
    await step("restore owner", () => setOwner(previousOwner));
    await check("target left as found: no test users, no records, owner restored", async () => {
      assert.deepEqual(problems, []);
      assert.equal((await rpc("admin_get_owner", {}, admin)).json ?? null, previousOwner);
      if (!REAL)
        for (const id of users)
          assert.equal(
            sql(`select (select count(*) from private.claude_requests where owner = '${id}')
              + (select count(*) from private.claude_settings where owner = '${id}')`),
            "0",
          );
    });
  }
}
// Runs a suite, and cleans up after it whatever happens. close() stops what the suite started.
export async function run(suite, close) {
  // Ctrl-C still cleans up.
  for (const sig of ["SIGINT", "SIGTERM"])
    process.once(sig, async () => {
      await cleanup(close);
      process.exit(130);
    });
  let crashed = null;
  try {
    await suite();
  } catch (e) {
    crashed = e;
  } finally {
    await cleanup(close);
  }
  if (crashed) console.log("ABORTED - " + scrub(crashed?.message || crashed));
  console.log(`\n${tally.pass} passed, ${tally.fail} failed`);
  process.exit(crashed || tally.fail ? 1 : 0);
}
export const closeAll = (...servers) => {
  for (const s of servers) {
    s.closeAllConnections();
    s.close();
  }
};
