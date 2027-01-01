// End-to-end checks of the HoloVault cloud contract (supabase/README.md) over HTTP.
//
//   node test/cloud/security.mjs
//
// Target: SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY and SUPABASE_SECRET_KEY from the
// environment, otherwise the local stack (`supabase status`). Optional SUPABASE_DB_URL
// enables the budget and lock cases (they lower private.limits, then restore it).
//
// It creates two throwaway users, makes one the owner, and removes everything it made.
// It refuses to run where a real owner is registered unless ALLOW_OWNER_RESET=1, and
// then puts that owner back. Key values, passwords and tokens are never printed.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";

// --- target -----------------------------------------------------------------
let BASE = process.env.SUPABASE_URL;
let PUB = process.env.SUPABASE_PUBLISHABLE_KEY;
let SECRET = process.env.SUPABASE_SECRET_KEY;
let DB_URL = process.env.SUPABASE_DB_URL;
let JWT_SECRET = process.env.SUPABASE_JWT_SECRET;
let local = false;
if (!BASE || !PUB || !SECRET) {
  let out;
  try {
    out = execFileSync("npx", ["--no-install", "supabase", "status", "-o", "json"], {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    });
  } catch {
    console.error("No SUPABASE_* environment and no local stack. Run: npx supabase start");
    process.exit(2);
  }
  const st = JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
  BASE = st.API_URL;
  PUB = st.PUBLISHABLE_KEY || st.ANON_KEY;
  SECRET = st.SECRET_KEY || st.SERVICE_ROLE_KEY;
  DB_URL = DB_URL || st.DB_URL;
  JWT_SECRET = JWT_SECRET || st.JWT_SECRET;
  local = true;
}
BASE = BASE.replace(/\/+$/, "");
const DOMAIN = process.env.SECURITY_TEST_EMAIL_DOMAIN || "example.com";
const TEST_EMAIL = /^hv-sec-[0-9a-f]{8}-[ab]@/;

