// "Ask Claude" with the key on the owner's server, in a build of its own that has a
// cloud project: a stand-in for Supabase on this machine, which answers as the
// contract for the function says and records every request, preflights included.
// The Android shell has a stand-in too. No Docker, no account and no real key.
import { chromium } from "playwright";
import { build, preview } from "vite";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 4198,
  CLOUD = 4199;
const root = "http://127.0.0.1:" + PORT,
  cloudUrl = "http://127.0.0.1:" + CLOUD;
// Made up, in the form a build accepts.
const KEY = "sb_publishable_" + "A".repeat(22) + "_" + "b".repeat(8);

// ---- The server --------------------------------------------------------------------
const OWNER = { id: "11111111-1111-4111-8111-111111111111", email: "owner@example.com" },
  OTHER = { id: "22222222-2222-4222-8222-222222222222", email: "other@example.com" };
const PASSWORD = "a made-up password";
const hits = [];
// Access tokens that are good, refresh tokens that are good, by user.
const access = new Map(),
  renewals = new Map();
let serial = 0,
  refreshAnswer = null, // replaces the answer to a renewal
  stateAnswer = null, // replaces the answer about the month
  stateQueue = [], // the same, for one request each
  reply = null, // the function's answer: { status, body, headers, drop }, or a function
  gate = null,
  epoch = null,
  kdf = null,
  check = null,
  rev = 0;
const FRESH = { month: "2027-01", spent: 0, requests: 0, budget: 5000000000 };
let month = { ...FRESH };
const session = (user) => {
  const access_token = "access-" + ++serial,
    refresh_token = "refresh-" + serial;
  access.set(access_token, user);
  renewals.set(refresh_token, user);
  return { access_token, refresh_token, expires_in: 3600, user };
};
function answer(path, body, user) {
  if (path.startsWith("/auth/v1/token?grant_type=password")) {
    const who = [OWNER, OTHER].find((u) => u.email === body.email);
    return who && body.password === PASSWORD
      ? { body: session(who) }
      : { status: 400, body: { code: 400, error_code: "invalid_credentials" } };
  }
  if (path.startsWith("/auth/v1/token?grant_type=refresh_token")) {
    if (refreshAnswer) return refreshAnswer;
    const who = renewals.get(body.refresh_token);
    renewals.delete(body.refresh_token);
    return who
      ? { body: session(who) }
      : { status: 400, body: { code: 400, error_code: "refresh_token_not_found" } };
  }
  if (!user) return { status: 401, body: { message: "no session" } };
  if (path.startsWith("/auth/v1/logout")) return { status: 204 };
  if (path === "/functions/v1/ask-claude")
    return typeof reply === "function" ? reply(body, user) : reply;
  const name = path.replace("/rest/v1/rpc/", "");
  if (user !== OWNER) return { status: 403, body: { code: "42501", message: "not the owner" } };
  const usage = { items: 0, item_rows: 0, photos: 0, photo_rows: 0, photo_bytes: 0, photo_budget: 9e8, max_items: 5000, max_rows: 9000 };
  switch (name) {
    case "claude_state":
      return stateQueue.shift() || stateAnswer || { body: month };
    case "claude_set_budget":
      if (stateAnswer) return stateAnswer;
      if (body.p_budget >= 0 && body.p_budget <= 5e10) month = { ...month, budget: body.p_budget };
      return { body: month };
    case "vault_open":
      return { body: { epoch, kdf, key_check: check, usage } };
    case "vault_init":
      epoch = "33333333-3333-4333-8333-333333333333";
      kdf = body.p_kdf;
      check = body.p_key_check;
      return { body: { status: "ok", epoch } };
    case "pull_items":
    case "pending_photos":
    case "photo_status":
      return { body: { status: "ok", rows: [], more: false } };
    // As if the cloud had every photo already, so that Storage is not needed.
    case "push_photo":
      return { body: { status: "ok", rev: ++rev, uploaded: true } };
    case "push_item":
      return { body: { status: "ok", rev: ++rev } };
    case "vault_usage":
      return { body: { status: "ok", ...usage } };
  }
  return { status: 404, body: { code: "PGRST202" } };
}
const cloud = createServer(async (req, res) => {
  const parts = [];
  for await (const c of req) parts.push(c);
  const raw = Buffer.concat(parts).toString();
  const hit = { method: req.method, path: req.url, headers: req.headers, raw };
  hits.push(hit);
  // Only the app's page may read an answer, as the contract has it.
  const cors = {
    "access-control-allow-origin": root,
    "access-control-allow-headers": "authorization, apikey, content-type",
    "access-control-allow-methods": "POST, GET, DELETE",
    "cache-control": "no-store",
    // Chrome itself repeats a request, a POST too, if a connection it was using again
    // closes before any answer. Without reuse, only what the app sends is counted.
    connection: "close",
  };
  if (req.method === "OPTIONS") return res.writeHead(204, cors).end();
  hit.body = raw ? JSON.parse(raw) : null;
  const user = access.get((req.headers.authorization || "").replace("Bearer ", ""));
  const out = answer(req.url, hit.body, user);
  await out.wait;
  if (req.url.startsWith("/functions/")) await gate;
  if (out.hang) return;
  if (out.drop) return req.socket.destroy();
  res.writeHead(out.status || 200, { ...cors, "content-type": "application/json", ...out.headers });
  res.end(out.text ?? (out.body === undefined ? "" : JSON.stringify(out.body)));
});
await new Promise((done) => cloud.listen(CLOUD, "127.0.0.1", done));
const asked = () => hits.filter((h) => h.method === "POST" && h.path.startsWith("/functions/"));
const to = (part) => hits.filter((h) => h.method !== "OPTIONS" && h.path.includes(part));
const OUT = {
  name: "Pikachu",
  number: "025",
  printed_total: "165",
  set_name: "151",
  confidence: "high",
  wear: ["whitening along the top edge"],
};
// Every photo answered, and so charged for.
const paid = [];
const ok = (over = {}, more = {}) => (body) => {
  paid.push(body.image);
  month = { ...month, requests: month.requests + 1, spent: month.spent + 10000000 };
  return { body: { status: "ok", model: "claude-opus-5-6", output: { ...OUT, ...over }, state: month, ...more } };
};
const says = (status, more) => () => ({ body: { status, state: month, ...more } });

