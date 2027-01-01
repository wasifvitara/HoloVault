// Cloud sync, end to end: two browser profiles act as two phones against the
// LOCAL Docker Supabase stack.
//   npx supabase start && npx supabase db reset && node test/sync.mjs [filter]
// Key values, passwords and tokens are never printed.
import { chromium } from "playwright";
import { createServer } from "vite";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const PORT = 4186;
const home = "http://127.0.0.1:" + PORT;
const PASS = "correct horse battery staple";
const only = process.argv[2];

// ---- Local stack ---------------------------------------------------------------
const raw = execFileSync("npx", ["--no-install", "supabase", "status", "-o", "json"], {
  stdio: ["ignore", "pipe", "ignore"],
  encoding: "utf8",
});
const st = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
const API = st.API_URL.replace("localhost", "127.0.0.1").replace(/\/+$/, "");
assert.match(API, /^http:\/\/127\.0\.0\.1:\d+$/, "local stack only");
const PUB = st.PUBLISHABLE_KEY || st.ANON_KEY;
const SECRET = st.SECRET_KEY || st.SERVICE_ROLE_KEY;
const pg = new URL(st.DB_URL);
assert(["127.0.0.1", "localhost"].includes(pg.hostname), "local database only");
const sql = (text) =>
  execFileSync("psql", ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-c", text], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: {
      ...process.env,
      PGHOST: pg.hostname,
      PGPORT: pg.port,
      PGUSER: decodeURIComponent(pg.username),
      PGPASSWORD: decodeURIComponent(pg.password),
      PGDATABASE: pg.pathname.slice(1),
    },
  }).trim();
async function admin(path, method = "GET", body) {
  const res = await fetch(API + path, {
    method,
    headers: { apikey: SECRET, authorization: "Bearer " + SECRET, "content-type": "application/json" },
    body: body && JSON.stringify(body),
  });
  const buf = Buffer.from(await res.arrayBuffer());
  assert(res.ok, "admin request failed: HTTP " + res.status + " " + path.split("?")[0].slice(0, 40));
  try {
    return JSON.parse(buf.toString());
  } catch {
    return buf;
  }
}
const users = [];
async function person(letter) {
  const u = { email: `hv-sync-${randomBytes(4).toString("hex")}-${letter}@example.com`, password: randomBytes(24).toString("base64url") };
  u.id = (await admin("/auth/v1/admin/users", "POST", { ...u, email_confirm: true })).id;
  users.push(u);
  return u;
}
async function session(u) {
  const res = await fetch(API + "/auth/v1/token?grant_type=password", {
    method: "POST",
    headers: { apikey: PUB, "content-type": "application/json" },
    body: JSON.stringify({ email: u.email, password: u.password }),
  });
  const s = await res.json();
  assert(res.ok, "sign-in failed: HTTP " + res.status);
  return { access_token: s.access_token, refresh_token: s.refresh_token, expires_at: Date.now() + 3600000, user: { id: u.id, email: u.email } };
}
const objects = (uid) =>
  sql(`select name from storage.objects where bucket_id='vault' and name like '${uid}/%'`).split("\n").filter(Boolean);
async function emptyFolder(uid) {
  for (let names; (names = objects(uid)).length; )
    await admin("/storage/v1/object/vault", "DELETE", { prefixes: names.slice(0, 100) });
}
async function wipeCloud() {
  await emptyFolder(owner.id);
  for (const t of ["vault_items", "vault_photos", "vault_meta"])
    sql(`delete from public.${t} where owner='${owner.id}'`);
}
const cloudCounts = () => ({
  items: +sql("select count(*) from vault_items where not deleted"),
  rows: +sql("select count(*) from vault_items"),
  photos: +sql("select count(*) from vault_photos where not deleted and uploaded"),
  live: +sql("select count(*) from vault_photos where not deleted"),
  objects: objects(owner.id).length,
});
const counts = (items, rows, photos) => ({ items, rows, photos, live: photos, objects: photos });

// ---- Phones ----------------------------------------------------------------------
process.env.HOLO_CLOUD_URL = API;
process.env.HOLO_CLOUD_KEY = PUB;
// Passes over .local/cloud.json, which names a real project.
process.env.HOLO_CLOUD = "env";
const server = await createServer({
  server: { host: "127.0.0.1", port: PORT, strictPort: true },
  logLevel: "error",
});
// The build must be the local stack's and nothing else.
assert.equal(JSON.parse(server.config.define.__CLOUD__)?.url, API, "refusing to run: this checkout is configured for another cloud");
await server.listen();
const browser = await chromium.launch({
  channel: "chrome",
  headless: true,
  args: ["--enable-precise-memory-info", "--js-flags=--expose-gc"],
});

let owner, stranger, shared;
const open = new Set();
async function phone(path = "/test/harness.html") {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  open.add(ctx);
  const p = await ctx.newPage();
  const seen = [],
    said = [];
  p.on("request", (r) => seen.push(r.method() + " " + r.url()));
  p.on("pageerror", (e) => console.log("  page error:", String(e).slice(0, 300)));
  p.on("console", (m) => m.type() === "error" && /Sync/.test(m.text()) && console.log("  page:", m.text().slice(0, 200)));
  p.on("console", (m) => said.push(m.text()));
  await p.goto(home + path);
  const f = new Proxy(
    { ctx, p, seen, said, cloudCalls: () => seen.filter((u) => u.includes(API) && !u.startsWith("OPTIONS")) },
    {
      get: (t, name) =>
        name in t || name === "then"
          ? t[name]
          : (...args) =>
              p.evaluate(async ({ name, args }) => (await import("/test/sync-page.js"))[name](...args), { name, args }),
    },
  );
  return f;
}
// A phone signed in and syncing. The first one in creates the cloud vault.
async function synced(pass = PASS) {
  const f = await phone();
  await f.adoptSession(shared);
  const j = await f.join(pass);
  assert(j.ok, "join: " + j.code + " " + j.message);
  settled(await f.enable());
  return f;
}
function settled(s) {
  assert.deepEqual([s.state, s.reason, s.limits, s.queued], ["idle", null, [], 0]);
}
const go = async (...phones) => {
  for (const f of phones) settled(await f.syncNow());
};
async function agree(a, b) {
  const [x, y] = [await a.vault(), await b.vault()];
  assert.deepEqual(x, y);
  if (JSON.stringify(x).includes("null")) {
    const story = [];
    for (const i of Object.values(x.items))
      for (const [n, k] of i.photoIds.entries())
        if (!i.shots[n])
          story.push([i.name, sql(`select concat_ws(' ', 'uploaded', uploaded, 'deleted', deleted) from vault_photos where id='${k}'`) || "never registered"]);
    const [la, lb] = [await a.log(), await b.log()];
    assert.fail("a photo is missing: " + JSON.stringify({ story, a: la.map((l) => l.text), b: lb.map((l) => l.text) }));
  }
  return x;
}
async function until(f, good) {
  let s;
  for (let i = 0; i < 400; i++) {
    if (good((s = await f.status()))) return s;
    await f.p.waitForTimeout(25);
  }
  assert.fail("still " + JSON.stringify(s));
}
// Deleted photos leave the cloud at once instead of after 30 days.
const purge = async (...phones) => {
  for (const f of phones) await f.tune({ linger: 0 });
};
const where = (k) => `where owner='${owner.id}' and id='${k}'`;
const sealed = (k) => sql(`select data from vault_items ${where(k)}`);
const putRow = (k, d, deleted = false) =>
  sql(`update vault_items set data='${typeof d === "string" ? d : JSON.stringify(d)}', deleted=${deleted}, rev=nextval('private.rev') ${where(k)}`);
const codes = async (f) => (await f.log()).map((l) => l.code);
const names = (v) => Object.values(v.items).map((i) => i.name).sort();

let passed = 0,
  failed = 0;
// A fault in a request handler belongs to no test, so it is reported by itself.
process.on("unhandledRejection", (e) => {
  failed++;
  console.log("  FAIL outside a test\n   ", String(e?.stack || e).slice(0, 1500));
});
async function test(name, run) {
  if (only && !name.includes(only)) return;
  try {
    await wipeCloud();
    await run();
    passed++;
    console.log("  ok", name);
  } catch (e) {
    failed++;
    console.log("  FAIL", name, "\n   ", String(e?.stack || e).replace(/eyJ[\w-]+\.[\w-]+\.[\w-]*|sb_\w+_[\w-]+/g, "<key>").slice(0, 1500));
  } finally {
    for (const c of open) await c.close();
    open.clear();
  }
}
// Replies need these, or the browser reports any status as a network failure.
const reply = (status, body = {}, headers = {}) => ({
  status,
  headers: { "access-control-allow-origin": "*", "access-control-expose-headers": "*", ...headers },
  contentType: "application/json",
  body: JSON.stringify(body),
});
const isCall = (r, name) => r.method() !== "OPTIONS" && r.url().includes(name);
const LIMITS = "photo_bytes=838860800, max_items=5000, max_item_bytes=49152, max_tombstone_bytes=1024, max_photo_bytes=3145728, max_rows=20000";