// --- output that cannot leak -------------------------------------------------
const secrets = new Set([PUB, SECRET, JWT_SECRET].filter(Boolean));
const scrub = (s) => {
  let t = String(s);
  for (const x of secrets) t = t.split(x).join("<redacted>");
  return t
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*/g, "<jwt>")
    .replace(/sb_(secret|publishable)_[\w-]+/g, "<key>")
    .replace(/postgres(ql)?:\/\/[^\s"']+/g, "<db-url>");
};
const tally = { pass: 0, fail: 0, skip: 0 };
async function check(name, fn) {
  try {
    await fn();
    tally.pass++;
    console.log("ok   - " + name);
  } catch (e) {
    tally.fail++;
    console.log("FAIL - " + name + "\n       " + scrub(e?.message || e).split("\n").join("\n       "));
  }
}
function skip(name, why) {
  tally.skip++;
  console.log("SKIP - " + name + " (" + why + ")");
}

// --- http ---------------------------------------------------------------------
// bearer: undefined → same as key, null → no Authorization header, string → that token.
async function req(path, { method = "GET", key = PUB, bearer, body, bytes, headers = {} } = {}) {
  const h = { ...headers };
  if (key) h.apikey = key;
  if (bearer !== null && (bearer ?? key)) h.authorization = "Bearer " + (bearer ?? key);
  let payload;
  if (bytes !== undefined) payload = bytes;
  else if (body !== undefined) {
    payload = JSON.stringify(body);
    h["content-type"] = "application/json";
  }
  const res = await fetch(BASE + path, { method, headers: h, body: payload });
  const buf = Buffer.from(await res.arrayBuffer());
  let json;
  try {
    json = JSON.parse(buf.toString("utf8"));
  } catch {}
  // Storage answers some errors as HTTP 400 with the real status in the body.
  const inner = Number(json?.statusCode);
  return {
    status: res.status,
    code: Number.isInteger(inner) && inner >= 400 ? inner : res.status,
    json,
    buf,
    ok: res.ok,
    // The hosted service sits behind an edge cache. It only ever replays an object to the
    // same token that already downloaded it, but it can do so for a while after a delete.
    cached: res.headers.get("cf-cache-status") === "HIT",
  };
}
const brief = (r) => "HTTP " + r.status + (r.code !== r.status ? " (" + r.code + ")" : "") + " " + scrub(r.buf.toString("utf8").slice(0, 160));
const refused = (r, codes, what) => {
  assert.ok(!r.ok, what + ": expected a refusal, got " + brief(r));
  if (codes) assert.ok(codes.includes(r.code), what + ": expected " + codes.join("/") + ", got " + brief(r));
};
const rpc = (fn, args, who) => req("/rest/v1/rpc/" + fn, { method: "POST", body: args, ...who });
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
const b64u = (x) => Buffer.from(x).toString("base64url");

// --- database access for the budget cases ------------------------------------
let sql = null;
let pgEnv = null;
if (DB_URL) {
  try {
    const u = new URL(DB_URL);
    const env = {
      ...process.env,
      PGHOST: u.hostname,
      PGPORT: u.port || "5432",
      PGUSER: decodeURIComponent(u.username),
      PGPASSWORD: decodeURIComponent(u.password),
      PGDATABASE: u.pathname.slice(1) || "postgres",
      PGCONNECT_TIMEOUT: "8",
    };
    if (u.searchParams.get("sslmode")) env.PGSSLMODE = u.searchParams.get("sslmode");
    const run = (statement) =>
      execFileSync("psql", ["-X", "-At", "-v", "ON_ERROR_STOP=1", "-c", statement], {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
    run("select 1");
    sql = run;
    pgEnv = env;
  } catch {
    sql = null;
  }
}

// --- fixtures -------------------------------------------------------------------
const tag = randomBytes(4).toString("hex");
const admin = { key: SECRET };
const users = [];
let previousOwner = null;
let ownerTouched = false;
let savedLimits = null;
const LIMIT_COLUMNS = ["photo_bytes", "max_items", "max_item_bytes", "max_tombstone_bytes", "max_photo_bytes", "max_rows"];
const DEFAULT_LIMITS = [838860800, 5000, 49152, 1024, 3145728, 20000];
const readLimits = () => sql(`select ${LIMIT_COLUMNS.join(", ")} from private.limits`).split("|").map(Number);
const writeLimits = (values) =>
  sql("update private.limits set " + LIMIT_COLUMNS.map((c, i) => `${c} = ${Number(values[i])}`).join(", "));
// Run fn with some limits lowered, and always put them back.
async function withLimits(over, fn) {
  savedLimits = readLimits();
  try {
    writeLimits(LIMIT_COLUMNS.map((c, i) => over[c] ?? savedLimits[i]));
    await fn();
  } finally {
    writeLimits(savedLimits);
    savedLimits = null;
  }
}

async function createUser(letter) {
  const email = `hv-sec-${tag}-${letter}@${DOMAIN}`;
  const password = randomBytes(24).toString("base64url");
  secrets.add(password);
  const r = await req("/auth/v1/admin/users", {
    method: "POST",
    ...admin,
    body: { email, password, email_confirm: true },
  });
  assert.ok(r.ok && r.json?.id, "admin could not create a test user: " + brief(r));
  const u = { id: r.json.id, email, password };
  users.push(u);
  return u;
}
async function signIn(u) {
  const r = await req("/auth/v1/token?grant_type=password", {
    method: "POST",
    body: { email: u.email, password: u.password },
  });
  assert.ok(r.ok && r.json?.access_token, "sign-in failed: HTTP " + r.status + " " + (r.json?.error_code || ""));
  secrets.add(r.json.access_token);
  secrets.add(r.json.refresh_token);
  return { token: r.json.access_token, refresh: r.json.refresh_token };
}
// Stands in for ciphertext: the server cannot tell the difference.
const blob = (size, seed) => new Uint8Array(size).fill(seed);
const upload = (who, path, bytes, { type = "application/octet-stream", upsert = false, method = "POST" } = {}) =>
  req("/storage/v1/object/vault/" + path, {
    method,
    ...who,
    bytes,
    headers: { "content-type": type, ...(upsert ? { "x-upsert": "true" } : {}) },
  });
// Hosted Storage sits behind an edge cache keyed by URL and token, which can replay an earlier
// answer (a success or a refusal) after the object or the caller's access has changed. A unique
// query string makes every download a cache miss, so each one tests the server's present state.
const download = (who, path) =>
  req("/storage/v1/object/authenticated/vault/" + path + "?fresh=" + Date.now().toString(36) + Math.random().toString(36).slice(2), who);
const removeObject = (who, path) => req("/storage/v1/object/vault/" + path, { method: "DELETE", ...who });
const list = (who, prefix, offset = 0) =>
  req("/storage/v1/object/list/vault", { method: "POST", ...who, body: { prefix, limit: 100, offset } });
// Empties a user's folder, whatever the epochs, with the secret key through the Storage API.
async function emptyFolder(uid) {
  for (let i = 0; i < 100; i++) {
    const top = await list(admin, uid);
    assert.ok(top.ok, brief(top));
    if (!top.json.length) return;
    // A folder is listed as an entry without an id.
    const names = [];
    for (const o of top.json) {
      if (o.id) names.push(`${uid}/${o.name}`);
      else for (const x of (await list(admin, `${uid}/${o.name}`)).json) names.push(`${uid}/${o.name}/${x.name}`);
    }
    const d = await req("/storage/v1/object/vault", {
      method: "DELETE",
      ...admin,
      body: { prefixes: names },
    });
    assert.ok(d.ok, brief(d));
  }
  throw new Error("folder would not empty");
}
const TABLES = {
  vault_meta: { kdf: {}, key_check: "z" },
  vault_items: { id: "z", rev: 1, data: { v: 1, n: "n", c: "c" } },
  vault_photos: { id: "z", rev: 1, bytes: 10, sha256: sha256("z") },
};
const ANY_EPOCH = randomUUID();
const KDF = { name: "PBKDF2-SHA256", salt: randomBytes(16).toString("base64"), iterations: 600000 };
const env = (c, n = "nonce") => ({ v: 1, n, c: String(c) });
// Every client function with plausible arguments.
const clientCalls = (epoch) => ({
  vault_open: {},
  vault_init: { p_kdf: KDF, p_key_check: "check" },
  vault_reset: { p_epoch: epoch },
  vault_usage: { p_epoch: epoch },
  push_item: { p_id: "z", p_base_rev: null, p_data: env("z"), p_deleted: false, p_epoch: epoch },
  pull_items: { p_after: 0, p_limit: 10, p_epoch: epoch },
  push_photo: { p_id: "z", p_bytes: 10, p_sha256: sha256("z"), p_deleted: false, p_epoch: epoch },
  mark_photo_uploaded: { p_id: "z", p_epoch: epoch },
  photo_status: { p_ids: ["z"], p_epoch: epoch },
  pending_photos: { p_after: null, p_limit: 10, p_epoch: epoch },
});
const adminCalls = (uid) => ({ admin_set_owner: { p_uid: uid }, admin_get_owner: {} });

async function main() {
  console.log("target: " + new URL(BASE).host + (local ? " (local stack)" : ""));

  // Never disturb a real owner.
  const cur = await rpc("admin_get_owner", {}, admin);
  assert.ok(cur.ok, "secret key cannot reach admin_get_owner: " + brief(cur));
  if (cur.json) {
    const who = await req("/auth/v1/admin/users/" + cur.json, admin);
    const stale = who.ok && TEST_EMAIL.test(who.json?.email || "");
    if (!stale) {
      if (process.env.ALLOW_OWNER_RESET !== "1") {
        console.error("An owner is already registered on this project. Refusing to run.");
        console.error("Set ALLOW_OWNER_RESET=1 to run anyway; the owner is restored afterwards.");
        process.exit(2);
      }
      previousOwner = cur.json;
    }
  }
  // Left-overs from an interrupted run.
  const listed = await req("/auth/v1/admin/users?page=1&per_page=200", admin);
  for (const u of listed.json?.users || [])
    if (TEST_EMAIL.test(u.email || "")) {
      await emptyFolder(u.id);
      await req("/auth/v1/admin/users/" + u.id, { method: "DELETE", ...admin });
    }

  const A = await createUser("a");
  const B = await createUser("b");
  ownerTouched = true;
  const setOwner = async (uid) => {
    const r = await rpc("admin_set_owner", { p_uid: uid }, admin);
    assert.ok(r.ok, "could not register the owner: " + brief(r));
  };
  await setOwner(A.id);
  const sa = await signIn(A);
  const sb = await signIn(B);
  const asA = { bearer: sa.token };
  const asB = { bearer: sb.token };
  // Objects are named <uid>/<epoch>/<photo id>.
  const folderA = () => `${A.id}/${E}`;
  const pathA = (id) => `${folderA()}/${id}`;
  const pathB = (id) => `${B.id}/${E}/${id}`;

  let E = null; // the vault's epoch
  const call = async (fn, args = {}) => {
    const r = await rpc(fn, { ...args, p_epoch: E }, asA);
    assert.equal(r.status, 200, fn + ": " + brief(r));
    return r.json;
  };
  const push = (id, base, data, deleted = false) =>
    call("push_item", { p_id: id, p_base_rev: base, p_data: data, p_deleted: deleted });
  const pull = (after, limit = 500) => call("pull_items", { p_after: after, p_limit: limit });
  const register = (id, bytes, hash) =>
    call("push_photo", { p_id: id, p_bytes: bytes, p_sha256: hash, p_deleted: false });
  const buryPhoto = (id) => call("push_photo", { p_id: id, p_bytes: null, p_sha256: null, p_deleted: true });
  const mark = (id) => call("mark_photo_uploaded", { p_id: id });
  const usage = () => call("vault_usage");
  const pullAll = async (limit) => {
    const rows = [];
    for (let after = 0; ; ) {
      const p = await pull(after, limit);
      rows.push(...p.rows);
      if (!p.more) return rows;
      assert.ok(p.rows.length > 0, "more is true but the page is empty");
      after = p.rows.at(-1).rev;
    }
  };
  const invalid = async (fn, args, why) => {
    const r = await rpc(fn, { ...args, p_epoch: E }, asA);
    assert.equal(r.status, 400, why + ": " + brief(r));
    assert.equal(r.json.code, "22023", why + ": " + brief(r));
  };

  // --- sign-up and sign-in --------------------------------------------------
  await check("signup is refused", async () => {
    const pw = randomBytes(18).toString("base64url");
    secrets.add(pw);
    const email = `hv-sec-${tag}-x@${DOMAIN}`;
    const r = await req("/auth/v1/signup", { method: "POST", body: { email, password: pw } });
    refused(r, [400, 403, 422], "signup");
    assert.ok(!r.json?.access_token && !r.json?.id, "signup returned a user or session");
    const t = await req("/auth/v1/token?grant_type=password", { method: "POST", body: { email, password: pw } });
    refused(t, [400, 401, 403, 422], "sign-in as the refused signup");
  });
  await check("anonymous sign-in is refused", async () => {
    const r = await req("/auth/v1/signup", { method: "POST", body: { data: {} } });
    refused(r, [400, 403, 422], "anonymous sign-in");
    assert.ok(!r.json?.access_token, "anonymous sign-in returned a session");
  });
  await check("an admin-created, confirmed owner signs in with a password; a wrong password is refused", async () => {
    assert.ok(sa.token && sb.token);
    const r = await req("/auth/v1/token?grant_type=password", {
      method: "POST",
      body: { email: A.email, password: "definitely-not-the-password-1" },
    });
    refused(r, [400, 401, 403], "wrong password");
  });
  await check("the auth admin API refuses the publishable key and a user token", async () => {
    refused(await req("/auth/v1/admin/users", {}), [401, 403], "publishable key");
    refused(await req("/auth/v1/admin/users", asA), [401, 403], "owner token");
  });

  // --- vault lifecycle --------------------------------------------------------
  await check("before init: vault_open is empty and every epoch function answers epoch null", async () => {
    const o = await rpc("vault_open", {}, asA);
    assert.equal(o.json.epoch, null, brief(o));
    assert.equal(o.json.kdf, null);
    assert.equal(o.json.key_check, null);
    assert.equal(o.json.usage.items, 0);
    assert.deepEqual(LIMIT_COLUMNS.map((c) => o.json.limits[c]), DEFAULT_LIMITS);
    assert.equal(Object.keys(o.json.limits).length, LIMIT_COLUMNS.length);
    for (const epoch of [ANY_EPOCH, null])
      for (const [fn, args] of Object.entries(clientCalls(epoch)))
        if ("p_epoch" in args) assert.deepEqual((await rpc(fn, args, asA)).json, { status: "epoch", epoch: null }, fn);
  });
  await check("vault_init validates its input", async () => {
    const bad = [
      [null, "k"], [[], "k"], ["x", "k"], [{}, "k"],
      [{ ...KDF, name: "scrypt" }, "k"], [{ ...KDF, salt: 5 }, "k"], [{ ...KDF, salt: "s".repeat(65) }, "k"],
      [{ ...KDF, iterations: 99999 }, "k"], [{ ...KDF, iterations: 10000001 }, "k"],
      [{ ...KDF, iterations: 600000.5 }, "k"], [{ ...KDF, iterations: "600000" }, "k"],
      [{ ...KDF, extra: 1 }, "k"], [KDF, null], [KDF, "k".repeat(201)],
    ];
    for (const [k, c] of bad) {
      const r = await rpc("vault_init", { p_kdf: k, p_key_check: c }, asA);
      assert.equal(r.status, 400, JSON.stringify(k) + " " + brief(r));
      assert.equal(r.json.code, "22023", brief(r));
    }
    assert.equal((await rpc("vault_open", {}, asA)).json.epoch, null, "a refused init created a vault");
  });
  await check("vault_init has one winner, then returns the stored parameters unchanged", async () => {
    const tries = await Promise.all(
      Array.from({ length: 6 }, (_, k) => rpc("vault_init", { p_kdf: KDF, p_key_check: "check-" + k }, asA)),
    );
    const won = tries.map((r, k) => [r.json, k]).filter(([j]) => j?.status === "ok");
    assert.equal(won.length, 1, tries.map(brief).join("\n"));
    const [{ epoch }, k] = won[0];
    const stored = { epoch, kdf: KDF, key_check: "check-" + k };
    for (const r of tries) if (r.json.status !== "ok") assert.deepEqual(r.json, { status: "exists", ...stored });
    const o = (await rpc("vault_open", {}, asA)).json;
    assert.deepEqual({ epoch: o.epoch, kdf: o.kdf, key_check: o.key_check }, stored);
    E = epoch;
  });
  await check("a wrong or null epoch is answered on every function that takes one, and writes nothing", async () => {
    for (const epoch of [ANY_EPOCH, null])
      for (const [fn, args] of Object.entries(clientCalls(epoch)))
        if ("p_epoch" in args) assert.deepEqual((await rpc(fn, args, asA)).json, { status: "epoch", epoch: E }, fn);
    const u = await usage();
    assert.equal(u.item_rows + u.photo_rows, 0);
  });

  // --- items ------------------------------------------------------------------
  await check("push_item: insert, update, conflict, retry, tombstone, revive", async () => {
    const a = await push("i1", null, env("one"));
    const b = await push("i2", null, env("two"));
    assert.equal(a.status, "ok");
    assert.ok(Number.isInteger(a.rev) && b.rev > a.rev, "revs must rise");
    assert.deepEqual(await push("i1", null, env("one")), { status: "ok", rev: a.rev }, "retry of the insert");
    assert.deepEqual(await push("i1", a.rev - 1, env("other")), {
      status: "conflict", rev: a.rev, data: env("one"), deleted: false,
    });
    const u = await push("i1", a.rev, env("one!"));
    assert.equal(u.rev, b.rev + 1, "retries and conflicts must not consume a rev");
    assert.deepEqual(await push("i1", a.rev, env("one!")), { status: "ok", rev: u.rev }, "retry of the update");
    const t = await push("i2", b.rev, env("gone"), true);
    assert.equal(t.status, "ok");
    assert.deepEqual(await push("i2", b.rev, env("gone"), true), { status: "ok", rev: t.rev }, "retry of the tombstone");
    assert.deepEqual(await push("i2", b.rev, env("edit")), {
      status: "conflict", rev: t.rev, data: env("gone"), deleted: true,
    });
    assert.deepEqual(await pull(0), {
      status: "ok",
      rows: [
        { id: "i1", rev: u.rev, data: env("one!"), deleted: false },
        { id: "i2", rev: t.rev, data: env("gone"), deleted: true },
      ],
      more: false,
    });
    assert.equal((await push("i2", t.rev, env("two again"))).status, "ok", "revive");
  });
  await check("push_item rejects anything that is not an envelope, and bad ids", async () => {
    const bad = [null, {}, [], "text", 5, { v: 1, n: "n" }, { v: "1", n: "n", c: "c" }, { v: 1, n: null, c: "c" },
      { v: 1, n: "n", c: "c", name: "plaintext" }];
    for (const d of bad)
      for (const del of [false, true])
        await invalid("push_item", { p_id: "bad", p_base_rev: null, p_data: d, p_deleted: del }, JSON.stringify(d));
    for (const id of [null, "", "a/b", "../i1", "a.b", "a".repeat(65)])
      await invalid("push_item", { p_id: id, p_base_rev: null, p_data: env("x"), p_deleted: false }, "id " + id);
    assert.equal((await usage()).item_rows, 2);
  });
  await check("item sizes: the default limits hold at the boundary, for live rows and tombstones", async () => {
    // The limit counts jsonb text, which prints as {"c": "...", "n": "...", "v": 1}.
    const overhead = JSON.stringify(env("")).length + 5;
    assert.equal((await push("big", null, env("x".repeat(49152 - overhead)))).status, "ok");
    const over = { status: "over_budget", reason: "item_size" };
    assert.deepEqual(await push("big2", null, env("x".repeat(49153 - overhead))), over);
    const { rev } = await push("tomb", null, env("x"));
    assert.deepEqual(await push("tomb", rev, env("x".repeat(1025 - overhead)), true), over);
    assert.ok((await push("tomb", rev, env("x".repeat(1024 - overhead)), true)).rev > rev);
  });
  await check("a tombstone for an unknown id is answered but creates no row", async () => {
    const n = (await usage()).item_rows;
    for (const base of [null, 5])
      assert.deepEqual(await push("never", base, env("gone"), true), { status: "ok", rev: null });
    assert.equal((await usage()).item_rows, n);
    assert.ok(!(await pullAll()).some((r) => r.id === "never"));
  });
  await check("concurrent pushes: distinct ids all land with distinct revs; one id has exactly one winner", async () => {
    const many = await Promise.all(Array.from({ length: 16 }, (_, k) => push("c" + k, null, env(k))));
    assert.ok(many.every((r) => r.status === "ok"));
    assert.equal(new Set(many.map((r) => r.rev)).size, 16, "revs collided");
    const base = (await push("race", null, env("base"))).rev;
    const race = await Promise.all(Array.from({ length: 10 }, (_, k) => push("race", base, env("r" + k))));
    const won = race.filter((r) => r.status === "ok");
    const lost = race.filter((r) => r.status === "conflict");
    assert.equal(won.length, 1, "expected one winner, got " + won.length);
    assert.equal(lost.length, 9);
    const stored = (await pullAll()).find((r) => r.id === "race");
    assert.equal(stored.rev, won[0].rev);
    assert.ok(lost.every((r) => r.rev === stored.rev && r.data.c === stored.data.c), "losers must see the winner's row");
  });
  await check("pull_items: 1,100 rows arrive complete and in order while pushes interleave", async () => {
    const before = (await usage()).item_rows;
    const want = new Map((await pullAll()).map((r) => [r.id, r.rev]));
    const jobs = Array.from({ length: 1100 }, (_, k) => k);
    let writing = true;
    const writers = Array.from({ length: 12 }, async () => {
      for (let k; (k = jobs.shift()) !== undefined; ) {
        const id = "p" + k;
        let r = await push(id, null, env(k));
        if (k % 10 === 0) r = await push(id, r.rev, env(k), true);
        want.set(id, r.rev);
        // Move some rows that a reader may already have passed.
        if (k % 7 === 0) want.set(id, (await push(id, r.rev, env(k + "b"), k % 10 === 0)).rev);
      }
    });
    const done = Promise.all(writers).finally(() => (writing = false));
    // A client's cursor loop, running against the writers.
    const got = new Map();
    let cursor = 0;
    const reader = (async () => {
      for (;;) {
        const last = !writing;
        const p = await pull(cursor, 90);
        for (const r of p.rows) {
          assert.ok(r.rev > cursor, "out of order");
          cursor = r.rev;
          got.set(r.id, r.rev);
        }
        if (last && !p.more) return;
      }
    })();
    await Promise.all([done, reader]);
    assert.deepEqual([...got].sort(), [...want].sort(), "the interleaved reader missed a row");
    // Then a fresh device, in full pages.
    const first = await pull(0, 100000);
    assert.equal(first.rows.length, 500, "p_limit must clamp to 500");
    assert.equal(first.more, true);
    const all = await pullAll();
    assert.equal(all.length, before + 1100);
    assert.ok(all.every((r, i) => i === 0 || r.rev > all[i - 1].rev), "pages out of order");
    assert.deepEqual(all.map((r) => [r.id, r.rev]).sort(), [...want].sort());
    assert.equal(all.filter((r) => /^p\d+$/.test(r.id) && r.deleted).length, 110, "tombstones must be pulled");
    assert.equal((await pull(0, 0)).rows.length, 1, "p_limit must clamp to 1");
  });

  // --- photos -------------------------------------------------------------------
  const MAX = 3145728;
  const bytes1 = blob(4096, 7);
  const sha1 = sha256(bytes1);
  const bytes2 = blob(5000, 9);
  await check("push_photo validates size, hash and id", async () => {
    for (const n of [null, 0, -1, MAX + 1])
      assert.deepEqual(await register("pa", n, sha1), { status: "over_budget", reason: "photo_size" });
    for (const h of [null, "", "zz", sha1.toUpperCase(), sha1 + "0", "a".repeat(200000)])
      await invalid("push_photo", { p_id: "pa", p_bytes: 10, p_sha256: h, p_deleted: false }, "sha256");
    await invalid("push_photo", { p_id: "a/b", p_bytes: 10, p_sha256: sha1, p_deleted: false }, "id");
    assert.equal((await usage()).photo_rows, 0);
  });
  await check("upload without a registered row is refused", async () => {
    refused(await upload(asA, pathA("pa"), bytes1), [403], "unregistered");
  });
  await check("register: pending row is accounted at the maximum, retry is idempotent, other content conflicts", async () => {
    const r = await register("pa", bytes1.length, sha1);
    assert.equal(r.status, "ok");
    assert.equal(r.uploaded, false);
    assert.deepEqual(await register("pa", bytes1.length, sha1), r);
    const conflict = { status: "conflict", bytes: bytes1.length, sha256: sha1, uploaded: false };
    assert.deepEqual(await register("pa", bytes1.length + 1, sha1), conflict);
    assert.deepEqual(await register("pa", bytes1.length, sha256("other")), conflict);
    assert.equal((await usage()).photo_bytes, MAX);
    assert.deepEqual(await mark("pa"), { status: "missing" });
  });
  await check("upload refused: wrong folder, name, content type or size", async () => {
    refused(await upload(asA, pathB("pa"), bytes1), [403], "another folder");
    refused(await upload(asA, "pa", bytes1), [403], "no folder");
    refused(await upload(asA, `${A.id}/pa`, bytes1), [403], "no epoch");
    refused(await upload(asA, `${A.id}/${ANY_EPOCH}/pa`, bytes1), [403], "another epoch");
    refused(await upload(asA, `${B.id}/${ANY_EPOCH}/pa`, bytes1), [403], "another folder and epoch");
    refused(await upload(asA, pathA("pa.jpg"), bytes1), [403], "extension");
    refused(await upload(asA, pathA("x/pa"), bytes1), [403], "nested");
    refused(await upload(asA, pathA("pa"), bytes1, { type: "image/jpeg" }), [400, 415, 422], "jpeg");
    refused(await upload(asA, pathA("pa"), blob(MAX + 1, 1)), [413], "over 3 MiB");
    refused(await download(asA, pathA("pa")), [400, 404], "nothing should have been stored");
  });
  await check("upload, confirm: records the real size and lowers the accounted total", async () => {
    const u = await upload(asA, pathA("pa"), bytes1);
    assert.ok(u.ok, brief(u));
    refused(await upload(asA, pathA("pa"), bytes2), [409], "second upload while pending");
    refused(await upload(asA, pathA("pa"), bytes2, { upsert: true }), [403], "upsert while pending");
    const m = await mark("pa");
    assert.equal(m.status, "ok");
    assert.equal(m.bytes, bytes1.length);
    assert.deepEqual(await mark("pa"), m, "confirm must be idempotent");
    assert.equal((await usage()).photo_bytes, bytes1.length);
    assert.deepEqual(await register("pa", bytes1.length, sha1), { status: "ok", rev: m.rev, uploaded: true });
  });
  await check("a confirmed object cannot be replaced: upload, upsert, PUT, copy and move are refused", async () => {
    refused(await upload(asA, pathA("pa"), bytes2), [403, 409], "second upload");
    refused(await upload(asA, pathA("pa"), bytes2, { upsert: true }), [403, 409], "upsert");
    refused(await upload(asA, pathA("pa"), bytes2, { method: "PUT" }), [403, 404, 409], "put");
    assert.equal((await register("pb", bytes2.length, sha256(bytes2))).status, "ok");
    const to = (id) => ({ bucketId: "vault", sourceKey: pathA("pa"), destinationKey: pathA(id) });
    refused(await req("/storage/v1/object/copy", { method: "POST", ...asA, body: to("unregistered") }), [403, 404], "copy");
    refused(await req("/storage/v1/object/move", { method: "POST", ...asA, body: to("pb") }), [403, 404], "move");
    const d = await download(asA, pathA("pa"));
    assert.ok(d.ok && sha256(d.buf) === sha1, "object content changed");
    refused(await download(asA, pathA("pb")), [404], "move must not have landed");
  });
  // A signed upload URL is authorised when it is made and used with RLS bypassed.
  const signUpload = async (id, upsert) => {
    const r = await req("/storage/v1/object/upload/sign/vault/" + pathA(id), {
      method: "POST", ...asA, body: {}, headers: upsert ? { "x-upsert": "true" } : {},
    });
    assert.ok(r.ok && r.json?.url, brief(r));
    return "/storage/v1" + r.json.url;
  };
  const useSigned = (url, bytes) =>
    req(url, { method: "PUT", bearer: null, bytes, headers: { "content-type": "application/octet-stream" } });
  await check("signed upload URLs cannot overwrite, replace or outlive a photo", async () => {
    assert.equal((await register("ps", bytes1.length, sha1)).status, "ok");
    const plain = await signUpload("ps", false);
    const upsert = await signUpload("ps", true);
    const spare = await signUpload("ps", false);
    assert.ok((await useSigned(plain, bytes1)).ok, "a signed URL may fill a pending row");
    refused(await useSigned(upsert, bytes2), null, "signed upsert while pending");
    assert.equal((await mark("ps")).status, "ok");
    refused(await useSigned(upsert, bytes2), null, "signed upsert after confirm");
    assert.equal(sha256((await download(asA, pathA("ps"))).buf), sha1, "object content changed");
    assert.ok((await removeObject(asA, pathA("ps"))).ok);
    refused(await useSigned(spare, bytes2), null, "signed upload after delete");
    refused(await useSigned(upsert, bytes2), null, "signed upsert after delete");
    assert.equal((await buryPhoto("ps")).status, "ok");
    refused(await useSigned(spare, bytes2), null, "signed upload to a tombstone");
    const after = await download(asA, pathA("ps"));
    // A replay from the edge cache is not storage: check the listing instead.
    if (after.ok && after.cached)
      assert.ok(!(await list(asA, folderA())).json.some((o) => o.name === "ps"), "object still listed after delete");
    else refused(after, [404], "nothing should have been stored");
  });
  await check("a resumable upload cannot be started for a confirmed photo", async () => {
    const meta = { bucketName: "vault", objectName: pathA("pa"), contentType: "application/octet-stream" };
    const r = await req("/storage/v1/upload/resumable", {
      method: "POST",
      ...asA,
      headers: {
        "tus-resumable": "1.0.0",
        "upload-length": "10",
        "upload-metadata": Object.entries(meta).map(([k, v]) => k + " " + Buffer.from(v).toString("base64")).join(","),
      },
    });
    refused(r, [403, 409], "resumable upload");
  });
  await check("photo_status reports existing rows only", async () => {
    assert.deepEqual(await call("photo_status", { p_ids: ["pb", "pa", "nope"] }), {
      status: "ok",
      rows: [
        { id: "pa", uploaded: true, deleted: false, bytes: bytes1.length, sha256: sha1 },
        { id: "pb", uploaded: false, deleted: false, bytes: bytes2.length, sha256: sha256(bytes2) },
      ],
    });
    await invalid("photo_status", { p_ids: Array(501).fill("x") }, "501 ids");
  });
  await check("pending_photos lists registrations still waiting for an upload, in pages", async () => {
    const pending = (after, limit) => call("pending_photos", { p_after: after, p_limit: limit });
    const first = await pending(null, 500);
    assert.ok(Number.isInteger(first.rows[0]?.age) && first.rows[0].age >= 0 && first.rows[0].age < 600, "age");
    const row = { id: "pb", bytes: bytes2.length, sha256: sha256(bytes2), age: first.rows[0].age };
    assert.deepEqual(first, { status: "ok", rows: [row], more: false });
    for (const id of ["pc", "pd"]) assert.equal((await register(id, 10, sha1)).status, "ok");
    const seen = [];
    for (let after = null, more = true; more; ) {
      const p = await pending(after, 0);
      assert.equal(p.rows.length, 1, "p_limit must clamp to 1");
      seen.push((after = p.rows[0].id));
      more = p.more;
    }
    assert.deepEqual(seen, ["pb", "pc", "pd"]);
    const before = (await usage()).photo_bytes;
    for (const id of ["pc", "pd"]) assert.equal((await buryPhoto(id)).status, "ok");
    assert.equal((await usage()).photo_bytes, before - 2 * MAX, "the reserved budget must be free again");
    assert.deepEqual((await pending("pb", 500)).rows, []);
  });
  await check("a wrong declared size is corrected on confirm; a zero-byte object is invalid", async () => {
    assert.equal((await register("pw", 1, sha1)).status, "ok");
    assert.ok((await upload(asA, pathA("pw"), bytes2)).ok);
    assert.equal((await mark("pw")).bytes, bytes2.length);
    assert.equal((await register("pz", 10, sha1)).status, "ok");
    const z = await upload(asA, pathA("pz"), blob(0, 0));
    assert.ok(z.ok, brief(z));
    assert.deepEqual(await mark("pz"), { status: "invalid_object" });
    assert.equal((await call("photo_status", { p_ids: ["pz"] })).rows[0].uploaded, false);
    assert.ok((await removeObject(asA, pathA("pz"))).ok);
    assert.equal((await buryPhoto("pz")).status, "ok");
  });
  await check("the owner lists and downloads their own objects", async () => {
    const l = await list(asA, folderA());
    assert.deepEqual(l.json?.map((x) => x.name).sort(), ["pa", "pw"], brief(l));
  });
  await check("delete, tombstone, revive: each step only in that order", async () => {
    assert.deepEqual(await buryPhoto("pa"), { status: "object_exists" });
    assert.ok((await removeObject(asA, pathA("pa"))).ok);
    refused(await download(asA, pathA("pa")), [400, 404], "download after delete");
    refused(await upload(asA, pathA("pa"), bytes2), [403], "re-upload while the row still says uploaded");
    const t = await buryPhoto("pa");
    assert.equal(t.status, "ok");
    assert.deepEqual(await buryPhoto("pa"), t);
    assert.deepEqual((await call("photo_status", { p_ids: ["pa"] })).rows, [
      { id: "pa", uploaded: false, deleted: true, bytes: 0, sha256: "" },
    ]);
    refused(await upload(asA, pathA("pa"), bytes2), [403], "upload to a tombstone");
    const v = await register("pa", bytes2.length, sha256(bytes2));
    assert.ok(v.status === "ok" && v.uploaded === false && v.rev > t.rev);
    assert.ok((await upload(asA, pathA("pa"), bytes2)).ok, "upload after registering afresh");
    assert.equal((await mark("pa")).bytes, bytes2.length);
  });
  await check("tombstoning an unknown photo creates no row", async () => {
    const n = (await usage()).photo_rows;
    assert.deepEqual(await buryPhoto("ghost"), { status: "ok", rev: null });
    assert.equal((await usage()).photo_rows, n);
  });
  await check("an upload racing a tombstone never leaves an object without a live row", async () => {
    for (let k = 0; k < 60; k++) {
      const id = "x" + k;
      assert.equal((await register(id, 1000, sha1)).status, "ok");
      const [, t] = await Promise.all([
        upload(asA, pathA(id), blob(1000, k + 1)),
        new Promise((r) => setTimeout(r, k % 20)).then(() => buryPhoto(id)),
      ]);
      const stored = (await download(asA, pathA(id))).ok;
      assert.equal(t.status, stored ? "object_exists" : "ok", id);
      if (stored) {
        assert.ok((await removeObject(asA, pathA(id))).ok);
        assert.equal((await buryPhoto(id)).status, "ok");
      }
    }
  });

  // --- tables are closed to everyone ----------------------------------------------
  const identities = [
    ["publishable key only", { bearer: null }],
    ["publishable key as bearer", {}],
    ["owner session", asA],
    ["stranger session", asB],
  ];
  for (const [label, who] of identities)
    await check("tables are closed: " + label, async () => {
      for (const [t, row] of Object.entries(TABLES)) {
        refused(await req(`/rest/v1/${t}?select=*`, who), [401, 403], t + " select");
        refused(await req(`/rest/v1/${t}`, { method: "POST", ...who, body: row }), [401, 403], t + " insert");
        refused(await req(`/rest/v1/${t}?owner=eq.${A.id}`, { method: "PATCH", ...who, body: { owner: B.id } }), [401, 403], t + " update");
        refused(await req(`/rest/v1/${t}?owner=eq.${A.id}`, { method: "DELETE", ...who }), [401, 403], t + " delete");
      }
    });
  await check("the secret key can read tables but not write or delete", async () => {
    for (const [t, row] of Object.entries(TABLES)) {
      const r = await req(`/rest/v1/${t}?select=owner&owner=eq.${A.id}&limit=1`, admin);
      assert.equal(r.json?.length, 1, t + ": " + brief(r));
      refused(await req(`/rest/v1/${t}`, { method: "POST", ...admin, body: { owner: A.id, ...row } }), [401, 403], t + " insert");
      refused(await req(`/rest/v1/${t}?owner=eq.${A.id}`, { method: "PATCH", ...admin, body: { owner: B.id } }), [401, 403], t + " update");
      refused(await req(`/rest/v1/${t}?owner=eq.${A.id}`, { method: "DELETE", ...admin }), [401, 403], t + " delete");
    }
  });
  await check("a request with no key at all is refused", async () => {
    refused(await req("/rest/v1/vault_items?select=*", { key: "", bearer: null }), [401, 403], "no apikey");
    refused(await req("/rest/v1/rpc/vault_open", { method: "POST", key: "", bearer: null, body: {} }), [401, 403], "no apikey rpc");
  });
  await check("the private schema is not reachable through the API", async () => {
    refused(await req("/rest/v1/owner?select=*", asA), null, "private.owner");
    refused(await req("/rest/v1/limits?select=*", { ...asA, headers: { "accept-profile": "private" } }), null, "private.limits");
    for (const fn of ["is_owner", "can_upload", "lock_owner"]) refused(await rpc(fn, {}, asA), null, fn);
  });

  // --- functions are closed to everyone but the owner --------------------------------
  const closed = async (who, calls, codes) => {
    for (const [fn, args] of Object.entries(calls)) {
      const r = await rpc(fn, args, who);
      refused(r, codes, fn);
      assert.equal(r.json?.code, "42501", fn + ": " + brief(r));
    }
  };
  await check("publishable key alone: every function is unreachable", async () => {
    for (const who of [{ bearer: null }, {}]) await closed(who, { ...clientCalls(E), ...adminCalls(B.id) }, [401]);
  });
  await check("secret key: client functions are unreachable", async () => {
    await closed(admin, clientCalls(E), [403]);
  });
  await check("stranger: every client function is refused with 42501", async () => {
    await closed(asB, clientCalls(E), [403]);
  });
  await check("admin functions are refused for owner and stranger", async () => {
    for (const who of [asA, asB]) await closed(who, adminCalls(B.id), [403]);
    assert.equal((await rpc("admin_get_owner", {}, admin)).json, A.id, "owner changed");
  });

  // --- storage is closed to everyone but the owner --------------------------------------
  // pb is registered and pending, so for the owner an upload to it would be accepted.
  const storageAttempts = async (who) => {
    const out = [];
    const add = (r) => out.push([r.status, r.code, r.json?.error ?? null, r.json?.message ?? null]);
    for (const p of [pathA("pb"), pathA("nope"), pathB("pb")]) add(await upload(who, p, bytes1));
    for (const p of [pathA("pa"), pathB("pa")]) {
      add(await download(who, p));
      add(await req("/storage/v1/object/sign/vault/" + p, { method: "POST", ...who, body: { expiresIn: 60 } }));
      add(await req("/storage/v1/object/upload/sign/vault/" + p, { method: "POST", ...who, body: {} }));
      add(await removeObject(who, p));
    }
    assert.ok(out.every(([s]) => s >= 400), "something was allowed: " + JSON.stringify(out));
    for (const folder of [A.id, B.id, folderA(), `${B.id}/${E}`]) {
      const l = await list(who, folder);
      assert.ok(!l.ok || l.json.length === 0, "list leaked: " + brief(l));
    }
    await req("/storage/v1/object/vault", { method: "DELETE", ...who, body: { prefixes: [pathA("pa")] } });
    const d = await download(asA, pathA("pa"));
    assert.ok(d.ok && sha256(d.buf) === sha256(bytes2), "the owner's object was changed or deleted");
    refused(await download(asA, pathA("pb")), [400, 404], "foreign bytes were stored");
    return out;
  };
  await check("no session: storage is closed", async () => {
    for (const who of [{ bearer: null }, {}]) await storageAttempts(who);
    refused(await req("/storage/v1/object/public/vault/" + pathA("pa"), { key: "", bearer: null }), [400, 401, 403, 404], "public url");
  });
  await check("stranger: cannot list, download, upload, sign or delete in either folder", async () => {
    await storageAttempts(asB);
  });

  // --- budgets and locks, with a database connection ---------------------------------------
  const needSql = async (name, fn) =>
    sql ? check(name, fn) : skip(name, "needs psql and SUPABASE_DB_URL");
  await needSql("over_budget: items, on insert and on revive; edits and tombstones still pass", async () => {
    const live = (await usage()).items;
    await withLimits({ max_items: live }, async () => {
      const over = { status: "over_budget", reason: "items" };
      assert.deepEqual(await push("b1", null, env("b1")), over);
      const t = (await pullAll()).find((r) => r.id === "tomb");
      assert.deepEqual(await push("tomb", t.rev, env("back")), over);
      const i1 = (await pullAll()).find((r) => r.id === "i1");
      const e = await push("i1", i1.rev, env("edited at the limit"));
      assert.equal(e.status, "ok");
      assert.equal((await push("i1", e.rev, env("gone"), true)).status, "ok");
      assert.equal((await push("b1", null, env("b1"))).status, "ok", "room should be free after a tombstone");
    });
  });
  await needSql("over_budget: rows, with tombstones counted", async () => {
    const u = await usage();
    await withLimits({ max_rows: u.item_rows + 2 }, async () => {
      for (const id of ["t1", "t2"])
        assert.equal((await push(id, (await push(id, null, env("t"))).rev, env("t"), true)).status, "ok");
      const over = { status: "over_budget", reason: "rows" };
      assert.deepEqual(await push("b2", null, env("b")), over);
      assert.deepEqual(await push("t3", null, env("t"), true), { status: "ok", rev: null });
    });
    await withLimits({ max_rows: u.photo_rows }, async () => {
      assert.deepEqual(await register("pn", 10, sha1), { status: "over_budget", reason: "rows" });
    });
  });
  await needSql("over_budget: photo_bytes, with a pending upload held at the maximum", async () => {
    const used = (await usage()).photo_bytes;
    assert.equal(used, 2 * bytes2.length + MAX, "pa and pw at real size, pb pending");
    await withLimits({ photo_bytes: used + MAX - 1 }, async () => {
      assert.deepEqual(await register("pn", 1, sha1), { status: "over_budget", reason: "photo_bytes" });
      assert.ok((await upload(asA, pathA("pb"), bytes2)).ok);
      assert.equal((await mark("pb")).status, "ok");
      assert.equal((await register("pn", 1, sha1)).status, "ok", "confirming pb should have made room");
      assert.equal((await buryPhoto("pn")).status, "ok");
    });
    // Leave pb pending again for the stranger comparison below.
    assert.ok((await removeObject(asA, pathA("pb"))).ok);
    assert.equal((await buryPhoto("pb")).status, "ok");
    assert.equal((await register("pb", bytes2.length, sha256(bytes2))).status, "ok");
  });
  await needSql("no oracle: a stranger gets identical refusals whether or not the owner is at budget", async () => {
    const attempts = async () => {
      const out = [];
      for (const [fn, args] of Object.entries(clientCalls(E))) {
        const r = await rpc(fn, args, asB);
        out.push([fn, r.status, r.json]);
      }
      return [...out, ...(await storageAttempts(asB))];
    };
    const roomy = await attempts();
    await withLimits({ max_items: 0, max_rows: 0, photo_bytes: 0 }, async () => {
      assert.deepEqual(await attempts(), roomy);
    });
  });
  const ownerLock = `hashtextextended('holovault:${A.id}', 0)`;
  // A database session that has the owner's lock until release(). ask() runs one query in it.
  const holdLock = async () => {
    const psql = spawn("psql", ["-X", "-At", "-v", "ON_ERROR_STOP=1"], { env: pgEnv, stdio: ["pipe", "pipe", "ignore"] });
    let answer = null;
    psql.stdout.on("data", (d) => answer?.resolve(String(d).trim()));
    psql.on("exit", () => answer?.reject(new Error("the lock holder exited")));
    const ask = (query) =>
      new Promise((resolve, reject) => {
        answer = { resolve, reject };
        psql.stdin.write(query + ";\n");
      });
    await ask(`select 'locked' from (select pg_advisory_lock(${ownerLock})) l`);
    return { ask, release: () => psql.stdin.end(), kill: () => psql.kill() };
  };
  await needSql("no oracle: a stranger is refused without waiting for the owner's lock", async () => {
    const holder = await holdLock();
    try {
      const state = { owner: "waiting" };
      const mine = push("locked", null, env("x")).then((r) => ((state.owner = "done"), r));
      for (const [fn, args] of Object.entries(clientCalls(E))) refused(await rpc(fn, args, asB), [403], fn);
      refused(await upload(asB, pathA("pb"), bytes1), [403], "stranger upload");
      assert.equal(state.owner, "waiting", "the lock was not actually held, so this proves nothing");
      holder.release();
      assert.equal((await mine).status, "ok");
    } finally {
      holder.kill();
    }
  });
  await needSql("owner rotation waits for a write in progress, and refuses one that was still waiting", async () => {
    // Asked over the holder's own connection: a waiting call has only seconds before it times out.
    const until = async (n) => {
      for (let i = 0; i < 60; i++) {
        const waiting = await holder.ask(`select count(*) from pg_locks where locktype = 'advisory' and not granted
          and (classid::bigint << 32 | objid::bigint) = ${ownerLock}`);
        if (Number(waiting) === n) return;
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error(n + " calls should be waiting for the lock");
    };
    const write = (id) =>
      rpc("push_item", { p_id: id, p_base_rev: null, p_data: env(id), p_deleted: false, p_epoch: E }, asA);
    const holder = await holdLock();
    try {
      // The lock is granted in the order it was asked for.
      const early = write("early");
      await until(1);
      let rotated = false;
      const rotation = setOwner(B.id).then(() => (rotated = true));
      await until(2);
      // This one has passed the first owner check too: nothing is committed yet.
      const late = write("late");
      await until(3);
      assert.equal(rotated, false, "the rotation did not wait");
      holder.release();
      const [a, , b] = await Promise.all([early, rotation, late]);
      assert.equal(a.json?.status, "ok", brief(a));
      refused(b, [403], "a write that outlived the rotation");
      assert.equal(b.json?.code, "42501");
    } finally {
      holder.kill();
      await setOwner(A.id);
    }
    const ids = (await pullAll()).map((r) => r.id);
    assert.ok(ids.includes("early") && !ids.includes("late"));
  });

  // --- tokens ------------------------------------------------------------------------
  const deadToken = async (bearer, what) => {
    for (const [fn, args] of Object.entries(clientCalls(E)))
      assert.equal((await rpc(fn, args, { bearer })).status, 401, what + " " + fn);
    assert.equal((await req("/rest/v1/vault_items?select=id", { bearer })).status, 401, what + " table");
    refused(await download({ bearer }, pathA("pa")), [400, 401, 403], what + " storage");
    refused(await upload({ bearer }, pathA("pb"), bytes1), [400, 401, 403], what + " upload");
  };
  const hs = (payload, secret) => {
    const body = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" })) + "." + b64u(JSON.stringify(payload));
    return body + "." + createHmac("sha256", secret).update(body).digest("base64url");
  };
  const now = Math.floor(Date.now() / 1000);
  const claimsOf = (token) => JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
  const ownerClaims = { role: "authenticated", sub: A.id, aud: "authenticated", session_id: claimsOf(sa.token).session_id };
  await check("garbage and tampered tokens get 401", async () => {
    const [h, p, s] = sa.token.split(".");
    const claims = claimsOf(sa.token);
    const forged = [
      "not.a.jwt",
      [h, p, s.slice(0, -6) + (s.endsWith("AAAAAA") ? "BBBBBB" : "AAAAAA")].join("."),
      [h, b64u(JSON.stringify({ ...claims, role: "service_role" })), s].join("."),
      [b64u(JSON.stringify({ alg: "none", typ: "JWT" })), b64u(JSON.stringify(claims)), ""].join("."),
      hs({ ...ownerClaims, iat: now, exp: now + 300 }, randomBytes(32)),
    ];
    for (const t of forged) await deadToken(t, "forged token");
  });
  const minted = (iat, exp) => hs({ ...ownerClaims, iat, exp }, JWT_SECRET);
  const canMint = JWT_SECRET && (await rpc("vault_open", {}, { bearer: minted(now, now + 300) })).ok;
  if (!canMint) skip("expired token gets 401", "no shared JWT secret for this target, so an expired token cannot be minted");
  else await check("expired token gets 401", () => deadToken(minted(now - 7200, now - 3600), "expired token"));

  // An access token outlives its session by up to an hour. Signed out as the app does it.
  await check("a token kept after signing out is refused by every function and by Storage; a refreshed session is not", async () => {
    const before = (await pullAll()).length;
    const was = await usage();
    const first = await signIn(A);
    const again = await req("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: first.refresh } });
    assert.ok(again.ok && again.json?.access_token, "refresh: HTTP " + again.status);
    secrets.add(again.json.access_token);
    secrets.add(again.json.refresh_token);
    const kept = { bearer: again.json.access_token };
    // Alive, and refreshed: everything works. Read-only, so that the vault stays as it is.
    for (const who of [{ bearer: first.token }, kept]) {
      assert.equal((await rpc("vault_open", {}, who)).json?.epoch, E, "before signing out");
      assert.equal((await rpc("pull_items", { p_after: 0, p_limit: 500, p_epoch: E }, who)).json?.rows.length, Math.min(before, 500));
      assert.ok((await download(who, pathA("pa"))).ok, "download before signing out");
      assert.ok((await list(who, folderA())).json.length > 0, "list before signing out");
    }
    await register("ps", bytes1.length, sha1);
    const out = await req("/auth/v1/logout?scope=local", { method: "POST", ...kept });
    assert.ok(out.ok, "sign-out: " + brief(out));
    for (const who of [{ bearer: first.token }, kept]) {
      // The token itself is good: it gets as far as being refused a table, and a bad one gets 401.
      const table = await req("/rest/v1/vault_items?select=id", who);
      assert.deepEqual([table.status, table.json.code], [403, "42501"], "the kept token is out of date: " + brief(table));
      const got = {};
      for (const [fn, args] of Object.entries({ ...clientCalls(E), claude_state: {}, claude_set_budget: { p_budget: 0 } })) {
        const r = await rpc(fn, args, who);
        got[fn] = `${r.status} ${r.json?.code}`;
      }
      const storage = {
        upload: await upload(who, pathA("ps"), bytes1),
        download: await download(who, pathA("pa")),
        list: await list(who, folderA()),
        "list of the top folder": await list(who, A.id),
        info: await req("/storage/v1/object/info/authenticated/vault/" + pathA("pa"), who),
        "signed download": await req("/storage/v1/object/sign/vault/" + pathA("pa"), { method: "POST", ...who, body: { expiresIn: 60 } }),
        "signed upload": await req("/storage/v1/object/upload/sign/vault/" + pathA("ps"), { method: "POST", ...who, body: {} }),
        move: await req("/storage/v1/object/move", { method: "POST", ...who, body: { bucketId: "vault", sourceKey: pathA("pa"), destinationKey: pathA("ps") } }),
        copy: await req("/storage/v1/object/copy", { method: "POST", ...who, body: { bucketId: "vault", sourceKey: pathA("pa"), destinationKey: pathA("ps") } }),
        "delete of one": await removeObject(who, pathA("pa")),
        "delete of several": await req("/storage/v1/object/vault", { method: "DELETE", ...who, body: { prefixes: [pathA("pa")] } }),
      };
      for (const [what, r] of Object.entries(storage)) got[what] = r.ok ? "let in" : String(r.code);
      const want = {};
      for (const k of Object.keys(got)) want[k] = k in storage ? "403" : "401 PT401";
      assert.deepEqual(got, want);
    }
    assert.ok((await download(asA, pathA("pa"))).ok, "another session of the owner's goes on, and the object is there");
    assert.equal((await pullAll()).length, before, "nothing was written");
    assert.equal((await buryPhoto("ps")).status, "ok", "nothing was uploaded");
    assert.deepEqual({ ...(await usage()), photo_rows: 0 }, { ...was, photo_rows: 0 });
  });

  // --- owner rotation --------------------------------------------------------------------
  await check("owner rotation: the previous owner's valid token is refused everywhere, the new owner inherits nothing", async () => {
    // An object this token has never downloaded, so no cache can answer for it.
    assert.equal((await register("pr", bytes1.length, sha1)).status, "ok");
    assert.ok((await upload(asA, pathA("pr"), bytes1)).ok);
    assert.equal((await mark("pr")).status, "ok");
    try {
      await setOwner(B.id);
      await closed(asA, clientCalls(E), [403]);
      refused(await upload(asA, pathA("pb"), bytes1), [403], "upload");
      refused(await download(asA, pathA("pr")), [400, 403, 404], "download");
      const replay = await download(asA, pathA("pa"));
      if (!(replay.ok && replay.cached)) refused(replay, [400, 403, 404], "download of an object fetched earlier");
      for (const folder of [A.id, folderA()]) {
        const l = await list(asA, folder);
        assert.ok(!l.ok || l.json.length === 0, "list leaked");
      }
      await removeObject(asA, pathA("pa"));
      assert.equal((await rpc("vault_open", {}, asB)).json.epoch, null);
      refused(await download(asB, pathA("pa")), [400, 403, 404], "new owner reading the old folder");
    } finally {
      await setOwner(A.id);
    }
    assert.ok((await download(asA, pathA("pa"))).ok, "the previous owner deleted an object after losing access");
  });

  // --- reset -----------------------------------------------------------------------------
  await check("vault_reset: wrong epoch, then objects_exist, then a clean start with a new epoch", async () => {
    assert.deepEqual((await rpc("vault_reset", { p_epoch: ANY_EPOCH }, asA)).json, { status: "epoch", epoch: E });
    const names = (await list(asA, folderA())).json.map((o) => pathA(o.name));
    assert.ok(names.length > 0);
    assert.deepEqual(await call("vault_reset"), { status: "objects_exist", count: names.length });
    assert.equal((await rpc("vault_open", {}, asA)).json.epoch, E, "a refused reset changed the vault");
    const d = await req("/storage/v1/object/vault", { method: "DELETE", ...asA, body: { prefixes: names } });
    assert.ok(d.ok && d.json.length === names.length, brief(d));
    assert.deepEqual(await call("vault_reset"), { status: "ok" });
    for (const t of Object.keys(TABLES))
      assert.deepEqual((await req(`/rest/v1/${t}?select=owner&owner=eq.${A.id}`, admin)).json, [], t + " not empty");
    for (const [fn, args] of Object.entries(clientCalls(E)))
      if ("p_epoch" in args) assert.deepEqual((await rpc(fn, args, asA)).json, { status: "epoch", epoch: null }, fn);
    assert.equal((await rpc("vault_open", {}, asA)).json.epoch, null);
    const old = E;
    const again = (await rpc("vault_init", { p_kdf: KDF, p_key_check: "new" }, asA)).json;
    assert.equal(again.status, "ok");
    assert.notEqual(again.epoch, old);
    assert.deepEqual((await rpc("vault_usage", { p_epoch: old }, asA)).json, { status: "epoch", epoch: again.epoch });
    E = again.epoch;
    // A phone that still knows only the old epoch cannot reach the new vault's folder.
    assert.equal((await register("pa", bytes1.length, sha1)).status, "ok");
    refused(await upload(asA, `${A.id}/${old}/pa`, bytes1), [403], "upload under the old epoch");
    assert.ok((await upload(asA, pathA("pa"), bytes1)).ok);
    assert.equal((await mark("pa")).status, "ok");
    await req("/storage/v1/object/vault", { method: "DELETE", ...asA, body: { prefixes: [`${A.id}/${old}/pa`] } });
    assert.ok((await download(asA, pathA("pa"))).ok, "a stale phone deleted the new vault's object");
  });
  await needSql("an object left under an old epoch blocks nothing, and the owner can delete it", async () => {
    const left = pathA("pa");
    assert.deepEqual(await buryPhoto("pa"), { status: "object_exists" });
    E = sql(`update public.vault_meta set epoch = gen_random_uuid() where owner = '${A.id}' returning epoch`).split("\n")[0];
    assert.deepEqual(await mark("pa"), { status: "missing" });
    assert.equal((await buryPhoto("pa")).status, "ok", "object_exists looked outside the current epoch");
    assert.deepEqual(await call("vault_reset"), { status: "ok" });
    assert.ok((await download(asA, left)).ok, "the owner can still read it");
    await removeObject(asB, left);
    assert.ok((await download(asA, left)).ok, "a stranger deleted it");
    assert.ok((await removeObject(asA, left)).ok);
    refused(await download(asA, left), [404], "download after delete");
    assert.deepEqual((await list(asA, A.id)).json, []);
  });
  await check("a signed-out session cannot be refreshed", async () => {
    const out = await req("/auth/v1/logout?scope=global", { method: "POST", ...asA });
    assert.ok(out.ok, brief(out));
    const r = await req("/auth/v1/token?grant_type=refresh_token", { method: "POST", body: { refresh_token: sa.refresh } });
    refused(r, [400, 401, 403], "refresh after sign-out");
    assert.ok(!r.json?.access_token);
  });
}

async function cleanup() {
  const problems = [];
  const step = async (what, fn) => {
    try {
      await fn();
    } catch (e) {
      problems.push(what + ": " + scrub(e?.message || e));
    }
  };
  if (savedLimits && sql) await step("restore limits", async () => writeLimits(savedLimits));
  for (const u of users) {
    await step("remove objects", () => emptyFolder(u.id));
    await step("delete user", async () => {
      const r = await req("/auth/v1/admin/users/" + u.id, { method: "DELETE", ...admin });
      assert.ok(r.ok || r.status === 404, brief(r));
    });
  }
  if (ownerTouched)
    await step("restore owner", async () => {
      const r = await rpc("admin_set_owner", { p_uid: previousOwner }, admin);
      assert.ok(r.ok, brief(r));
    });
  await check("target left as found: no test users, rows or objects, owner restored", async () => {
    assert.deepEqual(problems, []);
    assert.equal((await rpc("admin_get_owner", {}, admin)).json ?? null, previousOwner);
    for (const u of users) {
      for (const t of Object.keys(TABLES))
        assert.deepEqual((await req(`/rest/v1/${t}?select=owner&owner=eq.${u.id}`, admin)).json, [], t);
      assert.deepEqual((await list(admin, u.id)).json, [], "objects left behind");
      refused(await req("/auth/v1/admin/users/" + u.id, admin), [404], "user still exists");
    }
    if (sql) assert.deepEqual(readLimits(), DEFAULT_LIMITS, "limits differ from the defaults");
  });
}

// Ctrl-C still cleans up.
for (const sig of ["SIGINT", "SIGTERM"])
  process.once(sig, async () => {
    await cleanup();
    process.exit(130);
  });

let crashed = null;
try {
  await main();
} catch (e) {
  crashed = e;
} finally {
  await cleanup();
}
if (crashed) console.log("ABORTED - " + scrub(crashed?.message || crashed));
console.log(`\n${tally.pass} passed, ${tally.fail} failed, ${tally.skip} skipped`);
process.exit(crashed || tally.fail ? 1 : 0);
