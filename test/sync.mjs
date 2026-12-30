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
delete process.env.HOLO_CLOUD;
const server = await createServer({
  server: { host: "127.0.0.1", port: PORT, strictPort: true },
  logLevel: "error",
});
// .local/cloud.json would win over the environment, and names a real project.
assert.equal(JSON.parse(server.config.define.__CLOUD__)?.url, API, "refusing to run: this checkout is configured for another cloud");
await server.listen();
const browser = await chromium.launch({ channel: "chrome", headless: true });

let owner, stranger, shared;
const open = new Set();
async function phone(path = "/test/harness.html") {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  open.add(ctx);
  const p = await ctx.newPage();
  const seen = [];
  p.on("request", (r) => seen.push(r.method() + " " + r.url()));
  p.on("pageerror", (e) => console.log("  page error:", String(e).slice(0, 300)));
  p.on("console", (m) => m.type() === "error" && /Sync/.test(m.text()) && console.log("  page:", m.text().slice(0, 200)));
  await p.goto(home + path);
  const f = new Proxy(
    { ctx, p, seen, cloudCalls: () => seen.filter((u) => u.includes(API) && !u.startsWith("OPTIONS")) },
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
  assert(!JSON.stringify(x).includes("null"), "a photo is missing");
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
const codes = async (f) => (await f.log()).map((l) => l.code);
const names = (v) => Object.values(v.items).map((i) => i.name).sort();

let passed = 0,
  failed = 0;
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
    // Off and on again merges from scratch without duplicates.
    await b.edit(Object.keys(v.items)[0], { notes: "waiting" });
    assert.equal(await b.turnOff(), 1);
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
    assert.deepEqual((await codes(b)).sort(), ["both-deleted", "kept", "restored"]);
  });

  await test("photos: add, remove, reorder; an interrupted upload resumes; oversize is set aside", async () => {
    const a = await synced();
    const id = await a.add("Album", 3);
    await go(a);
    const b = await synced();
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
    assert.deepEqual(names(await (await synced()).vault()), ["Vanished"]);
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
    sql(`insert into vault_photos (owner, id, rev, bytes, sha256) select '${owner.id}', 'm' || n, nextval('private.rev'), 1, repeat('a', 64) from generate_series(1, 600) n`);
    await go(a);
    assert.equal(sql("select deleted from vault_photos where id='zz'"), "t");
    assert.equal(waiting().split(",").length, 601);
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
    await button("Set up cloud sync").waitFor();
    assert.equal(cloudCounts().items, 1);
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