// ---- The build and the page -----------------------------------------------------------
const outDir = await mkdtemp(join(tmpdir(), "holovault-server-"));
process.env.HOLO_CLOUD = "env";
process.env.HOLO_CLOUD_URL = cloudUrl;
process.env.HOLO_CLOUD_KEY = KEY;
const config = { logLevel: "error", build: { outDir, emptyOutDir: true } };
await build(config);
const html = await readFile(join(outDir, "index.html"), "utf8");
assert(html.includes("connect-src 'self' " + cloudUrl), "the build names another cloud");
assert(!/supabase\.co|anthropic/i.test(html));
const server = await preview({ ...config, preview: { host: "127.0.0.1", port: PORT, strictPort: true } });
const browser = await chromium.launch({ channel: "chrome", headless: true });
let passed = 0;
const done = (name) => {
  passed++;
  console.log("  ok", name);
};
const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const p = await ctx.newPage();
p.setDefaultTimeout(20000);
const errors = [],
  elsewhere = [];
let sdkLoads = 0;
const cloudCode = [];
p.on("pageerror", (e) => errors.push(String(e)));
p.on("request", (r) => {
  if (/\/claudesdk-[^/]*\.js$/.test(r.url())) sdkLoads++;
  if (/\/(cloud|sync|synccrypto)-[^/]*\.js$/.test(r.url())) cloudCode.push(r.url().split("/").at(-1));
});
await ctx.route(
  (url) => ![root, cloudUrl].includes(url.origin) && /^https?:$/.test(url.protocol),
  (route) => {
    elsewhere.push(route.request().url());
    return route.abort();
  },
);

// The shell. `heard` has every message about Claude.
let shell = { key: false, month: "2027-01", spent: 0, requests: 0, budget: 5000000000 },
  shellGate = null;
const heard = [];
await ctx.exposeFunction("shellHears", async (text) => {
  const m = /^claude:([a-z]+):([0-9a-f]{16})(?::(.*))?$/s.exec(text);
  if (!m) return null;
  const [, verb, id] = m;
  heard.push(verb);
  let out = shell;
  if (verb === "key") out = shell = { ...shell, key: !shell.key };
  if (verb === "send") {
    await shellGate;
    out = {
      status: 200,
      requestId: "req_1",
      retryAfter: "",
      body: JSON.stringify({
        id: "msg_1",
        type: "message",
        role: "assistant",
        model: "claude-opus-5-6",
        content: [{ type: "text", text: JSON.stringify(OUT) }],
        stop_reason: "end_turn",
        usage: { input_tokens: 2300, output_tokens: 90 },
      }),
      state: shell,
    };
  }
  return "claude:" + verb + ":" + id + ":" + JSON.stringify(out);
});
await ctx.addInitScript(() => {
  // With window.hurry set, the long wait for the function is a short one. The pause
  // after "slow down" always is.
  const later = window.setTimeout;
  window.setTimeout = (fn, ms, ...rest) =>
    later(fn, window.hurry && ms === 240000 ? 200 : ms === 30000 ? 1200 : ms, ...rest);
  addEventListener("load", () => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = async (e) => {
      const out = await window.shellHears(String(e.data));
      if (out) port1.postMessage(out);
    };
    window.postMessage("vault", "*", [port2]);
  });
});
p.on("dialog", (d) => d.accept());

const button = (name) => p.getByRole("button", { name, exact: true });
const field = (label) => p.getByLabel(label, { exact: true });
const text = (t) => p.getByText(t, { exact: true });
const panel = p.getByRole("region", { name: "Card match" });
const read = p.getByRole("region", { name: "What Claude read" });
const sendIt = button("Send this photo to Claude");
const warned = panel.locator(".askClaude .idWarn");
const reading = button("Claude is reading the photo");
const places = p.getByRole("group", { name: "Where your Anthropic key is kept" });
const place = (name) => places.getByRole("button", { name });
const signInButton = button("Sign in to your server");
const signedIn = text("Signed in to your server");
const signedOutNote = text("You have been signed out of your server. Sign in again to use Claude.");
// Reads or changes one table without going through the app.
const table = (name) =>
  p.evaluate(
    (name) =>
      new Promise((ok) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const db = e.target.result;
          db.transaction(name).objectStore(name).getAll().onsuccess = (g) => {
            db.close();
            ok(g.target.result.map(({ blob, enc, mac, ...r }) => r));
          };
        };
      }),
    name,
  );
const change = (name, id, fields) =>
  p.evaluate(
    ([name, id, fields]) =>
      new Promise((ok) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const db = e.target.result,
            tx = db.transaction(name, "readwrite"),
            s = tx.objectStore(name);
          s.get(id).onsuccess = (g) => s.put({ ...g.target.result, ...fields, id });
          tx.oncomplete = () => (db.close(), ok());
        };
      }),
    [name, id, fields],
  );
