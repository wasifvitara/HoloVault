// Owner-only access checks for the HoloVault Supabase schema.
//
//   node test/cloud/security.mjs
//
// Target: SUPABASE_URL, SUPABASE_PUBLISHABLE_KEY and SUPABASE_SECRET_KEY from the
// environment, otherwise the local stack (`supabase status`). Optional SUPABASE_DB_URL
// enables the budget cases (they lower private.limits, then restore it).
//
// It creates two throwaway users, makes one the owner, and removes everything it made.
// It refuses to run where a real owner is registered unless ALLOW_OWNER_RESET=1, and
// then puts that owner back. Key values, passwords and tokens are never printed.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";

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
  } catch {
    sql = null;
  }
}

// --- fixtures -------------------------------------------------------------------
const tag = randomBytes(4).toString("hex");
const admin = { key: SECRET };
const users = [];
const objects = new Set();
let previousOwner = null;
let ownerTouched = false;
let savedLimits = null;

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
const jpeg = (size, seed) => {
  const b = Buffer.alloc(size, seed);
  b.set([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  return b;
};
const upload = (who, path, bytes, { type = "image/jpeg", upsert = false, method = "POST" } = {}) => {
  objects.add(path);
  return req("/storage/v1/object/vault/" + path, {
    method,
    ...who,
    bytes,
    headers: { "content-type": type, ...(upsert ? { "x-upsert": "true" } : {}) },
  });
};
const download = (who, path) => req("/storage/v1/object/authenticated/vault/" + path, who);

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
    if (TEST_EMAIL.test(u.email || "")) await req("/auth/v1/admin/users/" + u.id, { method: "DELETE", ...admin });

  const A = await createUser("a");
  const B = await createUser("b");
  ownerTouched = true;
  const set = await rpc("admin_set_owner", { p_uid: A.id }, admin);
  assert.ok(set.ok, "could not register the test owner: " + brief(set));
  const sa = await signIn(A);
  const sb = await signIn(B);
  const asA = { bearer: sa.token };
  const asB = { bearer: sb.token };
  const anonStyles = [
    ["publishable key only", { bearer: null }],
    ["publishable key as bearer", {}],
  ];
  const items = (who, query = "select=id,rev,deleted,data,owner&order=rev.asc") => req("/rest/v1/vault_items?" + query, who);
  const pathA = (id, ext = "jpg") => `${A.id}/${id}.${ext}`;

  // --- sign-up and sign-in --------------------------------------------------
  await check("signup endpoint is refused", async () => {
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
  await check("existing user signs in with a password", async () => {
    assert.ok(sa.token && sb.token);
  });
  await check("wrong password is refused", async () => {
    const r = await req("/auth/v1/token?grant_type=password", {
      method: "POST",
      body: { email: A.email, password: "definitely-not-the-password-1" },
    });
    refused(r, [400, 401, 403], "wrong password");
  });
  await check("admin API refuses the publishable key and a user token", async () => {
    refused(await req("/auth/v1/admin/users", {}), [401, 403], "publishable key");
    refused(await req("/auth/v1/admin/users", asA), [401, 403], "owner token");
  });

  // --- owner: rows -------------------------------------------------------------
  let r1, r2, r3, r4;
  await check("owner pushes items and gets rising revs", async () => {
    const a = await rpc("push_item", { p_id: "i1", p_base_rev: null, p_data: { name: "one" }, p_deleted: false }, asA);
    const b = await rpc("push_item", { p_id: "i2", p_base_rev: null, p_data: { name: "two" }, p_deleted: false }, asA);
    assert.equal(a.json?.status, "ok", brief(a));
    assert.equal(b.json?.status, "ok", brief(b));
    r1 = a.json.rev;
    r2 = b.json.rev;
    assert.ok(Number.isInteger(r1) && r2 > r1, "revs must rise");
  });
  await check("owner pulls by rev cursor, in order", async () => {
    const all = await items(asA, "select=id,rev,deleted,data&rev=gt.0&order=rev.asc");
    assert.deepEqual(all.json.map((x) => x.id), ["i1", "i2"]);
    assert.deepEqual(all.json[0].data, { name: "one" });
    const after = await items(asA, `select=id,rev&rev=gt.${r1}&order=rev.asc`);
    assert.deepEqual(after.json.map((x) => x.id), ["i2"]);
  });
  await check("stale base rev is a conflict and changes nothing", async () => {
    const c = await rpc("push_item", { p_id: "i1", p_base_rev: r1 - 1, p_data: { name: "other" }, p_deleted: false }, asA);
    assert.equal(c.json?.status, "conflict", brief(c));
    assert.equal(c.json.rev, r1);
    assert.deepEqual(c.json.data, { name: "one" });
    assert.equal(c.json.deleted, false);
    const now = await items(asA, "select=rev,data&id=eq.i1");
    assert.deepEqual(now.json, [{ rev: r1, data: { name: "one" } }]);
  });
  await check("identical retry returns the same rev", async () => {
    const again = await rpc("push_item", { p_id: "i1", p_base_rev: null, p_data: { name: "one" }, p_deleted: false }, asA);
    assert.deepEqual(again.json, { status: "ok", rev: r1 });
  });
  await check("matching base rev updates", async () => {
    const u = await rpc("push_item", { p_id: "i1", p_base_rev: r1, p_data: { name: "one!" }, p_deleted: false }, asA);
    assert.equal(u.json?.status, "ok", brief(u));
    r3 = u.json.rev;
    assert.ok(r3 > r2);
  });
  await check("tombstone keeps the row, clears the data, and is retry-safe", async () => {
    const t = await rpc("push_item", { p_id: "i2", p_base_rev: r2, p_data: null, p_deleted: true }, asA);
    assert.equal(t.json?.status, "ok", brief(t));
    r4 = t.json.rev;
    assert.ok(r4 > r3);
    const row = await items(asA, "select=deleted,data,rev&id=eq.i2");
    assert.deepEqual(row.json, [{ deleted: true, data: null, rev: r4 }]);
    const again = await rpc("push_item", { p_id: "i2", p_base_rev: null, p_data: null, p_deleted: true }, asA);
    assert.deepEqual(again.json, { status: "ok", rev: r4 });
  });
  await check("an edit against a tombstone is a conflict, then can revive it", async () => {
    const c = await rpc("push_item", { p_id: "i2", p_base_rev: r2, p_data: { name: "two again" }, p_deleted: false }, asA);
    assert.equal(c.json?.status, "conflict", brief(c));
    assert.equal(c.json.deleted, true);
    const v = await rpc("push_item", { p_id: "i2", p_base_rev: r4, p_data: { name: "two again" }, p_deleted: false }, asA);
    assert.equal(v.json?.status, "ok", brief(v));
  });
  await check("usage reports live rows and the budgets", async () => {
    const u = await rpc("vault_usage", {}, asA);
    assert.equal(u.json?.items, 2, brief(u));
    assert.equal(u.json.photos, 0);
    assert.equal(u.json.photo_bytes, 0);
    assert.ok(u.json.photo_budget > 0 && u.json.max_items > 0);
  });
  let r5;
  await check("direct insert that bypasses the RPC still gets a rev and the caller as owner", async () => {
    const d = await req("/rest/v1/vault_items", {
      method: "POST",
      ...asA,
      headers: { prefer: "return=representation" },
      body: { id: "i3", data: { name: "direct" }, rev: 1 },
    });
    assert.equal(d.status, 201, brief(d));
    r5 = d.json[0].rev;
    assert.ok(r5 > r4, "server must assign the rev, ignoring the client's");
    assert.equal(d.json[0].owner, A.id);
  });
  await check("owner cannot move a row to another account", async () => {
    const p = await req("/rest/v1/vault_items?id=eq.i3", {
      method: "PATCH",
      ...asA,
      headers: { prefer: "return=representation" },
      body: { owner: B.id },
    });
    assert.ok(!p.ok || p.json?.[0]?.owner === A.id, brief(p));
    refused(
      await req("/rest/v1/vault_items", { method: "POST", ...asA, body: { id: "i4", owner: B.id, data: {} } }),
      [403],
      "insert for another owner",
    );
    assert.deepEqual((await items(asB)).json, []);
  });
  await check("nobody can hard-delete rows through REST", async () => {
    refused(await req("/rest/v1/vault_items?id=eq.i3", { method: "DELETE", ...asA }), [401, 403], "owner delete");
    refused(await req("/rest/v1/vault_items?id=eq.i3", { method: "DELETE", ...asB }), [401, 403], "stranger delete");
    refused(await req("/rest/v1/vault_items?id=eq.i3", { method: "DELETE", ...admin }), [401, 403], "secret key delete");
    refused(await req("/rest/v1/vault_photos?id=eq.x", { method: "DELETE", ...asA }), [401, 403], "owner photo delete");
    const still = await items(admin, "select=id&id=eq.i3");
    assert.equal(still.json?.length, 1, "row vanished");
  });
  await check("the private schema is not reachable through the API", async () => {
    refused(await req("/rest/v1/owner?select=*", asA), null, "private.owner");
    refused(await req("/rest/v1/limits?select=*", { ...asA, headers: { "accept-profile": "private" } }), null, "private.limits");
    refused(await rpc("is_owner", {}, asA), null, "private.is_owner as rpc");
  });

  // --- owner: photos and storage -------------------------------------------------
  const photoA = jpeg(4096, 7);
  const shaA = sha256(photoA);
  let pRev;
  await check("upload without a registered photo row is refused", async () => {
    refused(await upload(asA, pathA("pa"), photoA), [400, 403], "unregistered upload");
  });
  await check("owner registers a photo", async () => {
    // Declared size is deliberately wrong: mark_photo_uploaded must correct it.
    const p = await rpc("push_photo", { p_id: "pa", p_bytes: photoA.length + 7, p_sha256: shaA, p_deleted: false }, asA);
    assert.equal(p.json?.status, "ok", brief(p));
    assert.equal(p.json.uploaded, false);
    pRev = p.json.rev;
    const m = await rpc("mark_photo_uploaded", { p_id: "pa" }, asA);
    assert.deepEqual(m.json, { status: "missing" });
  });
  await check("upload for a registered photo succeeds", async () => {
    const u = await upload(asA, pathA("pa"), photoA);
    assert.ok(u.ok, brief(u));
  });
  await check("a second upload, upsert or overwrite of the same object is refused", async () => {
    const other = jpeg(4096, 9);
    refused(await upload(asA, pathA("pa"), other), [400, 403, 409], "second upload");
    refused(await upload(asA, pathA("pa"), other, { upsert: true }), [400, 403, 409], "upsert");
    refused(await upload(asA, pathA("pa"), other, { method: "PUT" }), [400, 403, 404, 409], "overwrite");
    const d = await download(asA, pathA("pa"));
    assert.equal(sha256(d.buf), shaA, "object content changed");
  });
  await check("mark_photo_uploaded records the real object size", async () => {
    const m = await rpc("mark_photo_uploaded", { p_id: "pa" }, asA);
    assert.equal(m.json?.status, "ok", brief(m));
    assert.equal(m.json.bytes, photoA.length);
    assert.ok(m.json.rev > pRev);
    const row = await req("/rest/v1/vault_photos?select=bytes,uploaded,sha256&id=eq.pa", asA);
    assert.deepEqual(row.json, [{ bytes: photoA.length, uploaded: true, sha256: shaA }]);
    const again = await rpc("push_photo", { p_id: "pa", p_bytes: photoA.length, p_sha256: shaA, p_deleted: false }, asA);
    assert.equal(again.json?.rev, m.json.rev, "re-registering must not write");
    assert.equal(again.json.uploaded, true);
    assert.equal((await rpc("mark_photo_uploaded", { p_id: "nope" }, asA)).json?.status, "missing");
  });
  await check("oversize, non-JPEG and misnamed uploads are refused", async () => {
    const p = await rpc("push_photo", { p_id: "pb", p_bytes: 999, p_sha256: sha256("pb"), p_deleted: false }, asA);
    assert.equal(p.json?.status, "ok", brief(p));
    refused(await upload(asA, pathA("pb"), jpeg(2048, 1), { type: "image/png" }), [400, 415, 422], "png content type");
    refused(await upload(asA, pathA("pb"), jpeg(3145728 + 1, 1)), [400, 413], "over 3 MiB");
    refused(await upload(asA, pathA("pb", "png"), jpeg(2048, 1)), [400, 403, 415], "wrong extension");
    refused(await upload(asA, `${A.id}/nested/pb.jpg`, jpeg(2048, 1)), [400, 403], "nested path");
    refused(await download(asA, pathA("pb")), [400, 404], "nothing should have been stored");
  });
  await check("owner lists and downloads their own object", async () => {
    const l = await req("/storage/v1/object/list/vault", { method: "POST", ...asA, body: { prefix: A.id, limit: 100 } });
    assert.deepEqual(l.json?.map((x) => x.name), ["pa.jpg"], brief(l));
    const d = await download(asA, pathA("pa"));
    assert.ok(d.ok && sha256(d.buf) === shaA, "download mismatch");
  });

  // --- no session: publishable key only ----------------------------------------
  for (const [label, who] of anonStyles) {
    await check("no session (" + label + "): tables are closed", async () => {
      const rows = {
        vault_items: { id: "z", data: {} },
        vault_photos: { id: "z", bytes: 10, sha256: sha256("z") },
      };
      for (const [t, row] of Object.entries(rows)) {
        refused(await req(`/rest/v1/${t}?select=*`, who), [401, 403], t + " select");
        refused(await req(`/rest/v1/${t}`, { method: "POST", ...who, body: row }), [401, 403], t + " insert");
        refused(await req(`/rest/v1/${t}?id=not.is.null`, { method: "PATCH", ...who, body: { deleted: true } }), [401, 403], t + " update");
        refused(await req(`/rest/v1/${t}?id=not.is.null`, { method: "DELETE", ...who }), [401, 403], t + " delete");
      }
    });
    await check("no session (" + label + "): every RPC is closed", async () => {
      const calls = {
        push_item: { p_id: "z", p_base_rev: null, p_data: {}, p_deleted: false },
        push_photo: { p_id: "z", p_bytes: 10, p_sha256: sha256("z"), p_deleted: false },
        mark_photo_uploaded: { p_id: "pa" },
        vault_usage: {},
        admin_set_owner: { p_uid: B.id },
        admin_get_owner: {},
      };
      for (const [fn, args] of Object.entries(calls)) refused(await rpc(fn, args, who), [401, 403, 404], fn);
    });
    await check("no session (" + label + "): storage is closed", async () => {
      const l = await req("/storage/v1/object/list/vault", { method: "POST", ...who, body: { prefix: A.id, limit: 100 } });
      assert.ok(!l.ok || (Array.isArray(l.json) && l.json.length === 0), "list leaked: " + brief(l));
      refused(await download(who, pathA("pa")), [400, 401, 403, 404], "download");
      refused(await req("/storage/v1/object/public/vault/" + pathA("pa"), { key: "", bearer: null }), [400, 401, 403, 404], "public url");
      refused(await req("/storage/v1/object/sign/vault/" + pathA("pa"), { method: "POST", ...who, body: { expiresIn: 60 } }), [400, 401, 403, 404], "signed url");
      refused(await upload(who, pathA("pb"), jpeg(2048, 2)), [400, 401, 403], "upload");
      refused(await req("/storage/v1/object/vault/" + pathA("pa"), { method: "DELETE", ...who }), [400, 401, 403, 404], "delete");
    });
  }
  await check("a request with no key at all is refused", async () => {
    refused(await req("/rest/v1/vault_items?select=*", { key: "", bearer: null }), [401, 403], "no apikey");
  });

  // --- signed-in stranger --------------------------------------------------------
  await check("stranger sees none of the owner's rows", async () => {
    assert.deepEqual((await items(asB)).json, []);
    assert.deepEqual((await req("/rest/v1/vault_photos?select=*", asB)).json, []);
  });
  await check("stranger: every RPC is refused", async () => {
    refused(await rpc("push_item", { p_id: "b1", p_base_rev: null, p_data: {}, p_deleted: false }, asB), [403], "push_item");
    refused(await rpc("push_item", { p_id: "i1", p_base_rev: r3, p_data: { hacked: true }, p_deleted: false }, asB), [403], "push_item on owner's id");
    refused(await rpc("push_photo", { p_id: "b1", p_bytes: 10, p_sha256: sha256("b"), p_deleted: false }, asB), [403], "push_photo");
    refused(await rpc("push_photo", { p_id: "pa", p_bytes: null, p_sha256: null, p_deleted: true }, asB), [403], "push_photo tombstone");
    refused(await rpc("mark_photo_uploaded", { p_id: "pa" }, asB), [403], "mark_photo_uploaded");
    refused(await rpc("vault_usage", {}, asB), [403], "vault_usage");
  });
  await check("stranger: direct writes are refused or touch nothing", async () => {
    refused(await req("/rest/v1/vault_items", { method: "POST", ...asB, body: { id: "b1", data: {} } }), [403], "own-row insert");
    refused(await req("/rest/v1/vault_items", { method: "POST", ...asB, body: { id: "b2", owner: A.id, data: {} } }), [403], "insert as owner");
    refused(await req("/rest/v1/vault_photos", { method: "POST", ...asB, body: { id: "b1", bytes: 10, sha256: sha256("b") } }), [403], "photo insert");
    const p = await req("/rest/v1/vault_items?id=eq.i1", {
      method: "PATCH",
      ...asB,
      headers: { prefer: "return=representation" },
      body: { data: { hacked: true } },
    });
    assert.ok(!p.ok || (Array.isArray(p.json) && p.json.length === 0), "patch touched rows: " + brief(p));
    const row = await items(asA, "select=rev,data&id=eq.i1");
    assert.deepEqual(row.json, [{ rev: r3, data: { name: "one!" } }]);
  });
  await check("stranger: storage is closed in both folders", async () => {
    refused(await upload(asB, `${B.id}/b1.jpg`, jpeg(2048, 3)), [400, 403], "upload to own folder");
    // pb is registered and live for the owner, and still must not accept a stranger's bytes.
    refused(await upload(asB, pathA("pb"), jpeg(2048, 3)), [400, 403], "upload into owner's folder");
    refused(await download(asB, pathA("pa")), [400, 403, 404], "download");
    refused(await req("/storage/v1/object/sign/vault/" + pathA("pa"), { method: "POST", ...asB, body: { expiresIn: 60 } }), [400, 403, 404], "signed url");
    const l = await req("/storage/v1/object/list/vault", { method: "POST", ...asB, body: { prefix: A.id, limit: 100 } });
    assert.ok(!l.ok || (Array.isArray(l.json) && l.json.length === 0), "list leaked: " + brief(l));
    await req("/storage/v1/object/vault/" + pathA("pa"), { method: "DELETE", ...asB });
    await req("/storage/v1/object/vault", { method: "DELETE", ...asB, body: { prefixes: [pathA("pa")] } });
    const d = await download(asA, pathA("pa"));
    assert.ok(d.ok && sha256(d.buf) === shaA, "stranger deleted or changed the owner's object");
    refused(await download(asA, pathA("pb")), [400, 404], "stranger's bytes were stored");
  });
  await check("admin_set_owner and admin_get_owner are refused for owner and stranger", async () => {
    for (const who of [asA, asB]) {
      refused(await rpc("admin_set_owner", { p_uid: B.id }, who), [401, 403, 404], "admin_set_owner");
      refused(await rpc("admin_set_owner", { p_uid: null }, who), [401, 403, 404], "admin_set_owner(null)");
      refused(await rpc("admin_get_owner", {}, who), [401, 403, 404], "admin_get_owner");
    }
    assert.equal((await rpc("admin_get_owner", {}, admin)).json, A.id, "owner changed");
  });

  // --- budgets ---------------------------------------------------------------------
  const budgetCases = [
    "budget: items",
    "budget: item_size",
    "budget: photo_size",
    "budget: photo_bytes",
    "direct insert over budget hits the VB001 backstop",
  ];
  if (!sql) for (const n of budgetCases) skip(n, "needs psql and SUPABASE_DB_URL");
  else {
    savedLimits = sql("select photo_bytes, max_items, max_item_bytes, max_photo_bytes from private.limits");
    const [pb, mi, mib, mpb] = savedLimits.split("|").map(Number);
    const limits = (o) =>
      sql(
        "update private.limits set " +
          Object.entries({ photo_bytes: pb, max_items: mi, max_item_bytes: mib, max_photo_bytes: mpb, ...o })
            .map(([k, v]) => `${k} = ${Number(v)}`)
            .join(", "),
      );
    const backstop = async (table, body, reason) => {
      const d = await req("/rest/v1/" + table, { method: "POST", ...asA, body });
      refused(d, [400], "direct " + table + " insert");
      assert.equal(d.json?.code, "VB001", brief(d));
      assert.match(d.json.message, new RegExp("vault budget exceeded: " + reason + "$"));
    };
    const direct = [];
    try {
      await check(budgetCases[0], async () => {
        const live = (await rpc("vault_usage", {}, asA)).json.items;
        limits({ max_items: live });
        const o = await rpc("push_item", { p_id: "i5", p_base_rev: null, p_data: { name: "five" }, p_deleted: false }, asA);
        assert.deepEqual(o.json, { status: "over_budget", reason: "items" });
        direct.push(() => backstop("vault_items", { id: "i5", data: { name: "five" } }, "items"));
        await direct.at(-1)();
        // i3's rev moved when the owner-change attempt above rewrote the row.
        const cur = (await items(asA, "select=rev&id=eq.i3")).json[0].rev;
        assert.ok(cur > r5, "an update, even a no-op one, must take a new rev");
        const t = await rpc("push_item", { p_id: "i3", p_base_rev: cur, p_data: null, p_deleted: true }, asA);
        assert.equal(t.json?.status, "ok", "tombstoning must work at the limit: " + brief(t));
        const again = await rpc("push_item", { p_id: "i5", p_base_rev: null, p_data: { name: "five" }, p_deleted: false }, asA);
        assert.equal(again.json?.status, "ok", "room should be free after tombstoning: " + brief(again));
        limits({});
      });
      await check(budgetCases[1], async () => {
        limits({ max_item_bytes: 64 });
        const big = { name: "x".repeat(200) };
        const o = await rpc("push_item", { p_id: "i6", p_base_rev: null, p_data: big, p_deleted: false }, asA);
        assert.deepEqual(o.json, { status: "over_budget", reason: "item_size" });
        await backstop("vault_items", { id: "i6", data: big }, "item_size");
        const small = await rpc("push_item", { p_id: "i6", p_base_rev: null, p_data: { n: 1 }, p_deleted: false }, asA);
        assert.equal(small.json?.status, "ok", brief(small));
        limits({});
      });
      await check(budgetCases[2], async () => {
        limits({ max_photo_bytes: 1000 });
        const o = await rpc("push_photo", { p_id: "pc", p_bytes: 1001, p_sha256: sha256("pc"), p_deleted: false }, asA);
        assert.deepEqual(o.json, { status: "over_budget", reason: "photo_size" });
        await backstop("vault_photos", { id: "pc", bytes: 1001, sha256: sha256("pc") }, "photo_size");
        limits({});
      });
      await check(budgetCases[3], async () => {
        const used = (await rpc("vault_usage", {}, asA)).json.photo_bytes;
        assert.equal(used, photoA.length + 999, "expected pa (real size) plus pb (declared)");
        limits({ photo_bytes: used + 100 });
        const o = await rpc("push_photo", { p_id: "pc", p_bytes: 500, p_sha256: sha256("pc"), p_deleted: false }, asA);
        assert.deepEqual(o.json, { status: "over_budget", reason: "photo_bytes" });
        await backstop("vault_photos", { id: "pc", bytes: 500, sha256: sha256("pc") }, "photo_bytes");
        const t = await rpc("push_photo", { p_id: "pb", p_bytes: null, p_sha256: null, p_deleted: true }, asA);
        assert.equal(t.json?.status, "ok", "tombstoning must work at the limit: " + brief(t));
        const again = await rpc("push_photo", { p_id: "pc", p_bytes: 500, p_sha256: sha256("pc"), p_deleted: false }, asA);
        assert.equal(again.json?.status, "ok", "room should be free after tombstoning: " + brief(again));
        limits({});
      });
      await check(budgetCases[4], async () => {
        assert.equal(direct.length, 1, "the items case did not run");
        const live = (await rpc("vault_usage", {}, asA)).json.items;
        limits({ max_items: live });
        await backstop("vault_items", { id: "i7", data: { name: "seven" } }, "items");
        limits({});
        const ok = await req("/rest/v1/vault_items", {
          method: "POST",
          ...asA,
          headers: { prefer: "return=representation" },
          body: { id: "i7", data: { name: "seven" } },
        });
        assert.equal(ok.status, 201, "direct insert should pass once under budget: " + brief(ok));
      });
    } finally {
      try {
        limits({});
        savedLimits = null;
      } catch {}
    }
  }

  // --- races -----------------------------------------------------------------------
  await check("concurrent pushes: distinct ids all land with distinct revs; one id has exactly one winner", async () => {
    const many = await Promise.all(
      Array.from({ length: 12 }, (_, k) =>
        rpc("push_item", { p_id: "c" + k, p_base_rev: null, p_data: { k }, p_deleted: false }, asA),
      ),
    );
    assert.ok(many.every((r) => r.json?.status === "ok"), "a concurrent push was lost: " + brief(many.find((r) => r.json?.status !== "ok") || many[0]));
    assert.equal(new Set(many.map((r) => r.json.rev)).size, 12, "revs collided");
    const race = await Promise.all(
      Array.from({ length: 8 }, (_, k) =>
        rpc("push_item", { p_id: "race", p_base_rev: null, p_data: { k }, p_deleted: false }, asA),
      ),
    );
    const won = race.filter((r) => r.json?.status === "ok");
    const lost = race.filter((r) => r.json?.status === "conflict");
    assert.equal(won.length, 1, "expected one winner, got " + won.length);
    assert.equal(lost.length, 7, "every loser must be told it conflicted");
    const stored = (await items(asA, "select=rev,data&id=eq.race")).json[0];
    assert.equal(stored.rev, won[0].json.rev);
    assert.ok(lost.every((r) => r.json.rev === stored.rev && r.json.data.k === stored.data.k), "losers must see the winner's row");
  });

  // --- owner: delete, tombstone, revive ---------------------------------------------
  await check("owner deletes their own object, then the photo is tombstoned and closed to uploads", async () => {
    const del = await req("/storage/v1/object/vault/" + pathA("pa"), { method: "DELETE", ...asA });
    assert.ok(del.ok, brief(del));
    refused(await download(asA, pathA("pa")), [400, 404], "download after delete");
    const t = await rpc("push_photo", { p_id: "pa", p_bytes: null, p_sha256: null, p_deleted: true }, asA);
    assert.equal(t.json?.status, "ok", brief(t));
    assert.equal(t.json.uploaded, false);
    refused(await upload(asA, pathA("pa"), photoA), [400, 403], "upload to a tombstoned photo");
    const v = await rpc("push_photo", { p_id: "pa", p_bytes: photoA.length, p_sha256: shaA, p_deleted: false }, asA);
    assert.equal(v.json?.status, "ok", brief(v));
    assert.equal(v.json.uploaded, false);
    assert.ok(v.json.rev > t.json.rev);
  });

  // --- tokens ------------------------------------------------------------------------
  await check("garbage and tampered tokens get 401 from the Data API", async () => {
    const [h, p, s] = sa.token.split(".");
    const claims = JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
    const forged = [
      "not.a.jwt",
      [h, p, s.slice(0, -6) + (s.endsWith("AAAAAA") ? "BBBBBB" : "AAAAAA")].join("."),
      [h, b64u(JSON.stringify({ ...claims, sub: B.id })), s].join("."),
      [h, b64u(JSON.stringify({ ...claims, role: "service_role" })), s].join("."),
      [b64u(JSON.stringify({ alg: "none", typ: "JWT" })), b64u(JSON.stringify({ ...claims, role: "service_role" })), ""].join("."),
    ];
    for (const t of forged) {
      const r = await req("/rest/v1/vault_items?select=id", { bearer: t });
      assert.equal(r.status, 401, "forged token: " + brief(r));
      const w = await rpc("push_item", { p_id: "f1", p_base_rev: null, p_data: {}, p_deleted: false }, { bearer: t });
      assert.equal(w.status, 401, "forged token write: " + brief(w));
      refused(await download({ bearer: t }, pathA("pa")), [400, 401, 403, 404], "forged token storage");
    }
    const hs = (payload, secret) => {
      const head = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
      const body = b64u(JSON.stringify(payload));
      return head + "." + body + "." + createHmac("sha256", secret).update(head + "." + body).digest("base64url");
    };
    const now = Math.floor(Date.now() / 1000);
    const wrong = hs({ role: "authenticated", sub: A.id, aud: "authenticated", iat: now, exp: now + 300 }, randomBytes(32));
    assert.equal((await req("/rest/v1/vault_items?select=id", { bearer: wrong })).status, 401, "token signed with a made-up secret");
  });
  const hsSecretUsable = async () => {
    if (!JWT_SECRET) return null;
    const mk = (exp) => {
      const head = b64u(JSON.stringify({ alg: "HS256", typ: "JWT" }));
      const now = Math.floor(Date.now() / 1000);
      const body = b64u(JSON.stringify({ role: "authenticated", sub: A.id, aud: "authenticated", iat: now - 7200, exp: now + exp }));
      return head + "." + body + "." + createHmac("sha256", JWT_SECRET).update(head + "." + body).digest("base64url");
    };
    const control = await req("/rest/v1/vault_items?select=id", { bearer: mk(300) });
    return control.ok ? mk : null;
  };
  const mint = await hsSecretUsable();
  if (!mint) skip("expired token gets 401", "no shared JWT secret for this target, so an expired token cannot be minted");
  else
    await check("expired token gets 401", async () => {
      const r = await req("/rest/v1/vault_items?select=id", { bearer: mint(-3600) });
      assert.equal(r.status, 401, brief(r));
      const w = await rpc("push_item", { p_id: "e1", p_base_rev: null, p_data: {}, p_deleted: false }, { bearer: mint(-3600) });
      assert.equal(w.status, 401, brief(w));
      refused(await download({ bearer: mint(-3600) }, pathA("pa")), [400, 401, 403], "expired token storage");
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
  if (savedLimits && sql) {
    await step("restore limits", async () => {
      const [pb, mi, mib, mpb] = savedLimits.split("|").map(Number);
      sql(`update private.limits set photo_bytes = ${pb}, max_items = ${mi}, max_item_bytes = ${mib}, max_photo_bytes = ${mpb}`);
    });
  }
  if (objects.size)
    await step("remove objects", async () => {
      await req("/storage/v1/object/vault", { method: "DELETE", ...admin, body: { prefixes: [...objects] } });
    });
  for (const u of users)
    await step("delete user", async () => {
      const r = await req("/auth/v1/admin/users/" + u.id, { method: "DELETE", ...admin });
      assert.ok(r.ok || r.status === 404, brief(r));
    });
  if (ownerTouched)
    await step("restore owner", async () => {
      const r = await rpc("admin_set_owner", { p_uid: previousOwner }, admin);
      assert.ok(r.ok, brief(r));
    });
  await check("target left as found: no test users, rows or objects, owner restored", async () => {
    assert.deepEqual(problems, []);
    assert.equal((await rpc("admin_get_owner", {}, admin)).json ?? null, previousOwner);
    if (users.length) {
      const ids = users.map((u) => u.id).join(",");
      assert.deepEqual((await req(`/rest/v1/vault_items?select=id&owner=in.(${ids})`, admin)).json, []);
      assert.deepEqual((await req(`/rest/v1/vault_photos?select=id&owner=in.(${ids})`, admin)).json, []);
      for (const u of users) {
        const l = await req("/storage/v1/object/list/vault", { method: "POST", ...admin, body: { prefix: u.id, limit: 100 } });
        assert.deepEqual(l.json, [], "objects left behind");
        refused(await req("/auth/v1/admin/users/" + u.id, admin), [404], "user still exists");
      }
    }
    if (sql) assert.equal(sql("select photo_bytes, max_items, max_item_bytes, max_photo_bytes from private.limits"), sql("select 838860800, 5000, 32768, 3145728").trim(), "limits differ from the defaults");
  });
}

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