try {
  assert.equal(sql("select count(*) from private.owner"), "0", "an owner is already registered on this stack");
  owner = await person("a");
  stranger = await person("b");
  await admin("/rest/v1/rpc/admin_set_owner", "POST", { p_uid: owner.id });
  shared = await session(owner);
  // Warm Vite's dependency cache, which reloads the first page.
  const w = await phone();
  for (let i = 0; i < 6; i++)
    if (await w.vault().then(() => true, () => false)) break;
    else await new Promise((r) => setTimeout(r, 800));

  await test("never enabled: no cloud request and no sync code", async () => {
    const f = await phone("/");
    const click = (s) => f.p.getByText(s, { exact: true }).first().click();
    f.p.on("dialog", (d) => d.accept());
    await click("Scan");
    await click("Enter manually");
    await f.p.getByLabel("Name", { exact: true }).fill("Local only");
    await click("Save item");
    await f.p.locator(".sheet").waitFor({ state: "detached" });
    await click("Collection");
    await click("Local only");
    await f.p.getByLabel("Name", { exact: true }).fill("Local edited");
    await click("Save item");
    await f.p.locator(".sheet").waitFor({ state: "detached" });
    await f.p.getByLabel("Settings").click();
    await f.p.getByText("Set up cloud sync").waitFor();
    await f.p.reload();
    await click("Collection");
    await click("Local edited");
    await click("Delete");
    await f.p.locator(".sheet").waitFor({ state: "detached" });
    await f.p.waitForTimeout(4000);
    assert(f.seen.length > 20);
    assert.deepEqual(f.seen.filter((u) => u.includes(API) || /src\/(sync|cloud|synccrypto)\.js/.test(u)), []);
  });

  await test("first enable uploads ciphertext only, second phone joins identically", async () => {
    const a = await phone();
    const c = await a.connect(owner.email, owner.password);
    assert.deepEqual(c.value, { vault: "new", email: owner.email });
    await a.add("SECRETNAME one", 2);
    await a.add("SECRETNAME two", 1, { sales: [{ date: "2026-11-30", amount: 5 }] });
    await a.add("SECRETNAME three");
    const j = await a.join(PASS);
    assert.deepEqual(j.value.preview, {
      items: { phone: 3, cloud: 0, same: 0, different: 0 },
      photos: { phone: 3, cloud: 0, same: 0, different: 0 },
      unreadable: 0,
    });
    assert.equal(cloudCounts().rows, 0, "preview must not upload");
    settled(await a.enable());
    assert.deepEqual(cloudCounts(), counts(3, 3, 3));
    // Every column of every table, as the secret key and the database see it.
    const all = sql("select row_to_json(t) from vault_items t") + sql("select row_to_json(t) from vault_photos t") + sql("select row_to_json(t) from vault_meta t");
    const held = Object.values((await a.vault()).items).flatMap((i) => i.shots);
    for (const word of ["SECRETNAME", "NOTE-MARKER", "photoIds", "JFIF", PASS, ...held])
      assert(!all.includes(word), "plaintext on the server");
    for (const name of objects(owner.id)) {
      const b = await admin("/storage/v1/object/authenticated/vault/" + name);
      assert(b.length > 100 && b[0] + b[1] * 256 !== 0xd8ff);
      assert(!b.toString("latin1").includes("JFIF"));
    }

    const b = await phone();
    assert.equal((await b.connect(owner.email, owner.password)).value.vault, "exists");
    await b.add("Only on B", 1);
    const wrong = await b.join("not the right passphrase");
    assert.deepEqual([wrong.ok, wrong.code], [false, "passphrase"]);
    assert.deepEqual(cloudCounts(), counts(3, 3, 3));
    const good = await b.join(PASS);
    assert.deepEqual(good.value.preview.items, { phone: 1, cloud: 3, same: 0, different: 0 });
    settled(await b.enable());
    await go(a);
    const v = await agree(a, b);
    assert.equal(Object.keys(v.items).length, 4);
    await b.tended();
    assert.equal(await b.thumbs(), 3);
    assert.deepEqual([await codes(a), await codes(b)], [[], []]);
    // Leaving and joining again merges from scratch without duplicates.
    await b.edit(Object.keys(v.items)[0], { notes: "waiting" });
    assert.equal(await b.disconnect(), 1);
    assert.equal((await b.connect(owner.email, owner.password)).value.vault, "exists");
    const again = await b.join(PASS);
    assert.deepEqual(again.value.preview.items, { phone: 0, cloud: 0, same: 3, different: 1 });
    settled(await b.enable());
    await go(a);
    const merged = await agree(a, b);
    assert.equal(Object.keys(merged.items).length, 5);
    assert.equal(await b.queue().then((q) => q.length), 0);
  });

  await test("offline restart keeps the queue; it drains exactly once back online", async () => {
    const a = await synced();
    const keep = await a.add("Keep", 2);
    const gone = await a.add("Gone", 1);
    await go(a);
    await a.ctx.route(API + "/**", (r) => r.abort());
    await a.edit(keep, { notes: "offline edit" });
    const s = await a.syncNow();
    assert.deepEqual([s.state, s.reason, s.tries], ["waiting", "offline", 1]);
    const before = await a.queue();
    await a.p.reload();
    assert.deepEqual(await a.queue(), before);
    await a.drop(gone);
    await a.add("New offline", 1);
    assert.equal((await a.vault()).photos, 3);
    assert.equal((await a.queue()).length, 5);
    await a.ctx.unroute(API + "/**");
    // The Android shell announces a connection with this event.
    await a.start();
    await a.p.evaluate(() => window.dispatchEvent(new Event("online")));
    await a.p.waitForTimeout(300);
    await purge(a);
    await go(a);
    assert.deepEqual(cloudCounts(), counts(2, 3, 3));
    await agree(a, await synced());
  });

  await test("lost responses are retried without duplicates", async () => {
    const a = await synced();
    const id = await a.add("Once", 1);
    for (const name of ["rpc/push_photo", "object/vault/", "rpc/mark_photo_uploaded", "rpc/push_item"]) {
      // After upload trouble the item goes ahead of its photo, so queue it again.
      if (name === "rpc/push_item") await a.edit(id, { notes: "again" });
      let hits = 0;
      const lose = async (r) => {
        if (!isCall(r.request(), name) || hits++) return r.fallback();
        await r.fetch();
        await r.abort();
      };
      await a.ctx.route(API + "/**", lose);
      assert.equal((await a.syncNow()).reason, "offline", name);
      await a.ctx.unroute(API + "/**", lose);
    }
    const rev = sql("select rev from vault_items");
    await go(a);
    assert.equal(sql("select rev from vault_items"), rev, "the retry must not write again");
    assert.deepEqual(cloudCounts(), counts(1, 1, 1));
    assert.equal(String((await a.row(id)).rev), rev);

    // Lost again, then edited before the retry: our own row is not a conflict.
    await a.edit(id, { notes: "second" });
    let hits = 0;
    await a.ctx.route(API + "/**", async (r) => {
      if (!isCall(r.request(), "rpc/push_item") || hits++) return r.fallback();
      await r.fetch();
      await r.abort();
    });
    await a.syncNow();
    await a.edit(id, { notes: "third" });
    await go(a);
    const b = await synced();
    const v = await agree(a, b);
    assert.deepEqual(Object.values(v.items).map((i) => i.notes), ["third"]);
    assert.deepEqual(await codes(a), []);
  });

  await test("a push the server never applied does not make another phone's edit look old", async () => {
    const a = await synced();
    const id = await a.add("Shared");
    await go(a);
    const b = await synced();
    await b.ctx.route(API + "/**", (r) => (isCall(r.request(), "rpc/push_item") ? r.abort() : r.fallback()));
    for (const n of [1, 2, 3]) {
      await b.edit(id, { notes: "b" + n });
      await b.syncNow();
    }
    await a.edit(id, { notes: "a1" });
    await go(a);
    await b.ctx.unroute(API + "/**");
    await go(b, a);
    const v = await agree(a, b);
    assert.deepEqual(Object.values(v.items).map((i) => i.notes).sort(), ["a1", "b3"]);
    assert.deepEqual(await codes(b), ["conflict"]);
  });

  await test("edit on both phones keeps both versions, one for review", async () => {
    const a = await synced();
    const id = await a.add("Original", 2);
    await go(a);
    const b = await synced();
    const opened = await b.get(id);
    await a.edit(id, { name: "From A" });
    await b.edit(id, { name: "From B" });
    await go(a, b, a);
    const v = await agree(a, b);
    assert.deepEqual(names(v), ["From A", "From B (conflict copy)"]);
    assert.equal(v.total, 10, "counted twice");
    const copy = Object.values(v.items).find((i) => i.id !== id);
    assert.deepEqual([copy.auth, copy.conflictOf], ["Needs review", id]);
    assert.deepEqual(copy.shots, v.items[id].shots);
    assert(!copy.photoIds.some((k) => v.items[id].photoIds.includes(k)));
    assert.deepEqual([await codes(a), await codes(b)], [[], ["conflict"]]);
    assert.deepEqual(cloudCounts(), counts(2, 2, 4));
    // An editor open since before the pull must be told.
    assert.equal((await b.staleSave(opened, { name: "late" })).code, "StaleItemError");
    // The same edit on both is not a conflict.
    await a.edit(id, { notes: "same" });
    await b.edit(id, { notes: "same" });
    await go(a, b, a);
    assert.equal(names(await agree(a, b)).length, 2);
  });

  await test("a conflict found only when pushing is settled the same way", async () => {
    const a = await synced();
    const id = await a.add("Race", 1);
    await go(a);
    const b = await synced();
    await b.edit(id, { name: "B wins later" });
    await a.edit(id, { name: "A first" });
    // A's push lands between B's pull and B's push.
    let done = false;
    await b.ctx.route(API + "/**", async (r) => {
      if (!done && isCall(r.request(), "rpc/push_item")) {
        done = true;
        await go(a);
      }
      return r.fallback();
    });
    await b.syncNow();
    await go(b, a);
    assert.deepEqual(names(await agree(a, b)), ["A first", "B wins later (conflict copy)"]);
  });

  await test("deletions: edit wins, both gone, and plain", async () => {
    const a = await synced();
    const [x, y, z] = [await a.add("Edited", 1), await a.add("Both", 1), await a.add("Plain", 2)];
    const w = await a.add("Reverse", 1);
    await go(a);
    const b = await synced();
    await purge(a, b);
    await a.drop(x);
    await a.drop(y);
    await a.drop(z);
    await a.edit(w, { notes: "edited on A" });
    await b.edit(x, { notes: "still wanted" });
    await b.drop(y);
    await b.drop(w);
    await go(a, b, a, b, a);
    const v = await agree(a, b);
    assert.deepEqual(names(v), ["Edited", "Reverse"]);
    assert.equal(v.items[x].notes, "still wanted");
    assert.equal(v.items[w].notes, "edited on A");
    assert.equal(v.photos, 2);
    assert.deepEqual(cloudCounts(), counts(2, 4, 2));
    assert.deepEqual((await codes(b)).sort(), ["both-deleted", "deleted", "kept", "restored"]);
    assert.deepEqual(await codes(a), ["returned"]);
    const said = [...(await a.log()), ...(await b.log())].map((l) => l.text);
    assert(said.includes("“Plain” was deleted on another phone."));
    assert(said.includes("“Edited” had been deleted and was brought back by another phone."));
  });

  await test("photos: add, remove, reorder; an interrupted upload resumes; oversize is set aside", async () => {
    const a = await synced();
    const id = await a.add("Album", 3);
    await go(a);
    const b = await synced();
    await purge(a);
    await a.rephoto(id, [2, 0], 1);
    await go(a, b);
    let v = await agree(a, b);
    assert.equal(v.items[id].shots.length, 3);
    assert.deepEqual(cloudCounts(), counts(1, 1, 3));
    let hits = 0;
    await a.ctx.route(API + "/**", (r) =>
      isCall(r.request(), "object/vault/") && hits++ === 1 ? r.abort() : r.fallback(),
    );
    await a.rephoto(id, [0, 1, 2], 3);
    assert.equal((await a.syncNow()).reason, "offline");
    await a.p.reload();
    await go(a, b);
    v = await agree(a, b);
    assert.equal(v.items[id].shots.length, 6);
    assert.deepEqual(cloudCounts(), counts(1, 1, 6));

    await a.addHuge(id);
    const after = await a.add("After", 1);
    const s = await a.syncNow();
    assert.deepEqual([s.state, s.queued], ["idle", 1]);
    assert.deepEqual(await codes(a), ["photo-size"]);
    await go(b);
    assert((await b.vault()).items[after].shots[0]);
    const calls = a.cloudCalls().length;
    await a.syncNow();
    assert(!a.cloudCalls().slice(calls).some((u) => u.includes("push_photo")), "set aside means not retried");
    assert.deepEqual(await codes(a), ["photo-size"]);
  });

  await test("a photo whose object vanished is sent again; replayed downloads prove nothing", async () => {
    const a = await synced();
    const id = await a.add("Healed", 1);
    await go(a);
    const [name] = objects(owner.id);
    const sealed = await admin("/storage/v1/object/authenticated/vault/" + name);
    await emptyFolder(owner.id);
    // The registry still says uploaded. B finds nothing and corrects it.
    const b = await synced();
    assert.deepEqual((await b.vault()).items[id].shots, [null]);
    assert.equal(cloudCounts().live, 0);
    // Hosted Storage can replay an object it no longer holds. A must still
    // see from the registry that the photo has to be sent.
    const replay = (r) =>
      isCall(r.request(), "object/authenticated/")
        ? r.fulfill({ status: 200, headers: { "access-control-allow-origin": "*" }, body: sealed })
        : r.fallback();
    await a.ctx.route(API + "/**", replay);
    await go(a);
    assert.deepEqual(cloudCounts(), counts(1, 1, 1));
    // The replayed bytes themselves are as good as any others.
    await b.ctx.route(API + "/**", replay);
    await go(b);
    await agree(a, b);
    // Deleting is judged by the server's answers, whatever a download returns.
    await purge(a);
    await a.drop(id);
    await go(a, b);
    assert.deepEqual(cloudCounts(), counts(0, 1, 0));
    assert.equal((await agree(a, b)).photos, 0);
  });

  await test("every download attempt has its own URL, and none is made before the upload is confirmed", async () => {
    const a = await synced();
    const id = await a.add("Fresh", 1);
    // The item arrives without its photo: uploads fail, then items go first.
    await a.ctx.route(API + "/**", (r) =>
      isCall(r.request(), "object/vault/") ? r.abort() : r.fallback(),
    );
    await a.syncNow();
    await a.syncNow();
    assert.equal(cloudCounts().items, 1);
    const b = await synced();
    const gets = () => b.seen.filter((u) => u.startsWith("GET ") && u.includes("/object/authenticated/"));
    await go(b);
    assert.deepEqual(gets(), [], "asked for a photo that is not uploaded");
    await a.ctx.unroute(API + "/**");
    await go(a);
    // Dropped, then refused, then answered: three attempts at one photo. The
    // refusal is retried inside the same run.
    let n = 0;
    await b.ctx.route(API + "/**", (r) => {
      if (!isCall(r.request(), "/object/authenticated/")) return r.fallback();
      n++;
      if (n === 1) return r.abort();
      if (n === 2) return r.fulfill(reply(400, { statusCode: "403", code: "AccessDenied" }));
      return r.fallback();
    });
    assert.equal((await b.syncNow()).reason, "offline");
    await go(b);
    const urls = gets().map((u) => new URL(u.slice(4)));
    assert.equal(urls.length, 3);
    assert.equal(new Set(urls.map((u) => u.pathname)).size, 1);
    assert.equal(new Set(urls.map((u) => u.search)).size, 3);
    assert(urls.every((u) => u.search.length > 20));
    assert((await agree(a, b)).items[id].shots[0]);
    shared = await session(owner);
  });

  await test("an item missing here without a deletion is never deleted from the cloud", async () => {
    const a = await synced();
    const id = await a.add("Vanished");
    await go(a);
    await a.lose(id);
    await go(a);
    assert.equal(cloudCounts().items, 1);
    assert.deepEqual(names(await a.vault()), ["Vanished"]);
    const b = await synced();
    assert.deepEqual(names(await b.vault()), ["Vanished"]);
    // Missing with nothing queued, and the cloud's version moves on.
    await a.vanish(id);
    await b.edit(id, { notes: "from B" });
    await go(b, a);
    await agree(a, b);
    // Missing after a push of ours whose answer was lost.
    let hits = 0;
    const lose = async (r) => {
      if (!isCall(r.request(), "rpc/push_item") || hits++) return r.fallback();
      await r.fetch();
      await r.abort();
    };
    await a.ctx.route(API + "/**", lose);
    await a.edit(id, { notes: "sent, unanswered" });
    assert.equal((await a.syncNow()).reason, "offline");
    await a.vanish(id);
    await go(a, b);
    assert.equal((await agree(a, b)).items[id].notes, "sent, unanswered");
    assert.deepEqual(await codes(a), ["back", "back", "back"]);
    assert.equal(sql("select count(*) from vault_items where deleted"), "0");
  });

  await test("tampering and rollback are refused, logged and healed", async () => {
    const a = await synced();
    const id = await a.add("Target", 1);
    const other = await a.add("Other");
    await go(a);
    const where = (k) => `where owner='${owner.id}' and id='${k}'`;
    const data = (k) => sql(`select data from vault_items ${where(k)}`);
    const put = (k, d) => sql(`update vault_items set data='${d}', rev=nextval('private.rev') ${where(k)}`);
    const old = data(id);
    await a.edit(id, { notes: "newest" });
    await go(a);
    const before = await a.vault();
    const heals = async (code, n = 1) => {
      await go(a);
      assert.deepEqual(await a.vault(), before, code + " changed local data");
      assert.deepEqual(await codes(a), Array(n).fill(code));
      await a.clearLog();
      const b = await synced();
      await agree(a, b);
      assert.deepEqual(await codes(b), []);
      await b.ctx.close();
    };
    const e = JSON.parse(data(id));
    e.c = (e.c[0] === "A" ? "B" : "A") + e.c.slice(1);
    put(id, JSON.stringify(e));
    await heals("damaged");
    put(id, old);
    await heals("stale");
    sql(`update vault_items set deleted=true, rev=nextval('private.rev') ${where(id)}`);
    await heals("flag");
    assert.equal(cloudCounts().items, 2);
    const [x, y] = [data(id), data(other)];
    put(id, y);
    put(other, x);
    await heals("damaged", 2);
    // An object swapped for other bytes is never shown.
    const [name] = objects(owner.id);
    await a.ctx.close();
    const c = await phone();
    await c.ctx.route(API + "/**", async (r) => {
      if (!isCall(r.request(), name)) return r.fallback();
      const res = await r.fetch();
      const body = await res.body();
      body[40] ^= 1;
      await r.fulfill({ response: res, body });
    });
    await c.adoptSession(shared);
    assert((await c.join(PASS)).ok);
    assert.equal((await c.enable()).state, "idle");
    assert.deepEqual((await c.vault()).items[id].shots, [null]);
    assert.deepEqual(await codes(c), ["photo-damaged"]);
    await c.ctx.unroute(API + "/**");
    await go(c);
    assert.deepEqual(await c.vault(), before);
  });

  await test("a revoked session pauses, keeps the queue and resumes; a dead network keeps the session", async () => {
    const a = await phone();
    assert((await a.connect(owner.email, owner.password)).ok);
    assert((await a.join(PASS)).ok);
    settled(await a.enable());
    await a.expire();
    await a.ctx.route(API + "/auth/**", (r) => r.abort());
    assert.equal((await a.syncNow()).reason, "offline");
    assert.equal(await a.session(), true);
    await a.ctx.unroute(API + "/auth/**");
    await a.ctx.route(API + "/auth/**", (r) => r.fulfill(reply(503)));
    assert.equal((await a.syncNow()).reason, "server");
    assert.equal(await a.session(), true);
    await a.ctx.unroute(API + "/auth/**");
    await go(a);

    sql(`delete from auth.sessions where user_id='${owner.id}'`);
    await a.expire();
    const id = await a.add("While out");
    let s = await a.syncNow();
    assert.deepEqual([s.state, s.reason, s.queued], ["blocked", "signed-out", 1]);
    assert.equal(await a.session(), false);
    await a.edit(id, { notes: "still works" });
    const calls = a.cloudCalls().length;
    await a.start();
    await a.p.waitForTimeout(500);
    assert.equal(a.cloudCalls().length, calls, "waits for the owner");
    const wrong = await a.connect(owner.email, "wrong password entirely");
    assert.equal(wrong.code, "credentials");

    // A different account cannot take over a bound vault.
    const mark = a.cloudCalls().length;
    const no = await a.connect(stranger.email, stranger.password);
    assert.equal(no.code, "other-account");
    assert(a.cloudCalls().slice(mark).every((u) => u.includes("/auth/v1/")), "touched the vault as a stranger");
    assert.equal(await a.session(), false);
    assert.equal((await a.connect(owner.email, owner.password)).value.vault, "bound");
    await go(a);
    assert.equal(cloudCounts().items, 1);
    // Nor can one set sync up.
    const b = await phone();
    assert.equal((await b.connect(stranger.email, stranger.password)).code, "not-owner");
    assert.equal(await b.session(), false);
    // Lost keys ask for the passphrase, and a wrong one is refused.
    await a.forgetKeys();
    assert.equal((await a.syncNow()).reason, "needs-passphrase");
    assert.equal((await a.unlock("nope nope nope")).code, "passphrase");
    assert((await a.unlock(PASS)).ok);
    settled(await a.status());
    shared = await session(owner);
  });

  await test("budgets pause only what they cover, and freeing space resumes", async () => {
    try {
      const a = await synced();
      const first = await a.add("First", 1);
      await go(a);
      sql("update private.limits set photo_bytes=3145728");
      const second = await a.add("Second", 1);
      let s = await a.syncNow();
      assert.deepEqual([s.state, s.limits, s.queued], ["idle", ["photos"], 1]);
      assert.equal(cloudCounts().items, 2, "the item itself still goes");
      await a.drop(first);
      await go(a);
      assert.deepEqual(cloudCounts(), counts(1, 2, 1));
      sql(`update private.limits set ${LIMITS}, max_items=1`.replace("max_items=5000, ", ""));
      await purge(a);
      const third = await a.add("Third");
      await a.edit(second, { notes: "edits still go" });
      s = await a.syncNow();
      assert.deepEqual([s.limits, s.queued], [["items"], 1]);
      await a.drop(second);
      await a.syncNow();
      await go(a);
      assert.deepEqual(cloudCounts(), counts(1, 3, 0));
      sql(`update private.limits set ${LIMITS}`);
      // A tiny download allowance: everything but the photo arrives.
      await a.rephoto(third, [], 1);
      await go(a);
      const b = await phone();
      await b.adoptSession(shared);
      assert((await b.join(PASS)).ok);
      await b.tune({ downloads: 100 });
      s = await b.enable();
      assert.deepEqual([s.state, s.limits], ["idle", ["downloads"]]);
      assert.deepEqual((await b.vault()).items[third].shots, [null]);
      await b.tune({ downloads: 4 * 2 ** 30 });
      await go(b);
      await agree(a, b);
    } finally {
      sql(`update private.limits set ${LIMITS}`);
    }
  });

  await test("rate limits and server errors back off without a burst, then recover", async () => {
    const a = await synced();
    await a.tune({ backoff: [400, 1200, 2400], settle: 50 });
    for (const [status, reason] of [[429, "rate-limited"], [503, "server"], [540, "asleep"]]) {
      let hits = 0;
      const fail = (r) => (r.request().method() === "OPTIONS" ? r.fallback() : (hits++, r.fulfill(reply(status))));
      await a.ctx.route(API + "/**", fail);
      await a.start();
      await a.add("During " + status);
      await until(a, (s) => s.state === "waiting" && s.tries >= 2);
      const s = await a.status();
      assert.deepEqual([s.state, s.reason], ["waiting", reason]);
      // Local changes and becoming visible must not jump the queue.
      const now = hits;
      await a.add("More " + status);
      await a.p.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await a.p.waitForTimeout(400);
      assert(hits - now <= 1, "burst of retries");
      assert(hits <= 4, hits + " requests while failing");
      await a.ctx.unroute(API + "/**", fail);
      await until(a, (s) => s.state === "idle");
      await go(a);
    }
    await a.ctx.route(API + "/**", (r) => (r.request().method() === "OPTIONS" ? r.fallback() : r.fulfill(reply(402))));
    assert.deepEqual([(await a.syncNow()).state, (await a.status()).reason], ["blocked", "payment"]);
  });

  await test("a reset cloud stops the other phone without deleting anything", async () => {
    const a = await synced();
    const id = await a.add("Survivor", 2);
    await go(a);
    const b = await synced();
    const before = await b.vault();
    assert((await a.reset()).ok);
    assert.deepEqual(cloudCounts(), counts(0, 0, 0));
    assert.equal((await a.config()).enabled, false);
    assert.deepEqual(await a.vault(), before);
    await b.edit(id, { notes: "after" });
    let s = await b.syncNow();
    assert.deepEqual([s.state, s.reason, s.queued], ["blocked", "cloud-reset", 1]);
    // A new vault under another passphrase is still a different vault.
    assert((await a.join("another long passphrase")).ok);
    await a.enable();
    s = await b.syncNow();
    assert.equal(s.reason, "cloud-reset");
    assert.equal((await b.reset()).code, "cloud-reset");
    assert.equal((await b.vault()).photos, 2);
    assert.equal(await b.turnOff(), 1);
    assert.match(await b.generated(), /^([A-HJ-NP-Z2-9]{5}-){4}[A-HJ-NP-Z2-9]{5}$/);
  });

  const OTHER = "another long passphrase";
  const replace = async (f) => {
    assert((await f.reset()).ok);
    assert((await f.join(OTHER)).ok);
    settled(await f.enable());
  };
  // Asking vault_reset is harmless: the server refuses it for any other epoch.
  const deletions = (f, from = 0) => f.seen.slice(from).filter((u) => u.startsWith("DELETE "));
  await test("a stale phone's reset deletes nothing once the vault has been replaced", async () => {
    // The other phone replaces the vault just before each of these requests:
    // after the first check, and between listing the photos and deleting them.
    for (const [name, nth] of [["rpc/vault_open", 2], ["object/list/vault", 1]]) {
      const a = await synced();
      await a.add("Kept", 2);
      await go(a);
      const b = await synced();
      const epoch = await b.shown();
      let hits = 0;
      await b.ctx.route(API + "/**", async (r) => {
        if (isCall(r.request(), name) && ++hits === nth) await replace(a);
        return r.fallback();
      });
      assert.equal((await b.reset(epoch)).code, "cloud-reset", name);
      assert(hits >= nth);
      // Trying again must not mean the new vault either.
      assert.equal((await b.reset(epoch)).code, "cloud-reset", name);
      assert.deepEqual(deletions(b), [], name);
      assert.deepEqual(cloudCounts(), counts(1, 1, 2));
      assert.equal((await b.vault()).photos, 2);
      // Shown the new vault, the owner may delete that one.
      assert.equal((await b.look()).value.vault, "exists");
      assert((await b.reset()).ok);
      assert.deepEqual(cloudCounts(), counts(0, 0, 0));
    }
  });

  await test("a photo deletion from a phone that missed a reset cannot reach the new vault", async () => {
    const a = await synced();
    const id = await a.add("Same ids", 1);
    await go(a);
    const b = await synced();
    await purge(b);
    await b.drop(id);
    // Replaced once B has checked everything and is about to delete the object.
    let hits = 0;
    await b.ctx.route(API + "/**", async (r) => {
      if (r.request().method() === "DELETE" && !hits++) await replace(a);
      return r.fallback();
    });
    assert.equal((await b.syncNow()).reason, "cloud-reset");
    assert.equal(hits, 1);
    assert.deepEqual(cloudCounts(), counts(1, 1, 1));
  });

  // The reset lands but its answer does not arrive.
  const loseReset = async (f) => {
    let hits = 0;
    const lose = async (r) => {
      if (!isCall(r.request(), "rpc/vault_reset") || hits++) return r.fallback();
      await r.fetch();
      await r.abort();
    };
    await f.ctx.route(API + "/**", lose);
    const epoch = await f.shown();
    assert.equal((await f.reset(epoch)).code, "offline");
    assert.equal(sql("select count(*) from vault_meta"), "0");
    await f.ctx.unroute(API + "/**", lose);
    return epoch;
  };
  await test("a reset whose answer was lost, retried after another phone made a new vault, deletes nothing", async () => {
    // With sync on, and from the set-up screen of a phone that never had it on.
    for (const bound of [true, false]) {
      const b = await synced();
      await b.add("From B", 2);
      await go(b);
      const a = bound ? await synced() : await phone();
      if (!bound) {
        await a.adoptSession(shared);
        assert.equal((await a.look()).value.vault, "exists");
        assert.equal(await a.config(), undefined);
      }
      const epoch = await loseReset(a);
      await b.turnOff();
      assert((await b.join(OTHER)).ok);
      settled(await b.enable());
      assert.deepEqual(cloudCounts(), counts(1, 1, 2));
      const from = a.seen.length;
      if (bound) assert.equal((await a.reset(epoch)).code, "cloud-reset");
      else {
        // Even after a restart, when the set-up screen shows the new vault.
        await a.p.reload();
        assert.equal((await a.look()).value.vault, "exists");
        assert.notEqual(await a.shown(), epoch);
        assert.equal((await a.reset()).code, "cloud-reset");
      }
      assert.equal((await a.reset(epoch)).code, "cloud-reset");
      assert.deepEqual(deletions(a, from), []);
      assert.deepEqual(cloudCounts(), counts(1, 1, 2));
      await wipeCloud();
    }
  });
  await test("retrying a reset that did complete reports success", async () => {
    const a = await synced();
    await a.add("Kept", 1);
    await go(a);
    const epoch = await loseReset(a);
    await a.p.reload();
    assert((await a.reset(epoch)).ok);
    // Finished: from here on it is an unknown vault like any other.
    assert.equal((await a.reset(epoch)).code, "cloud-reset");
    assert.equal((await a.join(PASS)).value.vault, "new");
    settled(await a.enable());
    assert.deepEqual(cloudCounts(), counts(1, 1, 1));
  });

  await test("abandoned uploads give their space back; recent ones are left alone", async () => {
    const a = await synced();
    await a.add("Bystander", 1);
    await go(a);
    const rpc = async (name, args) => {
      const res = await fetch(API + "/rest/v1/rpc/" + name, {
        method: "POST",
        headers: { apikey: PUB, authorization: "Bearer " + shared.access_token, "content-type": "application/json" },
        body: JSON.stringify({ ...args, p_epoch: sql("select epoch from vault_meta") }),
      });
      return res.json();
    };
    const register = async (id, age) => {
      assert.equal((await rpc("push_photo", { p_id: id, p_bytes: 9, p_sha256: "a".repeat(64), p_deleted: false })).status, "ok");
      sql(`update vault_photos set updated_at = now() - interval '${age} seconds' where id='${id}'`);
    };
    const waiting = () => sql("select string_agg(id, ',' order by id) from vault_photos where not deleted and not uploaded");
    await register("lost", 1000);
    await register("sending", 10);
    // This one arrived, but was never confirmed.
    await register("landed", 1000);
    const up = await fetch(API + "/storage/v1/object/vault/" + owner.id + "/" + sql("select epoch from vault_meta") + "/landed", {
      method: "POST",
      headers: { apikey: PUB, authorization: "Bearer " + shared.access_token, "content-type": "application/octet-stream" },
      body: new Uint8Array(9),
    });
    assert(up.ok);
    await go(a);
    assert.equal(waiting(), "landed,lost,sending", "a day has not passed");
    assert.deepEqual(await codes(a), []);

    await a.tune({ abandoned: 500 });
    const used = async () => (await rpc("vault_usage", {})).photo_bytes;
    const before = await used();
    await go(a);
    assert.equal(waiting(), "sending");
    assert.equal(before - (await used()), 2 * 3145728);
    assert.deepEqual((await a.log()).map((l) => [l.code, l.text]), [
      ["reclaimed", "Cloud space held by 2 unfinished photo uploads was freed."],
    ]);
    assert.equal(objects(owner.id).length, 1);
    await go(a);
    assert.equal((await a.log()).length, 1, "nothing more to say");

    // Past the first page as well.
    await register("zz", 1000);
    // In the database's order, which is not JavaScript's.
    await register("_a", 10);
    await register("9z", 10);
    sql(`insert into vault_photos (owner, id, rev, bytes, sha256) select '${owner.id}', 'm' || n, nextval('private.rev'), 1, repeat('a', 64) from generate_series(1, 600) n`);
    await go(a);
    assert.equal(sql("select deleted from vault_photos where id='zz'"), "t");
    assert.equal(waiting().split(",").length, 603);
  });

  await test("a registered photo this phone holds is uploaded, however old the registration", async () => {
    const a = await synced();
    const id = await a.add("Half sent", 1);
    const block = (r) => (isCall(r.request(), "object/vault/") ? r.abort() : r.fallback());
    await a.ctx.route(API + "/**", block);
    await a.syncNow();
    await a.syncNow();
    await a.ctx.unroute(API + "/**", block);
    await a.forgetPhotoQueue();
    sql("update vault_photos set updated_at = now() - interval '3 days'");
    assert.deepEqual(cloudCounts(), { items: 1, rows: 1, photos: 0, live: 1, objects: 0 });
    // A phone that lists it without having the image leaves it for the other.
    const b = await synced();
    assert.equal(cloudCounts().live, 1);
    await go(a, b);
    assert.deepEqual(cloudCounts(), counts(1, 1, 1));
    assert((await agree(a, b)).items[id].shots[0]);
    assert.deepEqual([await codes(a), await codes(b)], [[], []]);
  });

  await test("deleting an item whose first push never arrived leaves nothing behind", async () => {
    const a = await synced();
    const block = (r) => (isCall(r.request(), "rpc/push_item") ? r.abort() : r.fallback());
    await a.ctx.route(API + "/**", block);
    const id = await a.add("Never arrived");
    assert.equal((await a.syncNow()).reason, "offline");
    await a.ctx.unroute(API + "/**", block);
    await a.drop(id);
    await go(a);
    assert.equal(cloudCounts().rows, 0);
  });

  await test("restoring a backup turns sync off, and turning it on previews the merge", async () => {
    const a = await synced();
    const id = await a.add("In backup", 1);
    await go(a);
    await a.backupRoundTrip("backup passphrase");
    assert.equal((await a.config()).enabled, false);
    const calls = a.cloudCalls().length;
    await a.edit(id, { notes: "changed since" });
    await a.syncNow();
    assert.equal(a.cloudCalls().length, calls);
    const j = await a.join(PASS);
    assert.deepEqual(j.value.preview.items, { phone: 0, cloud: 0, same: 0, different: 1 });
    assert.deepEqual(j.value.preview.photos, { phone: 0, cloud: 0, same: 1, different: 0 });
    settled(await a.enable());
    assert.equal(names(await a.vault()).length, 2);
  });

  await test("rows this version cannot send or read are set aside, not lost or overwritten", async () => {
    const a = await synced();
    const id = await a.add("Newer");
    await go(a);
    const b = await synced();
    // Within the item rules, but larger than one sealed row can be.
    const sales = Array.from({ length: 500 }, () => ({ date: "2026-11-30", amount: 123456.789012 }));
    const big = await a.add("Too big", 0, { sales, notes: "\u6f22".repeat(5000) });
    let s = await a.syncNow();
    assert.deepEqual([s.state, s.queued, await codes(a)], ["idle", 1, ["item-size"]]);
    await a.edit(big, { notes: "", sales: [] });
    await go(a, b);
    assert.equal(cloudCounts().items, 2);

    assert.equal((await a.forge(id, { name: "n".repeat(600) })).status, "ok");
    const row = sql(`select data from vault_items where id='${id}'`);
    await b.syncNow();
    assert.deepEqual([await codes(b), names(await b.vault()).includes("Newer")], [["newer"], true]);
    await b.edit(id, { notes: "older app" });
    s = await b.syncNow();
    assert.deepEqual([s.state, s.queued], ["idle", 1]);
    assert.equal(sql(`select data from vault_items where id='${id}'`), row);

    sql("update vault_meta set key_check = key_check || 'A'");
    assert.equal((await b.syncNow()).reason, "cloud-changed");
  });

  // ---- Second round: places, forks, sealed manifests, limits ------------------
  const GET = "object/authenticated/";
  const answer = (name, make) => (r) => (isCall(r.request(), name) ? r.fulfill(make()) : r.fallback());
  const gone = answer(GET, () => reply(400, { statusCode: "404", code: "NoSuchKey" }));
  // A phone whose photo downloads are answered "not found" until told otherwise.
  async function blind() {
    const f = await phone();
    await f.ctx.route(API + "/**", gone);
    await f.adoptSession(shared);
    assert((await f.join(PASS)).ok);
    assert.equal((await f.enable()).state, "idle");
    return f;
  }
  const sees = (f) => f.ctx.unroute(API + "/**", gone);

  await test("a photo deleted before the other phone had it is still there when that phone's edit wins", async () => {
    const a = await synced();
    const id = await a.add("Wanted", 1);
    await go(a);
    const b = await blind();
    assert.deepEqual((await b.vault()).items[id].shots, [null]);
    await a.drop(id);
    await go(a);
    assert.equal((await a.vault()).photos, 0, "the phone lets go at once");
    assert.deepEqual(cloudCounts(), { items: 0, rows: 1, photos: 1, live: 1, objects: 1 });
    assert.equal((await a.status()).held, 1);
    await b.edit(id, { notes: "still wanted" });
    await sees(b);
    await go(b, a);
    assert((await agree(a, b)).items[id].shots[0]);
    assert.equal((await a.status()).held, 0);
    assert.deepEqual(await codes(b), ["kept"]);
    assert.deepEqual(cloudCounts(), counts(1, 1, 1));
    assert.deepEqual(a.seen.filter((u) => u.startsWith("DELETE ")), []);
    // Waiting deletions start no runs of their own.
    await a.drop(id);
    await a.tune({ settle: 50 });
    await go(a);
    const calls = a.cloudCalls().length;
    await a.p.waitForTimeout(600);
    assert.equal(a.cloudCalls().length, calls);
  });

  await test("off and on again keeps its place", async () => {
    const a = await synced();
    const [x, y] = [await a.add("Edited", 1), await a.add("Deleted", 1)];
    await go(a);
    const b = await synced();
    const calls = a.cloudCalls().length;
    assert.equal(await a.turnOff(), 0);
    await a.edit(x, { notes: "while off" });
    await a.drop(y);
    await a.syncNow();
    await a.p.reload();
    await a.auto();
    await a.p.waitForTimeout(300);
    assert.equal(a.cloudCalls().length, calls, "a request while off");
    assert.equal((await a.config()).paused, true);
    await b.add("From B");
    await go(b);
    assert.equal((await a.join("not even asked for")).value.vault, "bound");
    await go(a, b);
    const v = await agree(a, b);
    assert.deepEqual(names(v), ["Edited", "From B"]);
    assert.equal(v.items[x].notes, "while off");
    assert.deepEqual([await codes(a), await codes(b)], [[], ["deleted"]]);
  });

  await test("a kept place is dropped when the vault was replaced meanwhile", async () => {
    const a = await synced();
    const [x, y] = [await a.add("One", 1), await a.add("Two", 1)];
    await go(a);
    const b = await synced();
    await a.turnOff();
    await a.edit(x, { notes: "while off" });
    await a.drop(y);
    await replace(b);
    const j = await a.join(OTHER);
    assert.equal(j.value.vault, "exists");
    assert.deepEqual(j.value.preview.items, { phone: 0, cloud: 1, same: 0, different: 1 });
    assert.deepEqual(await codes(a), ["place"]);
    settled(await a.enable());
    await go(b);
    assert.deepEqual(names(await agree(a, b)), ["One", "One (conflict copy)", "Two"]);
  });

  await test("disconnecting forgets everything but the collection", async () => {
    const a = await synced();
    const id = await a.add("Mine", 1);
    await go(a);
    await a.edit(id, { notes: "not sent" });
    const before = await a.vault();
    assert.equal(await a.disconnect(), 1);
    assert.deepEqual(await a.kept(), { outbox: 0, syncrow: 0, state: [] });
    assert.deepEqual([await a.session(), await a.config()], [false, undefined]);
    assert.deepEqual(await a.vault(), before);
    const calls = a.cloudCalls().length;
    await a.edit(id, { notes: "after leaving" });
    await a.syncNow();
    assert.equal(a.cloudCalls().length, calls);
    assert.equal((await a.kept()).outbox, 0);
    assert.equal((await a.connect(owner.email, owner.password)).value.vault, "exists");
    assert.deepEqual((await a.join(PASS)).value.preview.items, { phone: 0, cloud: 0, same: 0, different: 1 });
    shared = await session(owner);
  });

  await test("restoring a backup while paused drops the place", async () => {
    const a = await synced();
    const id = await a.add("In backup", 1);
    await go(a);
    await a.turnOff();
    await a.edit(id, { notes: "queued" });
    assert.equal((await a.kept()).outbox, 1);
    await a.backupRoundTrip("backup passphrase");
    assert.deepEqual(await a.kept(), { outbox: 0, syncrow: 0, state: [] });
    const { paused, epoch } = await a.config();
    assert.deepEqual([paused, epoch], [undefined, undefined]);
    await a.edit(id, { notes: "changed since" });
    assert.equal((await a.kept()).outbox, 0);
    assert.equal((await a.join(PASS)).value.preview.items.different, 1);
  });

  await test("switching off stops a run in the middle of an upload", async () => {
    for (const how of ["turnOff", "disconnect", "backupRoundTrip"]) {
      const a = await synced();
      await a.add("Slow", 3);
      let started;
      const upload = new Promise((ok) => (started = ok));
      await a.ctx.route(API + "/**", async (r) => {
        if (!isCall(r.request(), "object/vault/") || r.request().method() !== "POST") return r.fallback();
        started();
        await new Promise((ok) => setTimeout(ok, 1200));
        await r.fallback().catch(() => {});
      });
      await a.fire();
      await upload;
      const from = Date.now();
      await a[how]("backup passphrase");
      if (how !== "backupRoundTrip") assert(Date.now() - from < 1000, "waited for the upload");
      const calls = a.cloudCalls().length;
      await a.p.waitForTimeout(1800);
      assert.equal(a.cloudCalls().length, calls, how);
      assert.equal((await a.vault()).photos, 3);
      if (how === "disconnect") shared = await session(owner);
      await a.ctx.close();
      await wipeCloud();
    }
  });

  await test("a photo id already taken in the cloud: finished ones are left alone, unfinished ones cleared", async () => {
    const a = await synced();
    const id = await a.add("Taken", 3);
    const rows = await a.photoRows();
    const reg = (r, uploaded) =>
      sql(`insert into vault_photos (owner, id, rev, bytes, sha256, uploaded) values ('${owner.id}', '${r.id}', nextval('private.rev'), ${r.size + 28}, '${"b".repeat(64)}', ${uploaded})`);
    // Same size, confirmed, different content: only the hash can tell.
    reg(rows[0], true);
    reg(rows[1], false);
    // An object with no live registration.
    reg(rows[2], false);
    const up = await fetch(API + "/storage/v1/object/vault/" + owner.id + "/" + sql("select epoch from vault_meta") + "/" + rows[2].id, {
      method: "POST",
      headers: { apikey: PUB, authorization: "Bearer " + shared.access_token, "content-type": "application/octet-stream" },
      body: new Uint8Array(9),
    });
    assert(up.ok);
    sql(`delete from vault_photos ${where(rows[2].id)}`);
    // The names travel in the body of the request, not in its address.
    const removed = [];
    a.p.on("request", (r) => r.method() === "DELETE" && removed.push(...JSON.parse(r.postData()).prefixes));
    const s = await a.syncNow();
    assert.deepEqual([s.state, s.queued, await codes(a)], ["idle", 1, ["photo-differs"]]);
    assert.equal(sql(`select sha256 from vault_photos ${where(rows[0].id)}`), "b".repeat(64));
    assert.deepEqual([...new Set(removed.map((n) => n.split("/").pop()))].sort(), [rows[1].id, rows[2].id].sort());
    assert.deepEqual(cloudCounts(), { items: 1, rows: 1, photos: 3, live: 3, objects: 2 });
    await a.syncNow();
    assert.deepEqual(await codes(a), ["photo-differs"], "said once");
    assert.equal((await a.vault()).items[id].shots.filter(Boolean).length, 3);
  });

  await test("a photo row lost here does not leave the cloud's manifest", async () => {
    const a = await synced();
    const id = await a.add("Whole", 2);
    await go(a);
    const b = await synced();
    const before = await b.vault();
    await a.losePhoto(before.items[id].photoIds[1]);
    await a.edit(id, { notes: "unrelated" });
    await go(a);
    assert.deepEqual(await codes(a), ["photo-back"]);
    await go(b, a);
    const v = await agree(a, b);
    assert.deepEqual(v.items[id].shots, before.items[id].shots);
    assert.deepEqual([await codes(a), await codes(b)], [["photo-back"], []]);
    assert.deepEqual(cloudCounts(), counts(1, 1, 2));
  });

  await test("the same revision written by two phones is a fork, not a replay", async () => {
    const a = await synced();
    const [x, y] = [await a.add("Edit"), await a.add("Delete")];
    await go(a);
    const b = await synced();
    const old = { [x]: sealed(x), [y]: sealed(y) };
    await a.edit(x, { name: "A's edit" });
    await a.drop(y);
    await go(a);
    // The cloud loses those writes, and B builds on what is left.
    for (const k of [x, y]) putRow(k, old[k]);
    await b.edit(x, { name: "B's edit" });
    await b.edit(y, { notes: "B's edit" });
    await go(b, a, b, a);
    const v = await agree(a, b);
    assert.deepEqual(names(v), ["A's edit (conflict copy)", "B's edit", "Delete"]);
    assert.equal(v.items[y].notes, "B's edit");
    assert.deepEqual((await codes(a)).sort(), ["conflict", "restored"]);
  });

  await test("a deletion answered with 'never had it' is still remembered", async () => {
    const a = await synced();
    const id = await a.add("Buried");
    await go(a);
    const old = sealed(id);
    const never = answer("rpc/push_item", () => reply(200, { status: "ok", rev: null }));
    await a.ctx.route(API + "/**", never);
    await a.drop(id);
    await go(a);
    assert.equal((await a.row(id)).dead, true);
    assert.equal(cloudCounts().items, 1);
    await a.ctx.unroute(API + "/**", never);
    putRow(id, old);
    await go(a);
    assert.deepEqual(names(await a.vault()), []);
    assert.deepEqual(await codes(a), ["stale"]);
    assert.deepEqual([cloudCounts().items, cloudCounts().rows], [0, 1], "the tombstone was sent again");
    assert.deepEqual(names(await (await synced()).vault()), []);
  });

  await test("in a conflict, a photo never received goes with the version that lists it", async () => {
    const a = await synced();
    const [x, y] = [await a.add("Dropped", 1), await a.add("Listed", 1)];
    await go(a);
    const b = await blind();
    const [px, py] = [x, y].map((k) => a.get(k).then((i) => i.photoIds[0]));
    await a.rephoto(x, []);
    await a.edit(y, { name: "Listed by A" });
    await go(a);
    await b.edit(x, { name: "Dropped on B" });
    await b.edit(y, { name: "Listed by B" });
    await b.syncNow();
    let v = await b.vault();
    const copyOf = (k) => Object.values(v.items).find((i) => i.conflictOf === k);
    assert.deepEqual(copyOf(x).photoIds, [await px]);
    assert.deepEqual(copyOf(y).photoIds, []);
    assert.deepEqual(v.items[y].photoIds, [await py]);
    assert.equal((await b.status()).held, 0);
    const notes = (await b.log()).map((l) => l.text);
    assert.equal(notes.filter((t) => t.includes("1 photo could not be copied because this phone never received it.")).length, 1);
    await sees(b);
    await go(b, a, b);
    v = await agree(a, b);
    assert(copyOf(x).shots[0]);
    assert.equal((await a.status()).held, 0);
    assert.deepEqual(cloudCounts(), counts(4, 4, 2));
  });

  await test("photos deleted for good are dropped from the item that was kept, and the owner is told", async () => {
    const a = await synced();
    const id = await a.add("Kept", 2);
    await go(a);
    const b = await blind();
    await purge(a);
    await a.drop(id);
    await go(a);
    assert.equal(cloudCounts().objects, 0);
    await sees(b);
    await b.edit(id, { notes: "still wanted" });
    await go(b, a);
    const v = await agree(a, b);
    assert.deepEqual(v.items[id].photoIds, []);
    assert.deepEqual((await b.log()).map((l) => l.text), [
      "2 photos of “Kept” were deleted on another phone before this phone received them and could not be recovered.",
      "“Kept” was deleted on another phone but edited on this one. It was kept and will be sent again.",
    ]);
  });

  await test("a photo that never reached the cloud is given up by those waiting, but not by the phone that has it", async () => {
    // First the phone that took it deletes the item; then a third one does.
    for (const third of [false, true]) {
      const a = await synced();
      const block = (r) => (isCall(r.request(), "object/vault/") ? r.abort() : r.fallback());
      await a.ctx.route(API + "/**", block);
      const id = await a.add("Unsent", 1);
      await a.syncNow();
      await a.syncNow();
      assert.deepEqual(cloudCounts(), { items: 1, rows: 1, photos: 0, live: 1, objects: 0 });
      const b = await synced();
      const c = third ? await synced() : a;
      await c.drop(id);
      if (third) await go(c);
      else assert.equal((await a.syncNow()).state, "idle");
      await b.edit(id, { notes: "still wanted" });
      await go(b);
      assert.deepEqual((await b.vault()).items[id].photoIds, []);
      assert.deepEqual(await codes(b), ["photo-gone", "kept"]);
      await a.ctx.unroute(API + "/**", block);
      await go(a, b, a);
      const v = await agree(a, b);
      assert.equal(v.photos, third ? 1 : 0);
      assert.deepEqual(names(v), third ? ["Unsent", "Unsent (conflict copy)"] : ["Unsent"]);
      for (const f of [a, b, c]) await f.ctx.close();
      await wipeCloud();
    }
  });

  await test("an item brought back does not list photos this phone deleted before sending them", async () => {
    const a = await synced();
    const block = (r) => (isCall(r.request(), "object/vault/") ? r.abort() : r.fallback());
    await a.ctx.route(API + "/**", block);
    const [x, y] = [await a.add("Dropped", 1), await a.add("Retaken", 1)];
    await a.syncNow();
    await a.syncNow();
    const b = await synced();
    await b.edit(x, { notes: "from B" });
    await b.edit(y, { notes: "from B" });
    await go(b);
    await a.drop(x);
    await a.rephoto(y, []);
    await a.ctx.unroute(API + "/**", block);
    await go(a, b, a);
    const v = await agree(a, b);
    assert.deepEqual(names(v), ["Dropped", "Retaken", "Retaken (conflict copy)"]);
    assert.equal(v.photos, 0);
    assert.deepEqual((await codes(a)).sort(), ["conflict", "photo-gone", "photo-gone", "restored"]);
    await purge(a);
    await go(a);
    assert.deepEqual(cloudCounts(), counts(3, 3, 0));
    await go(b);
    // One that did arrive, though nobody could confirm it, is not given up.
    const unconfirmed = (r) => (isCall(r.request(), "rpc/mark_photo_uploaded") ? r.abort() : r.fallback());
    await a.ctx.route(API + "/**", block);
    const z = await a.add("Landed", 1);
    await a.syncNow();
    await a.syncNow();
    await a.ctx.unroute(API + "/**", block);
    await a.ctx.route(API + "/**", unconfirmed);
    await a.syncNow();
    assert.deepEqual([cloudCounts().objects, cloudCounts().photos], [1, 0]);
    await go(b);
    await b.edit(z, { notes: "from B" });
    await go(b);
    await a.ctx.unroute(API + "/**", unconfirmed);
    await a.drop(z);
    await go(a, b);
    assert((await agree(a, b)).items[z].shots[0]);
  });

  await test("rows from a newer app are left alone, and the change waiting on one goes after an update", async () => {
    const a = await synced();
    const id = await a.add("Newer", 1);
    await go(a);
    const b = await synced();
    const [pid] = (await b.get(id)).photoIds;
    const before = await b.vault();
    for (const [change, more] of [
      [{}, { v: 2 }],
      [{ grade: 9 }, {}],
      [{ sales: [{ date: "2026-11-30", amount: 5, seller: "x" }] }, {}],
      [{}, { extra: true }],
      [{ photoIds: [pid, pid] }, {}],
      [{}, { t: "huge" }],
      [{}, { d: null, p: [] }],
    ]) {
      const data = await a.sealAs(id, change, more);
      putRow(id, data);
      await go(b);
      assert.deepEqual([await codes(b), await b.vault()], [["newer"], before], JSON.stringify([change, more]));
      assert.deepEqual(JSON.parse(sealed(id)), data);
      await b.clearLog();
    }
    // The envelope itself: a later format, and more than this version ever seals.
    const envelope = await a.sealAs(id);
    for (const data of [{ ...envelope, v: 2 }, { ...envelope, c: Buffer.alloc(32768 + 17).toString("base64") }]) {
      putRow(id, data);
      await go(b);
      assert.deepEqual([await codes(b), await b.vault()], [["newer"], before]);
      await b.clearLog();
      await b.edit(id, { notes: "over a newer row" });
      const s = await b.syncNow();
      assert.deepEqual([s.state, s.queued, await codes(b)], ["idle", 1, ["newer"]]);
      assert.deepEqual(JSON.parse(sealed(id)), data, "written over");
      assert((await b.row(id)).rev < +sql(`select rev from vault_items ${where(id)}`));
      await b.clearLog();
      // As it was, for the next one.
      await b.edit(id, { notes: before.items[id].notes });
      putRow(id, await a.sealAs(id));
      await go(b);
      assert.deepEqual([await codes(b), await b.vault()], [[], before]);
    }
    putRow(id, await a.sealAs(id, {}, { v: 2 }));
    await b.edit(id, { notes: "waiting for an update" });
    let s = await b.syncNow();
    assert.deepEqual([s.state, s.queued], ["idle", 1]);
    // What a newer app would make of the same row.
    sql(`update vault_items set data='${JSON.stringify(await a.sealAs(id))}' ${where(id)}`);
    await b.syncNow();
    assert.equal((await b.status()).queued, 1);
    await b.updated();
    await go(b, a);
    assert.equal((await agree(a, b)).items[id].notes, "waiting for an update");
    assert.equal(names(await a.vault()).length, 1);
  });

  await test("one row that cannot be used does not stop the others", async () => {
    const a = await synced();
    const [x, y] = [await a.add("Owner", 1), await a.add("Thief")];
    await go(a);
    const b = await synced();
    const [row] = await a.photoRows();
    const claim = await a.sealAs(y, { photoIds: [row.id] }, { p: { [row.id]: row.sha256 } });
    putRow(y, claim);
    await b.edit(y, { notes: "B's own" });
    await a.add("Later");
    await a.auto();
    await b.syncNow();
    assert.deepEqual(await codes(b), ["unapplied"]);
    assert.deepEqual(names(await b.vault()), ["Later", "Owner", "Thief"]);
    assert((await b.vault()).items[x].shots[0]);
    let s = await b.syncNow();
    assert.deepEqual([s.state, s.queued, await codes(b)], ["idle", 1, ["unapplied"]]);
    // The photo has moved from one item to the other and the rows arrive in the
    // wrong order: nothing is wrong, so nothing is said.
    await b.clearLog();
    putRow(x, await a.sealAs(x, { photoIds: [] }, { p: {}, r: 5 }));
    await b.updated();
    await go(b);
    const v = await b.vault();
    assert.deepEqual(v.items[x].photoIds, []);
    assert(Object.values(v.items).some((i) => i.photoIds.includes(row.id)));
    assert(!(await codes(b)).includes("unapplied"));
  });

  await test("a build for another project uses neither the session nor the place", async () => {
    for (const off of [false, true]) {
      const a = await synced();
      const id = await a.add("Bound", 1);
      await go(a);
      if (off) await a.turnOff();
      await a.edit(id, { notes: "queued" });
      const before = await a.vault();
      const ELSEWHERE = "http://127.0.0.1:59999";
      await a.ctx.route(home + "/**", async (r) => {
        const res = await r.fetch();
        const body = await res.text();
        await r.fulfill({ response: res, body: body.replaceAll(API, ELSEWHERE) });
      });
      await a.p.reload();
      const from = a.seen.length;
      // Loading the code is enough; no run follows.
      let left;
      for (let i = 0; i < 40 && ((left = await a.stored()).session || left.on || left.paused); i++) await a.p.waitForTimeout(25);
      assert.deepEqual(left, { on: false, paused: false, session: false });
      await a.auto();
      await a.syncNow();
      assert.equal((await a.look()).value, null);
      assert.deepEqual([await a.session(), (await a.config()).enabled, (await a.config()).paused], [false, false, undefined]);
      assert.deepEqual(await a.kept(), { outbox: 0, syncrow: 0, state: [] });
      assert.deepEqual(a.seen.slice(from).filter((u) => u.includes(API) || u.includes(ELSEWHERE)), []);
      assert.deepEqual([await codes(a), await a.vault()], [["project"], before]);
      await a.ctx.close();
      await wipeCloud();
    }
  });

  await test("what another project left is found by every way in, and by the app as it starts", async () => {
    for (const way of ["look", "unlock", "turnOff"]) {
      const a = await synced();
      await a.moveElsewhere();
      const from = a.seen.length;
      const r = await a[way](PASS);
      if (way === "unlock") assert.equal(r.code, "project");
      assert.deepEqual(await a.stored(), { on: false, paused: false, session: false }, way);
      assert.deepEqual([await codes(a), await a.kept()], [["project"], { outbox: 0, syncrow: 0, state: [] }], way);
      assert(!a.seen.slice(from).some((u) => u.includes(API)), way);
      await a.ctx.close();
      await wipeCloud();
    }
    // A session with no binding. Only the app's own code is loaded here.
    const f = await phone("/");
    const read = (write) =>
      f.p.evaluate(async (write) => {
        const { db } = await import("/src/data.js");
        if (write) await db.syncstate.put({ id: "auth:session", origin: "http://127.0.0.1:59999", access_token: "x" });
        return !!(await db.syncstate.get("auth:session"));
      }, write);
    assert.equal(await read(true), true);
    await f.p.reload();
    for (let i = 0; i < 80 && (await read()); i++) await f.p.waitForTimeout(50);
    assert.equal(await read(), false);
    assert.deepEqual(f.cloudCalls(), []);
  });

  await test("disconnecting forgets the session together with the place", async () => {
    const a = await synced();
    await a.ctx.route(API + "/auth/**", (r) => r.abort());
    assert.deepEqual(await a.leaveWatched(), { on: false, paused: false, session: false });
    assert.deepEqual(await a.stored(), { on: false, paused: false, session: false });
    assert(a.seen.some((u) => u.includes("/auth/v1/logout")));
  });

  await test("a caller that gives up does not cancel the refresh others wait for", async () => {
    const a = await synced();
    let refreshes = 0;
    await a.ctx.route(API + "/**", async (r) => {
      if (!isCall(r.request(), "/auth/v1/token")) return r.fallback();
      refreshes++;
      const res = await r.fetch();
      await new Promise((ok) => setTimeout(ok, 1000));
      await r.fulfill({ response: res }).catch(() => {});
    });
    assert.deepEqual(await a.giveUpFirst(), { code: "aborted", early: true, second: true });
    assert.equal(refreshes, 1);
    shared = await session(owner);
  });

  await test("only a recognised refusal ends the session", async () => {
    const a = await synced();
    const refuse = async (status, body, headers) => {
      const f = answer("/auth/v1/token", () => reply(status, body, headers));
      await a.ctx.route(API + "/**", f);
      await a.expire();
      const s = await a.syncNow();
      await a.ctx.unroute(API + "/**", f);
      return [s.state, s.reason, await a.session()];
    };
    const SAID = "SERVER-SUPPLIED-TEXT";
    for (const [status, body] of [
      [400, { code: 400, error_code: "validation_failed", msg: SAID }],
      [400, { code: SAID, message: SAID }],
      [401, {}],
      [403, {}],
      [404, {}],
      [408, { error_code: "request_timeout" }],
      [425, {}],
      [500, { error_code: "unexpected_failure" }],
      [500, { error_code: "session_expired" }],
      [404, { error_code: "session_expired" }],
      [408, { error_code: "session_expired" }],
      [425, { error_code: "session_expired" }],
      [503, { statusCode: "400", error_code: "session_expired" }],
    ])
      assert.deepEqual(await refuse(status, body), ["waiting", "server", true], status + " " + JSON.stringify(body));
    assert.deepEqual(await refuse(429, { error_code: "session_expired" }), ["waiting", "rate-limited", true]);
    assert.deepEqual(await refuse(400, { statusCode: "503", error_code: "session_expired" }), ["blocked", "signed-out", false]);
    await a.adoptSession(shared);
    await go(a);
    const odd = answer("rpc/vault_open", () => reply(400, { code: SAID, message: SAID, hint: SAID }));
    await a.ctx.route(API + "/**", odd);
    assert.equal((await a.syncNow()).reason, "failed");
    await a.ctx.unroute(API + "/**", odd);
    assert(a.said.some((t) => t.startsWith("Sync failed")));
    assert(!a.said.join().includes(SAID), "server text in the console");
    for (const error_code of ["refresh_token_not_found", "refresh_token_already_used", "session_not_found", "session_expired", "user_banned"]) {
      assert.deepEqual(await refuse(400, { code: 400, error_code }), ["blocked", "signed-out", false], error_code);
      await a.adoptSession(shared);
    }
    // A token that lives for a minute is not refreshed before every request.
    let refreshes = 0;
    await a.ctx.route(API + "/**", async (r) => {
      if (!isCall(r.request(), "/auth/v1/token")) return r.fallback();
      refreshes++;
      const res = await r.fetch();
      await r.fulfill({ response: res, json: { ...(await res.json()), expires_in: 60 } });
    });
    await a.expire();
    await go(a, a);
    assert.equal(refreshes, 1);
    shared = await session(owner);
  });

  await test("Retry-After is honoured in both forms, by hand as well", async () => {
    const a = await synced();
    const now = Date.parse("2026-12-30T00:00:00Z");
    assert.deepEqual(
      await a.retryAfter(["120", "Wed, 30 Dec 2026 00:05:00 GMT", "Tue, 29 Dec 2026 00:00:00 GMT", "999999", "-5", "soon", "", null], now),
      [120000, 300000, 0, 3600000, 0, 0, 0, 0],
    );
    for (const after of ["600", new Date(Date.now() + 600000).toUTCString()]) {
      const slow = answer("rpc/", () => reply(429, {}, { "retry-after": after }));
      await a.ctx.route(API + "/**", slow);
      const s = await a.syncNow();
      assert.deepEqual([s.state, s.reason], ["waiting", "rate-limited"]);
      assert(Math.abs(s.next - Date.now() - 600000) < 5000, "waits as long as asked");
      await a.ctx.unroute(API + "/**", slow);
      const calls = a.cloudCalls().length;
      assert.deepEqual(await a.syncNow(), s);
      // Off and on again is no way round it either.
      await a.turnOff();
      assert.equal((await a.look()).code, "rate-limited");
      assert.equal(a.cloudCalls().length, calls);
      await a.p.evaluate(async () => {
        const { db } = await import("/src/data.js");
        await db.syncstate.update("status", { hold: 0, next: 0 });
      });
      assert.equal((await a.look()).value.vault, "bound");
      await go(a);
    }
    // Nor is leaving and setting up from the start.
    await a.ctx.route(API + "/**", answer("rpc/", () => reply(429, {}, { "retry-after": "600" })));
    await a.syncNow();
    await a.disconnect();
    shared = await session(owner);
    const calls = a.cloudCalls().length;
    assert.equal((await a.connect(owner.email, owner.password)).code, "rate-limited");
    await a.adoptSession(shared);
    assert.equal((await a.join(PASS)).code, "rate-limited");
    assert.equal(a.cloudCalls().length, calls);
  });

  await test("a refused upload is tried once more, not again and again", async () => {
    const a = await synced();
    await a.add("Refused", 1);
    let posts = 0,
      refreshes = 0;
    await a.ctx.route(API + "/**", (r) => {
      if (isCall(r.request(), "/auth/v1/token")) refreshes++;
      if (!isCall(r.request(), "object/vault/")) return r.fallback();
      posts++;
      return r.fulfill(reply(400, { statusCode: "403", code: "AccessDenied" }));
    });
    const s = await a.syncNow();
    assert.deepEqual([s.state, s.reason, posts, refreshes], ["waiting", "server", 2, 1]);
    assert.equal(await a.session(), true);
    shared = await session(owner);
  });

  await test("changes made as a run ends are sent, and many taps make one more run", async () => {
    const a = await synced();
    await a.tune({ settle: 50 });
    await a.start();
    await a.add("First");
    // The last request of a run that sent something.
    let late = false;
    await a.ctx.route(API + "/**", async (r) => {
      if (isCall(r.request(), "rpc/vault_usage") && !late) {
        late = true;
        await a.add("Second");
      }
      return r.fallback();
    });
    for (let i = 0; i < 100 && cloudCounts().items < 2; i++) await a.p.waitForTimeout(50);
    assert.equal(cloudCounts().items, 2);
    await a.tune({ settle: 1e8 });
    await go(a);
    let opens = 0;
    await a.ctx.route(API + "/**", async (r) => {
      if (isCall(r.request(), "rpc/vault_open")) {
        opens++;
        await new Promise((ok) => setTimeout(ok, 300));
      }
      return r.fallback();
    });
    await Promise.all(Array.from({ length: 6 }, () => a.syncNow()));
    await a.p.waitForTimeout(500);
    assert.equal(opens, 2);
  });

  await test("a photo that cannot be had is asked for less and less often", async () => {
    const a = await synced();
    await a.add("There after all", 1);
    await go(a);
    const b = await blind();
    const gets = () => b.seen.filter((u) => u.startsWith("GET ") && u.includes(GET)).length;
    const asks = () => b.cloudCalls().filter((u) => u.includes("rpc/photo_status")).length;
    assert.equal(cloudCounts().live, 1, "the registry is right, so it is kept");
    const [g, s] = [gets(), asks()];
    for (let i = 0; i < 3; i++) await b.auto();
    assert.deepEqual([gets(), asks()], [g, s], "asked again at once");
    assert.equal((await b.needs())[0].why, "unclear");
    // Due again, without the photo being there: the gap grows.
    await b.tune({ absent: [1, 200, 86400000] });
    const [first] = await b.needs();
    await b.syncNow();
    const [second] = await b.needs();
    assert.equal(second.tries, first.tries + 1);
    assert(second.next > Date.now() + 3600000);
    await sees(b);
    await go(b);
    await agree(a, b);
    // One that no phone has sent yet.
    await a.ctx.route(API + "/**", (r) => (isCall(r.request(), "object/vault/") ? r.abort() : r.fallback()));
    await a.add("Not sent", 1);
    await a.syncNow();
    await a.syncNow();
    await b.tune({ absent: [60000] });
    await b.auto();
    assert.equal((await b.needs())[0].why, "away");
    const before = asks();
    for (let i = 0; i < 3; i++) await b.auto();
    assert.equal(asks(), before);
  });

  await test("the panel says what is outstanding, and keeps notes until they are read", async () => {
    const a = await synced();
    await a.add("Waiting photo", 1);
    await go(a);
    const b = await blind();
    await b.notes(120);
    const p = await b.ctx.newPage();
    await p.goto(home + "/");
    await p.getByLabel("Settings").click();
    await p.getByText("1 photo still to arrive").waitFor();
    assert.equal(await p.getByText("Up to date").count(), 0);
    if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + "/sync-outstanding.png" });
    await p.getByText("120 sync notes to look at").click();
    assert.equal(await p.locator(".notes li").count(), 50);
    await p.getByRole("button", { name: "Mark these as seen" }).click();
    await p.getByText("70 sync notes to look at").waitFor();
    assert.equal(await b.unseen(), 70);
    await p.getByText("70 sync notes to look at").click();
    await p.getByRole("button", { name: "Show more" }).click();
    assert.equal(await p.locator(".notes li").count(), 70);
    await p.getByRole("button", { name: "Mark all as seen" }).click();
    for (let i = 0; i < 40 && (await b.unseen()); i++) await p.waitForTimeout(50);
    assert.equal(await b.unseen(), 0);
    await sees(b);
    await p.getByRole("button", { name: "Sync now" }).click();
    await p.getByText("Up to date").waitFor();
  });

  await test("the preview counts everything once, and a vault without a proper epoch is refused", async () => {
    const a = await synced();
    const ids = [];
    for (let i = 0; i < 3; i++) ids.push(await a.add("Item " + i, 1));
    await go(a);
    await a.disconnect();
    shared = await session(owner);
    await a.adoptSession(shared);
    // The last page repeats an item that changed while it was being read.
    let pages = 0;
    const again = async (r) => {
      if (!isCall(r.request(), "rpc/pull_items")) return r.fallback();
      const res = await r.fetch();
      const body = await res.json();
      if (pages++ === 0) body.more = true;
      else if (pages === 2) {
        const rev = +sql("select max(rev) from vault_items");
        body.rows = [{ id: ids[0], rev: rev + 1, data: JSON.parse(sealed(ids[0])), deleted: false }];
        body.more = false;
      }
      await r.fulfill({ response: res, json: body });
    };
    await a.ctx.route(API + "/**", again);
    const { preview } = (await a.join(PASS)).value;
    assert.deepEqual(preview.items, { phone: 0, cloud: 0, same: 3, different: 0 });
    assert.deepEqual(preview.photos, { phone: 0, cloud: 0, same: 3, different: 0 });
    await a.ctx.unroute(API + "/**", again);
    await a.ctx.route(API + "/**", answer("rpc/vault_open", () => reply(200, { epoch: "../elsewhere", kdf: {}, key_check: "x" })));
    assert.equal((await a.join(PASS)).code, "server");
  });

  // ---- Third round ---------------------------------------------------------------
  const blockUploads = (r) => (isCall(r.request(), "object/vault/") && r.request().method() === "POST" ? r.abort() : r.fallback());
  const lastPhoto = async (f, id) => (await f.get(id)).photoIds.at(-1);

  await test("a full photo budget still lets a registered photo finish, which makes room", async () => {
    try {
      const a = await synced();
      await a.ctx.route(API + "/**", blockUploads);
      await a.add("Registered", 1);
      await a.syncNow();
      await a.syncNow();
      assert.deepEqual(cloudCounts(), { items: 1, rows: 1, photos: 0, live: 1, objects: 0 });
      await a.ctx.unroute(API + "/**", blockUploads);
      // Room for one reservation and a little more. The new photo is asked first.
      sql(`update private.limits set photo_bytes=${3145728 + 200000}`);
      await a.add("New", 1);
      await go(a);
      assert.deepEqual(cloudCounts(), counts(2, 2, 2));
    } finally {
      sql(`update private.limits set ${LIMITS}`);
    }
  });

  await test("when space runs out, only as many waiting deletions go as are needed, oldest first", async () => {
    try {
      const a = await synced();
      const ids = [];
      for (const n of [1, 2, 3]) ids.push(await a.add("Old " + n, 1));
      const pids = [];
      for (const id of ids) pids.push(await lastPhoto(a, id));
      await go(a);
      // Not in the order of their ids, which is how the queue is stored.
      const order = [...pids].sort().reverse();
      for (const k of order) {
        await a.drop(ids[pids.indexOf(k)]);
        await a.p.waitForTimeout(5);
      }
      await go(a);
      assert.equal((await a.status()).held, 3);
      const used = +sql("select sum(bytes) from vault_photos where not deleted");
      sql(`update private.limits set photo_bytes=${used + 3145728 - 1}`);
      await a.add("New", 1);
      await go(a);
      assert.equal((await a.status()).held, 2);
      assert.equal(sql("select string_agg(id, ',') from vault_photos where deleted"), order[0]);
      assert.equal(cloudCounts().objects, 3);
    } finally {
      sql(`update private.limits set ${LIMITS}`);
    }
  });

  await test("a photo another phone brought back during the run is not removed", async () => {
    const a = await synced();
    const id = await a.add("Back again", 1);
    await go(a);
    const b = await synced();
    await a.drop(id);
    await go(a);
    await b.edit(id, { notes: "still wanted" });
    await purge(a);
    // After this run's pull, and before it gets to the deletions.
    let hits = 0;
    await a.ctx.route(API + "/**", async (r) => {
      if (isCall(r.request(), "rpc/pending_photos") && !hits++) await go(b);
      return r.fallback();
    });
    await go(a);
    assert.equal(hits, 1);
    assert.deepEqual(deletions(a), []);
    assert((await agree(a, b)).items[id].shots[0]);
  });

  await test("an edit undone after a push nobody confirmed is still an edit", async () => {
    const a = await synced();
    const id = await a.add("Undone", 0, { notes: "first" });
    await go(a);
    const b = await synced();
    const loseOne = async (f) => {
      let hits = 0;
      const lose = async (r) => {
        if (!isCall(r.request(), "rpc/push_item") || hits++) return r.fallback();
        await r.fetch();
        await r.abort();
      };
      await f.ctx.route(API + "/**", lose);
      assert.equal((await f.syncNow()).reason, "offline");
      await f.ctx.unroute(API + "/**", lose);
    };
    await a.edit(id, { notes: "second" });
    await loseOne(a);
    await go(b);
    await b.edit(id, { notes: "from B" });
    await go(b);
    await a.edit(id, { notes: "first" });
    await go(a, b);
    let v = await agree(a, b);
    assert.deepEqual(Object.values(v.items).map((i) => i.notes).sort(), ["first", "from B"]);
    assert.deepEqual(await codes(a), ["conflict"]);
    // The cloud already says the same: nothing to keep twice.
    await a.edit(id, { notes: "third" });
    await loseOne(a);
    await go(b);
    await b.edit(id, { notes: "from B" });
    await go(b);
    await a.edit(id, { notes: "from B" });
    await go(a, b);
    // A save that changed nothing, with every push confirmed, follows the cloud.
    await b.edit(id, { notes: "newer" });
    await go(b);
    await a.edit(id, {});
    await go(a, b);
    v = await agree(a, b);
    assert.equal(v.items[id].notes, "newer");
    assert.deepEqual([names(v).length, await codes(a)], [2, ["conflict"]]);
  });

  await test("an unfinished upload with a waiting deletion is left to that deletion", async () => {
    const a = await synced();
    await a.ctx.route(API + "/**", blockUploads);
    const id = await a.add("Half sent", 1);
    await a.syncNow();
    await a.syncNow();
    await a.ctx.unroute(API + "/**", blockUploads);
    await a.drop(id);
    sql("update vault_photos set updated_at = now() - interval '3 days'");
    await go(a);
    assert.deepEqual([cloudCounts().live, (await a.status()).held, await codes(a)], [1, 1, []]);
    await purge(a);
    await go(a);
    assert.deepEqual([cloudCounts().live, (await a.status()).held], [0, 0]);
  });

  await test("a photo added during the run goes before the item that lists it", async () => {
    const a = await synced();
    const [x, y] = [await a.add("X"), await a.add("Y")];
    await go(a);
    await a.edit(x, { notes: "one" });
    await a.p.waitForTimeout(5);
    await a.edit(y, { notes: "two" });
    const there = [];
    await a.ctx.route(API + "/**", async (r) => {
      if (isCall(r.request(), "rpc/push_item")) {
        there.push(cloudCounts().photos);
        if (there.length === 1) await a.rephoto(y, [], 1);
      }
      return r.fallback();
    });
    await go(a);
    assert.deepEqual(there, [0, 1]);
  });

  await test("a list of unfinished uploads that goes round, or never ends, is not followed", async () => {
    const a = await synced();
    let n = 0;
    const page = (id) => answer("rpc/pending_photos", () => (n++, reply(200, { status: "ok", rows: [{ id: id(), age: 0 }], more: n < 200 })));
    for (const id of [() => "same", () => 7]) {
      const f = page(id);
      n = 0;
      await a.ctx.route(API + "/**", f);
      assert.equal((await a.syncNow()).reason, "server");
      assert(n <= 2);
      await a.ctx.unroute(API + "/**", f);
    }
    n = 0;
    await a.ctx.route(API + "/**", page(() => "id" + n));
    await go(a);
    assert.equal(n, 50);
  });

  await test("a photo named like an inherited property keeps its hash", async () => {
    const a = await synced();
    const id = await a.add("Odd");
    await a.addOddPhoto(id);
    await go(a);
    const b = await synced();
    const v = await agree(a, b);
    assert.deepEqual(v.items[id].photoIds, ["__proto__"]);
    assert(v.items[id].shots[0]);
    // Lost here, and known to be in the cloud from the agreed hashes.
    await b.losePhoto("__proto__");
    await b.edit(id, { notes: "later" });
    await go(b, a);
    await agree(a, b);
    assert.deepEqual([await codes(a), await codes(b)], [[], ["photo-back"]]);
  });

  await test("a full list of notes loses the ones already read first", async () => {
    const a = await synced();
    const id = await a.add("Noted");
    await go(a);
    await a.notes(500);
    await a.readNotes(100, 101);
    const spoil = async () => {
      putRow(id, { v: 1, n: "AAAA", c: "AAAA" });
      await go(a);
    };
    await spoil();
    let texts = (await a.log()).map((l) => l.text);
    assert.deepEqual([texts.length, texts[0], texts.includes("Note 100")], [500, "Note 0", false]);
    await spoil();
    texts = (await a.log()).map((l) => l.text);
    assert.deepEqual([texts.length, texts[0]], [500, "Note 1"]);
  });

  await test("first sync of 1,000 items", async () => {
    const a = await phone();
    const photos = await a.fill(1000);
    await a.adoptSession(shared);
    assert((await a.join(PASS)).ok);
    await a.ctx.route(API + "/**", (r) => r.abort());
    await a.enable();
    await a.ctx.unroute(API + "/**");
    await a.p.evaluate(() => window.gc?.());
    const s = await a.measured();
    settled(s);
    assert.deepEqual(cloudCounts(), counts(1000, 1000, photos));
    const mb = (n) => (n / 1048576).toFixed(1) + " MB";
    console.log(`  first sync: 1000 items, ${photos} photos, ${(s.ms / 1000).toFixed(0)} s, JS heap ${mb(s.before)} before, ${mb(s.peak)} at its peak`);
  });

  // Random edits on both phones over a connection that fails before or after
  // the server acts, with the app killed mid-run. SEED repeats a run.
  for (let round = 0; round < Number(process.env.ROUNDS || 3); round++) {
    let seed = Number(process.env.SEED || Date.now() % 1e9) + round;
    await test("random edits over a failing connection converge, seed " + seed, async () => {
      const rnd = (n) => ((seed = (Math.imul(seed, 1103515245) + 12345) >>> 0), (seed >>> 8) % n);
      const a = await synced(),
        b = await synced();
      let bad = true,
        word = 0;
      // Text a phone had in front of it when it edited or deleted the item. It
      // was replaced on purpose, even if its own phone still has it queued.
      const replaced = new Set();
      for (const f of [a, b])
        await f.ctx.route(API + "/**", async (r) => {
          const luck = bad && r.request().method() !== "OPTIONS" ? rnd(12) : 9;
          if (luck === 0) return r.abort();
          if (luck === 1) {
            await r.fetch().catch(() => {});
            return r.abort();
          }
          return r.fallback();
        });
      for (let i = 0; i < 45; i++) {
        const f = rnd(2) ? a : b;
        const v = await f.vault();
        const ids = Object.keys(v.items).sort();
        const id = ids[rnd(ids.length || 1)];
        const what = rnd(10);
        if (id && what >= 2 && what <= 5) replaced.add(v.items[id].notes);
        if (!id || what < 2) await f.add("R" + i, rnd(3), { notes: "w" + ++word });
        else if (what < 5) await f.edit(id, { notes: "w" + ++word });
        else if (what === 5) await f.drop(id);
        else if (what === 6 && !v.items[id].shots.includes(null))
          await f.rephoto(id, v.items[id].shots.map((_, k) => k).reverse().slice(rnd(2)), rnd(2));
        else if (what === 7) {
          await f.fire();
          await f.p.waitForTimeout(rnd(120));
          await f.p.reload();
        } else await f.syncNow();
      }
      const unsent = [...(await a.unsent()), ...(await b.unsent())];
      bad = false;
      for (let i = 0; i < 4; i++) for (const f of [a, b]) await f.syncNow();
      await go(a, b);
      // Only now may deleted photos go, and with them nothing anybody lists.
      await purge(a, b);
      await go(a, b, a, b);
      const v = await agree(a, b);
      const notes = Object.values(v.items).map((i) => i.notes);
      assert.deepEqual(unsent.filter((n) => !notes.includes(n) && !replaced.has(n)), [], "an unsent edit was lost");
      const c = cloudCounts();
      assert.deepEqual([c.items, c.photos, c.live, c.objects], [notes.length, v.photos, v.photos, v.photos]);
      for (const f of [a, b])
        assert.deepEqual((await codes(f)).filter((x) => ["damaged", "stale", "flag", "photo-lost"].includes(x)), []);
    });
  }

  await test("Settings: set up, sync, turn off", async () => {
    const f = await phone("/");
    const { p } = f;
    const button = (name) => p.getByRole("button", { name, exact: true });
    await p.getByText("Scan", { exact: true }).first().click();
    await p.getByText("Enter manually", { exact: true }).click();
    await p.getByLabel("Name", { exact: true }).fill("Panel item");
    await button("Save item").click();
    await p.locator(".sheet").waitFor({ state: "detached" });
    await p.getByLabel("Settings").click();
    await button("Set up cloud sync").click();
    await p.getByLabel("Email").fill(owner.email);
    await p.getByLabel("Password", { exact: true }).fill("wrong wrong");
    await button("Sign in").click();
    await p.getByRole("alert").filter({ hasText: "not accepted" }).waitFor();
    await p.getByLabel("Password", { exact: true }).fill(owner.password);
    await button("Sign in").click();
    await button("Generate one for me").click();
    await button("Continue").click();
    await p.getByRole("alert").filter({ hasText: "Store the passphrase" }).waitFor();
    await p.getByLabel("I have stored this passphrase somewhere safe").check();
    await button("Continue").click();
    await p.getByRole("row", { name: "Only on this phone 1 0" }).waitFor();
    if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + "/sync-confirm.png" });
    await button("Merge and turn on").click();
    await p.getByText("Up to date").waitFor();
    await p.getByText("Cloud storage: 1 of 5000 items").waitFor();
    await p.getByText("Up to date").scrollIntoViewIfNeeded();
    if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + "/sync-on.png" });
    assert.deepEqual(cloudCounts(), counts(1, 1, 0));
    // A restart resumes by itself, and a local change is sent without asking.
    await p.reload();
    await p.getByText("Collection", { exact: true }).first().click();
    await p.getByText("Panel item", { exact: true }).first().click();
    const rev = sql("select rev from vault_items");
    await p.getByLabel("Name", { exact: true }).fill("Panel edited");
    await button("Save item").click();
    for (let i = 0; i < 40 && sql("select rev from vault_items") === rev; i++) await p.waitForTimeout(250);
    assert.notEqual(sql("select rev from vault_items"), rev);
    await p.getByLabel("Settings").click();
    await button("Turn sync off").click();
    await button("Turn sync on").click();
    await p.getByText("Up to date").waitFor();
    assert.equal(cloudCounts().items, 1);
    await button("Disconnect this phone").click();
    await p.getByText(/compared with the cloud as a new phone/).waitFor();
    if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + "/sync-leave.png" });
    await button("Disconnect").click();
    await button("Set up cloud sync").click();
    await p.getByLabel("Email").fill(owner.email);
    await p.getByLabel("Password", { exact: true }).fill(owner.password);
    await button("Sign in").click();
    await button("Forgotten it? Reset cloud copy").waitFor();
    await button("Cancel").click();
    // The forgotten-passphrase reset, with sync off, then the one with it on.
    const wipe = async () => {
      await p.getByLabel("Type RESET to confirm").fill("RESET");
      await button("Delete cloud copy").click();
      await button("Set up cloud sync").waitFor();
      assert.equal(sql("select count(*) from vault_meta"), "0");
    };
    await button("Set up cloud sync").click();
    await button("Forgotten it? Reset cloud copy").click();
    await wipe();
    await button("Set up cloud sync").click();
    await p.getByLabel(/^Sync passphrase|^New passphrase|^Passphrase/).first().fill(PASS);
    await p.getByLabel(/again|repeat|confirm/i).first().fill(PASS);
    await button("Continue").click();
    await button("Merge and turn on").click();
    await p.getByText("Up to date").waitFor();
    assert.equal(cloudCounts().items, 1);
    await button("Reset cloud copy").click();
    await wipe();
  });

  console.log(`sync tests passed: ${passed}, failed: ${failed}`);
  if (failed) process.exitCode = 1;
} finally {
  await browser.close();
  await server.close();
  if (owner) {
    sql(`update private.limits set ${LIMITS}`);
    await wipeCloud();
    await admin("/rest/v1/rpc/admin_set_owner", "POST", { p_uid: null });
  }
  for (const u of users) await admin("/auth/v1/admin/users/" + u.id, "DELETE");
}