const kept = async (id) => (await table("syncstate")).find((r) => r.id === id);
// Until something is so: an IndexedDB row or a request can trail the screen.
async function until(what, good) {
  for (let i = 0; i < 200; i++) {
    if (await good()) return;
    await p.waitForTimeout(25);
  }
  assert.fail("never happened: " + what);
}
const picture = (shade) =>
  p.evaluate(async (shade) => {
    const c = document.createElement("canvas");
    c.width = 1074;
    c.height = 1500;
    const g = c.getContext("2d");
    g.fillStyle = shade;
    g.fillRect(0, 0, 1074, 1500);
    const blob = await new Promise((ok) => c.toBlob(ok, "image/png"));
    return [...new Uint8Array(await blob.arrayBuffer())];
  }, shade);
const closed = () => p.locator(".sheet").waitFor({ state: "detached" });
const close = async () => {
  await field("Close").click();
  await closed();
};
async function capture(shade, name) {
  const buffer = Buffer.from(await picture(shade));
  await button("Scan").click();
  await button("Enter manually").click();
  await p
    .locator(".sheet .links input[type=file]")
    .first()
    .setInputFiles({ name: "card.png", mimeType: "image/png", buffer });
  await button("Identify card").waitFor();
  if (!name) return;
  await field("Name").fill(name);
  await button("Save item").click();
  await closed();
}
const identify = async () => {
  await button("Identify card").click();
  await panel.waitFor({ timeout: 60000 });
};
const openItem = async (name) => {
  await button("Collection").click();
  await text(name).first().click();
  await button("Identify card").waitFor();
  await identify();
};
const settings = async () => {
  await field("Settings").click();
  await p.locator("h2", { hasText: /^Claude$/ }).waitFor();
};
const inSettings = async (run) => {
  await settings();
  await run();
  await close();
};
const signIn = async (who = OWNER, password = PASSWORD) => {
  await field("Email").fill(who.email);
  await field("Password").fill(password);
  await signInButton.click();
};
const signOut = async () => {
  await button("Sign out of your server").click();
  await button("Sign out of both").click();
  await signInButton.waitFor();
};
const reload = async () => {
  await p.reload();
  await p.locator("nav").waitFor();
};
const shot = async (name) => {
  if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + "/server-" + name + ".png" });
};
const fits = async () => {
  for (const width of [360, 390]) {
    await p.setViewportSize({ width, height: 844 });
    assert(await p.evaluate(() => {
      const s = document.querySelector(".sheet");
      return s.scrollWidth <= s.clientWidth;
    }), "the sheet scrolls sideways");
  }
  const low = await p.locator(".sheet button:visible, .sheet input:visible").evaluateAll((l) =>
    l.map((e) => [e.textContent, e.getBoundingClientRect().height]).filter(([, h]) => h && h < 44));
  assert.deepEqual(low, []);
};

try {
  await p.goto(root);
  await p.locator("nav").waitFor();
  // The daily price check has run, so any request seen from here on is ours.
  await change("meta", "checked", { time: Date.now() });
  await reload();
  elsewhere.length = 0;

  // ---- Nothing chosen, nobody signed in ----
  await capture("#5a4a3c", "First");
  for (const tab of ["Home", "Collection", "Market", "Alerts"]) await button(tab).click();
  await openItem("First");
  await p.waitForTimeout(300);
  assert.equal(await panel.getByText(/Claude|Anthropic/).count(), 0);
  await close();
  heard.length = 0;
  await settings();
  assert.deepEqual(
    await places.locator("b").allInnerTexts(),
    ["On your server", "On this phone"],
  );
  assert.equal(await places.locator("[aria-pressed=true]").count(), 0);
  await text("Set up cloud sync").waitFor();
  await close();
  await reload();
  await p.waitForTimeout(1000);
  assert.deepEqual([cloudCode, hits], [[], []]);
  done("with nothing chosen and sync never on, no cloud code is loaded and no request made");
  await settings();
  assert.equal(await button("Enter key").count(), 0);
  assert.equal(await signInButton.count(), 0);
  await place(/^On your server/).click();
  await signInButton.waitFor();
  await p.getByText(/This does not turn cloud sync on, and nothing in your collection is uploaded/).waitFor();
  assert.equal(await button("Enter key").count(), 0);
  await places.scrollIntoViewIfNeeded();
  await shot("signin");
  await fits();
  await close();
  await openItem("First");
  await p.waitForTimeout(300);
  assert.equal(await panel.getByText(/Claude|Anthropic/).count(), 0);
  await close();
  await reload();
  await settings();
  assert.equal(await place(/^On your server/).getAttribute("aria-pressed"), "true");
  await p.waitForTimeout(500);
  await close();
  assert.deepEqual([cloudCode, hits], [[], []]);
  done("nothing reaches the cloud host before signing in, whatever is opened");

  // ---- Signing in ----
  await settings();
  await signIn(OWNER, "wrong");
  await text("That email and password were not accepted.").waitFor();
  assert.equal(await field("Email").inputValue(), OWNER.email);
  await signIn(OTHER);
  await text("This account is not the owner of your server, so it is of no use here.").waitFor();
  await until("the stranger is signed out", async () => to("/logout").length === 1);
  assert.equal(await kept("auth:session"), undefined);
  assert.equal(await signedOutNote.count(), 0);
  hits.length = heard.length = 0;
  await signIn();
  await signedIn.waitFor();
  // So the names looked for above are the right ones.
  assert.deepEqual(cloudCode.map((f) => f.split("-")[0]), ["cloud"]);
  await p.getByText(/^Ask Claude uses the key kept on your server\. If none is set there yet, the first photo you send will say so\.$/).waitFor();
  assert.equal(await p.getByText(/holds no key|key is on your server|still kept on this phone/).count(), 0);
  await p.getByText(/January 2027: 0 requests, US\$0.00 of US\$5.00 counted. This is your server’s own count/).waitFor();
  await p.getByText(OWNER.email, { exact: true }).waitFor();
  assert.equal(await field("Password").count(), 0);
  await places.scrollIntoViewIfNeeded();
  await shot("signed-in");
  await fits();
  // Sync is as it was: not set up, its code not loaded, nothing queued.
  const off = async () => {
    await text("Set up cloud sync").waitFor();
    assert.equal(await kept("config"), undefined);
    assert.equal(await kept("keys"), undefined);
    assert.deepEqual(await table("outbox"), []);
    assert.deepEqual(to("/storage/"), []);
    assert.deepEqual(to("vault_"), []);
    assert.deepEqual(to("push_"), []);
  };
  await off();
  await close();
  await capture("#604a3c", "Second");
  await reload();
  await settings();
  await signedIn.waitFor();
  await p.getByText(/0 requests/).waitFor();
  await off();
  assert.deepEqual(
    [...new Set(hits.filter((h) => h.method !== "OPTIONS").map((h) => h.path))],
    ["/auth/v1/token?grant_type=password", "/rest/v1/rpc/claude_state"],
  );
  done("signing in only signs in: no sync, no vault, nothing uploaded");

  // ---- The budget and the model ----
  const budget = field("Monthly budget in US dollars");
  await budget.fill("2.5");
  await button("Save budget").click();
  await p.getByText(/US\$0.00 of US\$2.50/).waitFor();
  assert.deepEqual(to("claude_set_budget").map((h) => h.body), [{ p_budget: 2500000000 }]);
  const models = p.getByRole("group", { name: "Model" });
  assert.equal(await models.locator("[aria-pressed=true] b").innerText(), "Opus 5.6");
  await close();
  done("the budget is the server's");

  // ---- A reading ----
  await openItem("First");
  await panel
    .getByText("Sends this photo through your own server to Anthropic, and nothing else about the item. About 1 US cent a photo with Opus 5.6.")
    .waitFor();
  await shot("offer");
  assert.equal(asked().length, 0);
  reply = ok();
  await sendIt.click();
  await read.waitFor();
  assert.deepEqual(await read.locator("dd").allInnerTexts(), ["Pikachu", "025/165", "151", "high"]);
  await read.getByText("Read by Claude Opus 5.6").waitFor();
  await button("Add to notes: whitening along the top edge").waitFor();
  assert.equal(await field("Number on the card").inputValue(), "025/165");
  const [first] = asked();
  assert.deepEqual(Object.keys(first.body), ["model", "image", "asked"]);
  assert.equal(first.body.model, "claude-opus-5-6");
  assert.equal(first.body.asked, 1);
  assert.equal(first.headers.apikey, KEY);
  assert.match(first.headers.authorization, /^Bearer access-\d+$/);
  assert.equal(first.headers["content-type"], "application/json");
  const jpeg = Buffer.from(first.body.image, "base64");
  assert.equal(jpeg.toString("base64"), first.body.image);
  assert.equal(jpeg.readUInt16BE(0), 0xffd8);
  assert(!/Exif|http/.test(jpeg.toString("latin1")));
  const size = await p.evaluate(async (data) => {
    const img = await createImageBitmap(new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]));
    return [img.width, img.height];
  }, first.body.image);
  assert.equal(Math.max(...size), 1400);
  await close();
  await openItem("First");
  await read.waitFor();
  await close();
  await inSettings(() => p.getByText(/January 2027: 1 request, US\$0.01 of US\$2.50/).waitFor());
  assert.equal(asked().length, 1);
  // Settings asks what the phone still holds. Nothing else is said to the shell.
  assert.deepEqual(heard.filter((v) => v !== "state"), []);
  assert.equal(sdkLoads, 0);
  done("a photo goes through the function, in exactly the agreed form, and the shell hears nothing");

  // ---- Every other answer ----
  await openItem("Second");
  const LOW = "Your credit balance is <b>too low</b>.";
  const theirs = (code, message = "") => says("anthropic", { code, type: "api_error", message });
  const http = (status, body, headers) => ({ status, body, headers });
  const STOPPED = /so the photo was not sent to Anthropic and nothing was charged\./,
    MAYBE = /may still be charged/,
    AGAIN = /Sending it again can be charged again\.$/,
    PAID = /The photo was sent and is charged\./,
    UNREAD = /The photo was sent but not read, and should not be charged\./;
  const cases = [
    [http(403, { error: "not_owner" }), /not the owner of your server/, STOPPED],
    [http(400, { error: "bad_request" }), /could not accept this photo/, STOPPED],
    [http(413, { error: "too_large" }), /too large for your server/, STOPPED],
    [http(409, { error: "version", asked: 2 }), /different versions.*Update the older/, STOPPED],
    [http(404, { code: "NOT_FOUND" }), /not set up to read photos yet/, STOPPED],
    [http(429, {}, { "retry-after": "60" }), /Supabase is limiting requests/, STOPPED],
    [http(540, {}), /project is paused.*Wake it in the Supabase dashboard/, STOPPED],
    [http(402, {}), /limit of its plan/, STOPPED],
    [http(503, { error: "server" }), /own sign-in or database did not answer.*You are still signed in/, STOPPED],
    [http(503, { code: "BOOT_ERROR" }), /Your server had a problem/, MAYBE],
    [http(500, { error: "server" }), /Your server had a problem/, MAYBE],
    [http(500, {}), /Your server had a problem/, MAYBE],
    [http(546, {}), /Your server had a problem/, MAYBE],
    [says("budget"), /budget of US\$2\.50 is left/, STOPPED],
    [says("busy"), /still reading another photo/, STOPPED],
    [says("slow_down"), /too many photos in a short time/, STOPPED],
    [says("failed"), /No complete answer/, MAYBE],
    [{ body: { status: "unavailable" } }, /no Anthropic key yet/, STOPPED],
    [says("refusal"), /declined to read/, PAID],
    [says("cut"), /cut short/, PAID],
    [says("schema"), /not in the form/, PAID],
    [says("stopped"), /stopped before it had finished/, PAID],
    [says("ok", { model: "claude-opus-5-6", output: { ...OUT, confidence: "sure" } }), /not in the form/, PAID],
    [says("ok"), /not in the form/, PAID],
    [theirs(401), /did not accept the key on your server/, UNREAD],
    [theirs(402), /billing problem/, UNREAD],
    [theirs(403), /not allowed to use this/, UNREAD],
    [theirs(404), /not available to the key/, UNREAD],
    [theirs(413), /too large for Anthropic/, UNREAD],
    [theirs(429), /reached a limit for the key/, UNREAD],
    [theirs(400, LOW), /could not accept this request.*Anthropic said: “Your credit balance is <b>too low<\/b>\.”$/, UNREAD],
    [theirs(529), /not available at the moment/, MAYBE],
    [says("something new"), /not one this app understands/, MAYBE],
    [{ body: {} }, /not one this app understands/, MAYBE],
    [{ text: "null" }, /not one this app understands/, MAYBE],
    [{ text: "<html>" }, /Your server had a problem/, MAYBE],
    [{ text: "" }, /not one this app understands/, MAYBE],
    [{ drop: true }, /No complete answer/, MAYBE],
  ];
  for (const [out, ...wants] of cases) {
    const n = asked().length,
      counted = to("claude_state").length;
    reply = out;
    await sendIt.click();
    await warned.filter({ hasText: wants[0] }).waitFor();
    const words = (await warned.innerText()).trim();
    for (const want of wants) assert.match(words, want);
    // No totals came with it, and money may have been set aside: they are asked for.
    if (wants.includes(MAYBE) && !/not available at the moment/.test(words)) {
      assert.match(words, AGAIN);
      if (typeof out !== "function")
        await until("the totals are asked for", () => to("claude_state").length > counted);
    }
    assert.doesNotMatch(words, /undefined|null|NaN|\[object/);
    assert.equal(await warned.locator("b").count(), 0);
    assert.equal(asked().length, n + 1, "sent again: " + words);
    assert(await sendIt.isEnabled());
  }
  await shot("refusal");
  await p.evaluate(() => (window.hurry = true));
  reply = { hang: true };
  let n = asked().length;
  await sendIt.click();
  await warned.filter({ hasText: "No answer came back in time. The photo may still be charged." }).waitFor();
  await p.evaluate(() => (window.hurry = false));
  assert.equal(asked().length, n + 1);
  await ctx.setOffline(true);
  await sendIt.click();
  await warned.filter({ hasText: "You are offline, so nothing was sent." }).waitFor();
  await ctx.setOffline(false);
  assert.equal(asked().length, n + 1);
  const rows = await table("checks");
  assert.equal(rows.filter((r) => Object.keys(r.answers || {}).length).length, 1);
  assert.equal(await read.count(), 0);
  done("each answer in the contract has its sentence, says what it cost, and is not asked twice");

  // ---- A 401 is renewed once ----
  const good = ok();
  reply = (body, user) => (asked().length === n + 1 ? { status: 401, body: {} } : good(body, user));
  n = asked().length;
  let renewed = to("grant_type=refresh_token").length;
  await sendIt.click();
  await read.waitFor();
  assert.equal(asked().length, n + 2);
  assert.equal(asked().at(-1).raw, asked().at(-2).raw);
  assert.notEqual(asked().at(-1).headers.authorization, asked().at(-2).headers.authorization);
  assert.equal(to("grant_type=refresh_token").length, renewed + 1);
  await close();
  // Renewal that cannot be had: the photo never left.
  await capture("#223344", "Third");
  await openItem("Third");
  await sendIt.waitFor();
  await change("syncstate", "auth:session", { expires_at: 0 });
  refreshAnswer = { status: 500, body: {} };
  n = asked().length;
  await sendIt.click();
  await warned.filter({ hasText: "Your server could not be reached, so nothing was sent." }).waitFor();
  assert.equal(asked().length, n);
  refreshAnswer = null;
  done("a 401 is renewed once and asked once more, and a failed renewal sends nothing");

  // ---- A session that ends ----
  await field("Number on the card").fill("4/102");
  access.clear();
  renewals.clear();
  await sendIt.click();
  await warned.filter({ hasText: /^ *You are no longer signed in to your server, so the photo was not sent/ }).waitFor();
  assert.equal(await sendIt.count(), 0);
  assert.equal(await field("Number on the card").inputValue(), "4/102");
  assert.equal(asked().length, n);
  await close();
  await settings();
  await signedOutNote.waitFor();
  await signInButton.waitFor();
  await signIn();
  await signedIn.waitFor();
  assert.equal(await signedOutNote.count(), 0);
  // And while Settings is open, with something typed.
  await p.getByText(/of US\$2.50/).waitFor();
  await budget.fill("7.25");
  access.clear();
  renewals.clear();
  await button("Save budget").click();
  await signedOutNote.waitFor();
  assert.equal(await field("Email").inputValue(), OWNER.email);
  await shot("ended");
  await field("Password").fill(PASSWORD);
  await signInButton.click();
  await signedIn.waitFor();
  assert.equal(await budget.inputValue(), "7.25");
  assert.equal(month.budget, 2500000000);
  // Refused even after a renewal, with the session still stored.
  stateAnswer = { status: 401, body: {} };
  await button("Save budget").click();
  await signedOutNote.waitFor();
  stateAnswer = null;
  await field("Password").fill(PASSWORD);
  await signInButton.click();
  await signedIn.waitFor();
  assert.equal(await budget.inputValue(), "7.25");
  done("a session that ends asks for a new sign-in, says why and keeps what was typed");

  // ---- A refusal that comes late ----
  // The renewed request is held, and meanwhile the owner signs out and perhaps in
  // again. What is then said of the old session is not about the new one.
  for (const back of [false, true]) {
    let release;
    const wait = new Promise((go) => (release = go));
    await close();
    const asks = to("claude_state").length;
    stateQueue.push({ status: 401, body: {} }, { status: 401, body: {}, wait });
    await settings();
    await until("the second request is held", () => to("claude_state").length === asks + 2);
    await signOut();
    if (back) {
      await signIn();
      await signedIn.waitFor();
    }
    release();
    await p.waitForTimeout(400);
    assert.equal(await signedOutNote.count(), 0);
    assert.equal(await signedIn.count(), back ? 1 : 0);
    if (!back) {
      await signIn();
      await signedIn.waitFor();
    }
  }
  await close();
  done("a late refusal of an old session is not held against a new one");

  // ---- The function is not there yet ----
  stateAnswer = { status: 404, body: { code: "PGRST202" } };
  await settings();
  await p.getByText(/^Your server is not set up for Claude yet/).waitFor();
  stateAnswer = null;
  await close();
  done("a server without the new part is said to be that");

  // ---- Across a change of mode ----
  // Settings asks what the phone still holds. Nothing else is said to the shell.
  assert.deepEqual(heard.filter((v) => v !== "state"), []);
  let open;
  gate = new Promise((go) => (open = go));
  reply = ok();
  n = asked().length;
  await openItem("Third");
  await sendIt.click();
  await until("the photo is on its way", () => asked().length === n + 1);
  await close();
  await openItem("Third");
  await reading.waitFor();
  await close();
  shell = { ...shell, key: true };
  await inSettings(async () => {
    await place(/^On this phone/).click();
    await text("Your key is set").waitFor();
    await p.getByText(/Android asks you to confirm a higher budget/).waitFor();
    assert.equal(await signedIn.count(), 0);
  });
  await openItem("Third");
  await reading.waitFor();
  open();
  gate = null;
  await read.waitFor();
  assert.equal(asked().length, n + 1);
  await close();
  // With the key on the phone the 0.7 way is taken, in this build as well.
  const before = hits.length;
  await capture("#334455", "Fourth");
  await openItem("Fourth");
  await panel.getByText(/to Anthropic under your key, and nothing else/).waitFor();
  shellGate = new Promise((go) => (open = go));
  await sendIt.click();
  await until("the shell is asked", () => heard.includes("send"));
  await close();
  await inSettings(async () => {
    await place(/^On your server/).click();
    await signedIn.waitFor();
    await p.getByText(/An Anthropic key is still kept on this phone as well/).waitFor();
  });
  await openItem("Fourth");
  await reading.waitFor();
  open();
  shellGate = null;
  await read.waitFor();
  await close();
  await reload();
  heard.length = 0;
  for (const name of ["Third", "Fourth"]) {
    await openItem(name);
    await read.waitFor();
    await close();
  }
  assert.equal(asked().length, n + 1);
  assert.deepEqual(hits.slice(before).filter((h) => !h.path.endsWith("/claude_state")), []);
  assert.deepEqual(heard, []);
  done("a request or an answer from one place counts in the other, and no photo goes twice");

  // ---- A key left on the phone ----
  await inSettings(async () => {
    await signedIn.waitFor();
    const left = button("Remove the key from this phone");
    await left.waitFor();
    await left.scrollIntoViewIfNeeded();
    await shot("left-behind");
    assert(!heard.includes("key"));
    await left.click();
    await left.waitFor({ state: "detached" });
    await text("Claude key removed").waitFor();
  });
  assert.equal(shell.key, false);
  assert.deepEqual([...new Set(heard)].sort(), ["key", "state"]);
  done("a key left on the phone is said after a restart, and removed by the shell's dialog");

  // ---- The kept answers cannot be looked through ----
  const unchecked = warned.filter({ hasText: /^ *HoloVault could not check whether this photo has been read before, so nothing was sent\./ });
  for (const at of ["server", "phone"]) {
    shell = { ...shell, key: at === "phone" };
    await p.evaluate((at) => localStorage.setItem("claudePlace", at), at);
    await reload();
    await p.evaluate(() => {
      const get = IDBObjectStore.prototype.get;
      window.mend = () => (IDBObjectStore.prototype.get = get);
      IDBObjectStore.prototype.get = function (key) {
        if (this.name === "checks" && String(key).startsWith("c:"))
          throw new DOMException("broken", "UnknownError");
        return get.call(this, key);
      };
    });
    const sent = [asked().length, heard.filter((v) => v === "send").length];
    await openItem("Third");
    await unchecked.waitFor();
    await sendIt.click();
    await unchecked.waitFor();
    await p.waitForTimeout(200);
    assert.deepEqual([asked().length, heard.filter((v) => v === "send").length], sent);
    await close();
    await p.evaluate(() => window.mend());
    await openItem("Third");
    await read.waitFor();
    assert.equal(await warned.count(), 0);
    await close();
  }
  await p.evaluate(() => localStorage.setItem("claudePlace", "server"));
  shell = { ...shell, key: false };
  done("when the kept answers cannot be read, nothing is sent from either place");

  // ---- Typed while the server was reading ----
  await capture("#445566", "Fifth");
  await openItem("Fifth");
  gate = new Promise((go) => (open = go));
  await sendIt.click();
  await reading.waitFor();
  await field("Name on the card").fill("My own words");
  open();
  gate = null;
  await read.waitFor();
  assert.equal(await field("Name on the card").inputValue(), "My own words");
  await close();
  done("a late answer does not replace what was typed meanwhile");

  // ---- Many cards at once ----
  // The items made so far have a name of their own and a plain photo, so neither the
  // phone nor the catalogue can place them: what "Identify cards" is for.
  const many = p.getByRole("dialog", { name: "Identify cards" }),
    askBox = many.getByRole("group", { name: "Ask Claude" }),
    offer = many.getByRole("button", { name: /^Send \d+ photos? to Claude$/ }),
    wrong = askBox.locator(".idWarn");
  const openMany = async () => {
    await button("Home").click();
    await p.getByRole("button", { name: /^Identify \d+ cards?/ }).click();
    await many.getByText(/^All \d+ read on this phone$/).waitFor({ timeout: 120000 });
  };
  for (const [k, shade] of ["#102030", "#203040", "#304050", "#405060"].entries()) await capture(shade, "Card " + (k + 1));
  await reload();
  heard.length = 0;
  cloudCode.length = hits.length = 0;
  let base = asked().length;
  await openMany();
  await offer.waitFor();
  // The ones already answered above are neither counted nor sent.
  const answered = (await table("checks")).filter((c) => c.answers?.["claude-opus-5-6"]).length,
    waiting = (await table("items")).length - answered;
  assert(answered >= 3);
  assert.equal(await offer.innerText(), "Send " + waiting + " photos to Claude");
  await askBox.getByText(/sent through your own server to Anthropic one at a time, and nothing else about the items\. That is about [\d.]+ US cents in all with Opus 5\.6\./).waitFor();
  // Nothing that talks to the server is so much as loaded before a photo is sent.
  assert.deepEqual([hits, cloudCode], [[], []]);
  await shot("many-offer");
  // Each of these would be the same for every photo.
  for (const [out, want] of [
    [says("budget"), /Not enough of this month’s Claude budget/],
    [{ body: { status: "unavailable" } }, /no Anthropic key yet/],
    [{ status: 403, body: { error: "not_owner" } }, /not the owner of your server/],
    [{ status: 409, body: { error: "version", asked: 2 } }, /different versions/],
    [{ status: 404, body: {} }, /not set up to read photos yet/],
    [{ status: 540, body: {} }, /project is paused/],
    [{ status: 503, body: { error: "server" } }, /own sign-in or database did not answer/],
  ]) {
    const n = asked().length;
    reply = out;
    await offer.click();
    await wrong.filter({ hasText: want }).waitFor();
    assert.equal(asked().length, n + 1, "went on after " + want);
    assert.equal(await offer.innerText(), "Send " + waiting + " photos to Claude");
  }
  // Told to slow down: it waits, says so, and goes on by itself with the same photo.
  base = asked().length;
  const fine = ok();
  const wait = new Promise((go) => (open = go));
  reply = (...of) => {
    const k = asked().length - base;
    return k === 2 || k === 3 ? says("slow_down")(...of) : { ...fine(...of), ...(k > 3 && { wait }) };
  };
  await offer.click();
  await askBox.getByText("Asked to slow down. Waiting, then carrying on by itself").waitFor();
  await until("it stops to ask", () => asked().length >= base + 3);
  assert.equal(asked()[base + 1].raw, asked()[base + 2].raw);
  await until("it goes on", () => asked().length >= base + 4);
  await button("Stop after this photo").click();
  await askBox.getByText("Stopping after this photo").waitFor();
  open();
  await askBox.getByText(/^Stopped after 2 of \d photos$/).waitFor();
  const got = 2;
  assert.equal(asked().length, base + 4);
  assert.equal(await offer.innerText(), "Send " + (waiting - got) + (waiting - got === 1 ? " photo" : " photos") + " to Claude");
  // Stopped while waiting: at once, with nothing more sent.
  base = asked().length;
  reply = says("slow_down");
  await offer.click();
  await askBox.getByText("Asked to slow down. Waiting, then carrying on by itself").waitFor();
  await button("Stop after this photo").click();
  await askBox.getByText(/^Stopped after 0 of \d photos?$/).waitFor();
  await p.waitForTimeout(1500);
  assert.equal(asked().length, base + 1);
  // Stopped between a 401 and the repeat after it: the photo does not leave again.
  base = asked().length;
  const hold = new Promise((go) => (open = go));
  reply = { status: 401, body: {}, wait: hold };
  await offer.click();
  await until("it is sent", () => asked().length === base + 1);
  await button("Stop after this photo").click();
  open();
  await askBox.getByText(/^Stopped after 0 of \d photos?$/).waitFor();
  await p.waitForTimeout(500);
  assert.equal(asked().length, base + 1);
  // The session ends: said, and what was answered stays where it is.
  const byClaude = many.getByText("Name as you entered it, number read by Claude");
  const shown = await byClaude.count();
  access.clear();
  renewals.clear();
  await offer.click();
  await wrong.filter({ hasText: /You are no longer signed in to your server/ }).waitFor();
  await p.waitForTimeout(300);
  assert.equal(await offer.count(), 0);
  assert.equal(await byClaude.count(), shown);
  await close();
  assert.equal(new Set(paid).size, paid.length, "a photo was read twice");
  assert.deepEqual(heard.filter((v) => v !== "state"), []);
  assert.equal(sdkLoads, 1);
  await settings();
  await signIn();
  await signedIn.waitFor();
  await close();
  done("a batch stops for what would repeat, waits when told to slow down, and sends each photo once");

  // ---- Signing out, with sync off ----
  await settings();
  await button("Sign out of your server").click();
  await p.getByText(/so this signs this phone out of both\. Your collection is not affected\./).waitFor();
  await shot("leaving");
  await button("Stay signed in").click();
  await signOut();
  assert.equal(await signedOutNote.count(), 0);
  assert.equal(await kept("auth:session"), undefined);
  await until("the session is ended there too", () => to("/logout").length > 0);
  await close();
  hits.length = 0;
  await reload();
  await openItem("First");
  await p.waitForTimeout(200);
  assert.equal(await panel.getByText(/Claude|Anthropic/).count(), 0);
  await close();
  await inSettings(() => signInButton.waitFor());
  assert.deepEqual(hits, []);
  done("signing out says it is for both, and nothing is sent after it");

  // ---- With sync on ----
  await settings();
  await signIn();
  await signedIn.waitFor();
  await text("Set up cloud sync").click();
  const pass = "correct horse battery staple";
  await field("Sync passphrase").fill(pass);
  await field("Repeat sync passphrase").fill(pass);
  await button("Continue").click();
  await button("Merge and turn on").click({ timeout: 30000 });
  await text("Turn sync off").waitFor();
  const on = (await kept("config")).on;
  assert(on);
  await until("the items are sent", async () => to("push_item").length === (await table("items")).length);
  await until("the run ends", async () => (await kept("status")).state !== "syncing");
  await signOut();
  await text("You have been signed out. Sign in again to continue.").waitFor();
  assert.equal((await kept("config")).on, on);
  assert.deepEqual(Object.values(await kept("status")).includes("blocked"), true);
  await p.getByText("Cloud sync uses the same sign-in and carries on with it.").waitFor();
  await close();
  hits.length = 0;
  await capture("#556677", "While out");
  await p.waitForTimeout(3500);
  assert.deepEqual(hits, []);
  assert((await table("outbox")).some((e) => e.kind === "item"));
  await settings();
  // Only the account sync was set up with.
  await signIn(OTHER);
  await p.getByText(/^That is a different account from the one cloud sync uses/).waitFor();
  assert.equal(await kept("auth:session"), undefined);
  assert.deepEqual(to("vault_"), []);
  await signIn();
  await signedIn.waitFor();
  await until("sync carries on", () => to("push_item").length === 1);
  assert.equal((await kept("config")).on, on);
  assert.equal(await text("You have been signed out. Sign in again to continue.").count(), 0);
  done("with sync on, signing out stops it with its place kept, and signing in carries on");

  // ---- With sync paused ----
  await until("the run ends", async () => (await kept("status")).state !== "syncing");
  await text("Turn sync off").click();
  await text("Turn sync on").waitFor();
  const paused = await kept("config");
  assert.equal(paused.paused, true);
  await button("Sign out of your server").click();
  await p.getByText(/Cloud sync is off and stays off, and keeps its place\./).waitFor();
  await button("Sign out of both").click();
  await signInButton.waitFor();
  hits.length = 0;
  await signIn(OTHER);
  await p.getByText(/^That is a different account from the one cloud sync uses/).waitFor();
  await signIn();
  await signedIn.waitFor();
  await p.waitForTimeout(300);
  assert.deepEqual(await kept("config"), paused);
  assert.deepEqual(hits.filter((h) => /vault_|pull_|push_|storage/.test(h.path)), []);
  // And it can still be turned on again where it was.
  await text("Turn sync on").click();
  await text("Turn sync off").waitFor();
  const { on: _, ...again } = await kept("config"),
    { on: __, paused: ___, ...had } = paused;
  assert.deepEqual(again, { ...had, enabled: true });
  done("with sync paused, signing out and in leaves it paused with its place");

  // ---- Leaving sync signs out here ----
  await until("the run ends", async () => (await kept("status")).state !== "syncing");
  await text("Disconnect this phone").click();
  await p.getByText(/Ask Claude uses the same sign-in, so it is signed out too\./).waitFor();
  await button("Disconnect").click();
  await signedOutNote.waitFor();
  await text("Set up cloud sync").waitFor();
  assert.equal(await kept("config"), undefined);
  await close();
  done("disconnecting from sync signs out of both, and both say so");

  // ---- A phone that already had a key, and sync, before there was a choice ----
  await inSettings(async () => {
    await signIn();
    await signedIn.waitFor();
  });
  await p.evaluate(() => localStorage.removeItem("claudePlace"));
  shell = { ...shell, key: false };
  await reload();
  hits.length = 0;
  await capture("#667788", "Sixth");
  await openItem("Sixth");
  await p.waitForTimeout(300);
  assert.equal(await panel.getByText(/Claude|Anthropic/).count(), 0);
  await close();
  shell = { ...shell, key: true };
  await openItem("Sixth");
  await panel.getByText(/to Anthropic under your key/).waitFor();
  await close();
  await settings();
  await text("Your key is set").waitFor();
  assert.equal(await place(/^On this phone/).getAttribute("aria-pressed"), "true");
  await close();
  assert.deepEqual(hits, []);
  done("a sign-in made for sync is not a choice, and a key from 0.7 goes on working");

  assert.deepEqual(elsewhere, []);
  assert.deepEqual(errors, []);
  done("no other host was asked, and nothing went wrong unseen");
  console.log("Claude server tests passed: " + passed);
} catch (e) {
  if (process.env.SHOTS) await shot("failed");
  throw e;
} finally {
  await browser.close();
  await server.close();
  cloud.closeAllConnections();
  cloud.close();
  await rm(outDir, { recursive: true, force: true });
}
