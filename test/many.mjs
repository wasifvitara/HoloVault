// "Identify cards" in the built app: many cards at once, with the real bundled OCR, the
// real matching and a stand-in for the Android shell. Every request to another host is
// refused and recorded. Needs a build: npm test makes one. The server's answers to a
// batch are in test/claude-server.mjs, which has a build with a cloud project.
import { chromium } from "playwright";
import { preview } from "vite";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const server = await preview({ preview: { host: "127.0.0.1", port: 4196, strictPort: true } });
const root = server.resolvedUrls.local[0];
let passed = 0;
const ok = (name) => {
  passed++;
  console.log("  ok", name);
};
const errors = [],
  calls = [];

// ---- The shell -----------------------------------------------------------------------
const STATE = { key: false, month: "2027-01", spent: 0, requests: 0, budget: 5000000000 };
let shell = { ...STATE },
  answer = null, // the next answer to a photo, or a function of how many were sent
  gate = null;
const photos = [],
  heard = [];
const OUT = {
  name: "Pikachu",
  number: "025",
  printed_total: "165",
  set_name: "151",
  confidence: "high",
  wear: [],
};
const reply = (over = {}, more = {}) => ({
  status: 200,
  requestId: "req_1",
  retryAfter: "",
  body: JSON.stringify({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-6",
    content: [{ type: "text", text: JSON.stringify({ ...OUT, ...over }) }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1300, output_tokens: 50 },
    ...more,
  }),
});
async function shellHears(text) {
  const m = /^claude:([a-z]+):([0-9a-f]{16})(?::(.*))?$/s.exec(text);
  if (!m) return null;
  const [, verb, id, rest] = m;
  heard.push(verb);
  let out = shell;
  if (verb === "send") {
    photos.push(JSON.parse(JSON.parse(rest).body).messages[0].content[0].source.data);
    const now = typeof answer === "function" ? answer(photos.length) : answer;
    await gate;
    out = { ...now, state: shell };
  }
  return "claude:" + verb + ":" + id + ":" + JSON.stringify(out);
}
const inPage = () => {
  // Every read by the phone: `readers` counts workers, `reads` the photos given them.
  // The pause between two tries is a short one. With window.slow set, the screen hears
  // of changes late, and a sheet takes a while to close.
  const later = window.setTimeout;
  window.setTimeout = (fn, ms, ...rest) =>
    later(fn, ms === 30000 ? 300 : window.slow && (ms === 120 || ms === 155) ? 2500 : ms, ...rest);
  // With window.held set to [], pictures made for sending wait in it: each is held
  // where its photo is decoded, since the encoding that follows is immediate.
  const decode = window.createImageBitmap;
  window.createImageBitmap = function (...args) {
    if (!window.held) return decode.apply(this, args);
    return new Promise((ok, no) =>
      window.held.push(() => decode.apply(this, args).then(ok, no)),
    );
  };
  // With window.noNotes set, what came of sending a photo cannot be stored.
  const store = IDBObjectStore.prototype.put;
  IDBObjectStore.prototype.put = function (...args) {
    if (window.noNotes && this.name === "checks" && String(args[0]?.id).startsWith("c:"))
      throw new DOMException("No room", "QuotaExceededError");
    return store.apply(this, args);
  };
  // onPhoto: called as the next photo is asked for from the database.
  const get = IDBObjectStore.prototype.get;
  IDBObjectStore.prototype.get = function (...args) {
    const then = this.name === "photos" && window.onPhoto;
    if (then) {
      window.onPhoto = null;
      then();
    }
    return get.apply(this, args);
  };
  window.readers = 0;
  window.most = 0;
  let open = 0;
  window.openReaders = () => open;
  const Real = window.Worker;
  window.Worker = class extends Real {
    constructor(url, ...rest) {
      super(url, ...rest);
      this.ocr = String(url).includes("/ocr/");
      if (!this.ocr) return;
      window.readers++;
      window.most = Math.max(window.most, ++open);
    }
    terminate() {
      if (this.ocr) open--;
      this.ocr = false;
      super.terminate();
    }
  };
  // Photos of cards decoded and not let go of.
  window.bitmaps = window.mostBitmaps = 0;
  const make = window.createImageBitmap;
  window.createImageBitmap = async (...args) => {
    const img = await make.apply(window, args);
    window.mostBitmaps = Math.max(window.mostBitmaps, ++window.bitmaps);
    const close = img.close.bind(img);
    img.close = () => (window.bitmaps--, close());
    return img;
  };
  addEventListener("load", () => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = async (e) => {
      const out = await window.shellHears(String(e.data));
      if (out) port1.postMessage(out);
    };
    window.postMessage("vault", "*", [port2]);
  });
};
const profile = await mkdtemp(join(tmpdir(), "holovault-many-"));
// On disk, as on a phone: an incognito profile would keep every photo in memory.
const ctx = await chromium.launchPersistentContext(profile, {
  channel: "chrome",
  headless: true,
  viewport: { width: 390, height: 844 },
  args: ["--enable-precise-memory-info", "--js-flags=--expose-gc"],
});
await ctx.route(
  (url) => url.origin !== new URL(root).origin && /^https?:$/.test(url.protocol),
  (route) => {
    const url = route.request().url();
    calls.push(url);
    const id = /\/v2\/en\/cards\/([^/?]+)$/.exec(url)?.[1];
    return id
      ? route.fulfill({
          headers: { "access-control-allow-origin": "*" },
          contentType: "application/json",
          body: JSON.stringify({
            id,
            // Not quite what the index on the phone says.
            name: "Gligar (fetched)",
            localId: id.split("-")[1],
            set: { id: id.split("-")[0], name: "Battle Styles (fetched)" },
            image: "https://assets.tcgdex.net/en/swsh/swsh5/71",
          }),
        })
      : route.abort();
  },
);
await ctx.exposeFunction("shellHears", shellHears);
await ctx.addInitScript(inPage);
const p = ctx.pages()[0] || (await ctx.newPage());
p.setDefaultTimeout(20000);
p.on("pageerror", (e) => errors.push(String(e)));
const loaded = [];
p.on("request", (r) => {
  const name = /\/((?:claudesdk|cloud|sync|synccrypto)-)[^/]*\.js$/.exec(r.url())?.[1];
  if (name) loaded.push(name);
});
let asks = [];
let agree = true;
p.on("dialog", (d) => {
  asks.push(d.message());
  return agree ? d.accept() : d.dismiss();
});

// ---- The page ---------------------------------------------------------------------------
const button = (name) => p.getByRole("button", { name, exact: true });
const text = (t) => p.getByText(t, { exact: true });
const sheet = p.getByRole("dialog", { name: "Identify cards" });
const cardOf = (id) => sheet.locator('[data-id="' + id + '"]');
const askBox = sheet.getByRole("group", { name: "Ask Claude" });
const panel = p.getByRole("region", { name: "Card match" });
// run(db, arg)   in the page. As an expression: the page's policy has no eval.
const inDb = (run, arg = null) =>
  p.evaluate(
    "new Promise((ok, no) => { indexedDB.open('HoloVault').onsuccess = (e) => {" +
      "const db = e.target.result; Promise.resolve((" +
      run +
      ")(db, " +
      JSON.stringify(arg) +
      ")).finally(() => db.close()).then(ok, no); }; })",
  );
const table = (name) =>
  inDb(
    (db, name) =>
      new Promise((ok) => {
        db.transaction(name).objectStore(name).getAll().onsuccess = (e) =>
          ok(e.target.result.map(({ blob, ...r }) => r));
      }),
    name,
  );
// As text, so that the order of the fields and a missing one count too.
const rowsOf = async (...ids) =>
  (await table("items")).filter((r) => !ids.length || ids.includes(r.id)).map((r) => JSON.stringify(r)).sort();
const row = async (id) => (await table("items")).find((r) => r.id === id);
// Behind the app's back: what another part of it, or sync, would have written.
const rawItem = (id, change) =>
  inDb(
    (db, { id, change }) =>
      new Promise((ok) => {
        const tx = db.transaction("items", "readwrite"),
          s = tx.objectStore("items");
        if (!change) s.delete(id);
        else
          s.get(id).onsuccess = (e) =>
            s.put({ ...e.target.result, ...change, v: (e.target.result.v || 0) + 1 });
        tx.oncomplete = ok;
      }),
    { id, change },
  );
// list: [{ id, card: [name, number] or null for a blank one, ...fields }]
const put = (list) =>
  p.evaluate(async (list) => {
    const draw = (card, k) => {
      const c = document.createElement("canvas");
      c.width = 1074;
      c.height = 1500;
      const g = c.getContext("2d");
      g.fillStyle = "#f3df7c";
      g.fillRect(0, 0, 1074, 1500);
      g.fillStyle = "hsl(" + k * 37 + " 60% 65%)";
      g.fillRect(90, 180, 894, 600);
      g.fillStyle = "#111";
      g.font = "bold 62px Arial";
      if (card?.[0]) g.fillText(card[0], 190, 118);
      g.font = "24px Arial";
      if (card?.[1]) g.fillText(card[1], 130, 1432);
      if (card?.[2]) g.fillText(card[2], 800, 1432);
      return new Promise((ok) => c.toBlob(ok, "image/jpeg", 0.9));
    };
    const rows = [];
    for (const [k, { id, card, ...more }] of list.entries()) {
      const blob = await draw(card, k);
      rows.push([
        {
          id, name: "Card " + (k + 1), category: "Pokémon", ref: "", detail: "",
          photoIds: ["p-" + id], auth: "Unchecked", condition: "Unknown", sales: [],
          notes: "", created: 1000 + k, ...more,
        },
        { id: "p-" + id, item: id, blob, bytes: blob.size, sha256: "0".repeat(64) },
        { id, photo: "p-" + id, blob },
      ]);
    }
    await new Promise((ok) => {
      indexedDB.open("HoloVault").onsuccess = (e) => {
        const db = e.target.result,
          tx = db.transaction(["items", "photos", "thumbs", "checks", "meta"], "readwrite");
        for (const s of ["items", "photos", "thumbs", "checks"]) tx.objectStore(s).clear();
        // The daily price check has run, so any request seen here is ours.
        tx.objectStore("meta").put({ id: "checked", time: Date.now() });
        for (const [item, photo, thumb] of rows) {
          tx.objectStore("items").put(item);
          tx.objectStore("photos").put(photo);
          tx.objectStore("thumbs").put(thumb);
        }
        tx.oncomplete = () => (db.close(), ok());
      };
    });
  }, list);
const reload = async () => {
  await p.reload();
  await p.locator("nav").waitFor();
};
const openMany = async () => {
  await button("Home").click();
  await p.getByRole("button", { name: /^Identify \d+ cards?/ }).click();
  await sheet.waitFor();
};
const done = (n) => sheet.getByText("All " + n + " read on this phone").waitFor({ timeout: 120000 });
const close = async () => {
  await p.getByLabel("Close", { exact: true }).click();
  await p.locator(".sheet").waitFor({ state: "detached" });
};
const readings = async () => (await table("checks")).filter((r) => r.id.startsWith("t:"));
const answers = async () => (await table("checks")).filter((r) => r.id.startsWith("c:"));
const until = async (what, good) => {
  for (let i = 0; i < 400; i++) {
    if (await good()) return;
    await p.waitForTimeout(25);
  }
  assert.fail("never happened: " + what);
};
const shot = async (name) => {
  if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + "/many-" + name + ".png" });
};
const hide = (on) =>
  p.evaluate((on) => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => on });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (on ? "hidden" : "visible") });
    document.dispatchEvent(new Event("visibilitychange"));
  }, on);

const PIKACHU = ["Pikachu", "025/165"],
  GLIGAR = ["Gligar", "071/163"];
try {
  await p.goto(root);
  await p.locator("nav").waitFor();

  // ---- Nothing to do ----
  assert.equal(await p.getByRole("button", { name: /^Identify/ }).count(), 0);
  await put([
    { id: "sold", card: PIKACHU, sold: true },
    { id: "done", card: PIKACHU, ref: "sv03.5-025", name: "Pikachu" },
    { id: "game", card: PIKACHU, category: "Game" },
    { id: "bare", card: PIKACHU, photoIds: [] },
  ]);
  await reload();
  calls.length = 0;
  await button("Collection").click();
  await button("Review").click();
  await text("Collection · 3").waitFor();
  assert.equal(await p.getByRole("button", { name: /^Identify/ }).count(), 0);
  ok("nothing is offered for what is sold, identified, without a photo or not a Pokémon card");

  // ---- Reading ----
  await put([
    { id: "a", card: PIKACHU, notes: "mine", cost: 3 },
    { id: "b", card: GLIGAR },
    { id: "c", card: null },
    { id: "d", card: PIKACHU, name: "Pikachu" },
    { id: "e", card: ["Pikachu", ""] },
    { id: "f", card: GLIGAR, auth: "Accepted", manual: 12 },
  ]);
  await reload();
  await button("Collection").click();
  await button("Review").click();
  await p.getByRole("button", { name: /^Identify 6 cards/ }).waitFor();
  await openMany();
  assert.deepEqual(await sheet.locator("[data-id]").evaluateAll((l) => l.map((e) => e.dataset.id)), [..."abcdef"]);
  await sheet.getByText(/^Read [1-5] of 6 on this phone$/).waitFor({ timeout: 60000 });
  await shot("reading");
  await button("Pause").click();
  await button("Resume").waitFor();
  await p.waitForTimeout(700);
  const some = (await readings()).length;
  assert(some >= 1 && some < 6, "paused after " + some);
  await p.waitForTimeout(1500);
  assert.equal((await readings()).length, some);
  // Gone in the middle: what was read is there, and only the rest is read.
  const before = await readings();
  await button("Resume").click();
  await p.waitForTimeout(150);
  await reload();
  await openMany();
  await done(6);
  const after = await readings();
  assert.equal(after.length, 6);
  for (const r of before) assert.deepEqual(after.find((x) => x.id === r.id), r);
  assert.deepEqual(await p.evaluate(() => [window.readers, window.most, window.mostBitmaps, window.bitmaps]), [1, 1, 1, 0]);
  // And then nothing is, in either place.
  await reload();
  await openMany();
  await done(6);
  assert.equal(await p.evaluate(() => window.readers), 0);
  ok("the phone reads each photo once, one at a time, can be paused, and goes on after being killed");

  await hide(true);
  await close();
  await put([{ id: "h", card: PIKACHU }, { id: "h2", card: GLIGAR }]);
  await reload();
  await p.evaluate(() => (window.hold = true));
  await hide(true);
  await openMany();
  await sheet.getByText("Waiting until HoloVault is open").waitFor();
  await p.waitForTimeout(1500);
  assert.equal((await readings()).length, 0);
  await hide(false);
  await until("a reader", () => p.evaluate(() => window.readers > 0));
  await hide(true);
  await p.waitForTimeout(1200);
  const left = (await readings()).length;
  await p.waitForTimeout(1500);
  assert.equal((await readings()).length, left);
  assert(left < 2);
  await hide(false);
  await done(2);
  await close();
  // The reader kept ready for the next photo does not outlive the screen.
  assert.equal(await p.evaluate(() => window.bitmaps), 0);
  ok("nothing is read while the app is out of sight, and it goes on by itself");

  // ---- What is suggested ----
  await put([
    { id: "a", card: PIKACHU, notes: "mine", cost: 3 },
    { id: "b", card: GLIGAR },
    { id: "c", card: null },
    { id: "d", card: PIKACHU, name: "Pikachu" },
    { id: "e", card: ["Pikachu", ""] },
    { id: "f", card: PIKACHU, auth: "Accepted", manual: 12 },
    { id: "g", card: PIKACHU, condition: "Near mint" },
  ]);
  await reload();
  await openMany();
  await done(7);
  await sheet.getByText("151 · #025", { exact: true }).first().waitFor();
  const suggested = async (id) => {
    const c = cardOf(id);
    return {
      name: (await c.locator(".idName").count()) ? await c.locator(".idName").textContent() : "",
      facts: (await c.locator(".idFacts li").allTextContents()).map((t) => t.trim()),
      amber: await c.locator(".idFacts .check").count(),
    };
  };
  await until("all matched", async () => (await sheet.getByText(/^Looking for the printing/).count()) === 0);
  const was = {};
  for (const id of "abcdefg") was[id] = await suggested(id);
  assert.deepEqual(was.a, { name: "Pikachu", facts: ["Name matches", "Number 025 matches", "Set total 165 matches"], amber: 0 });
  await cardOf("a").getByText("Name and number read on this phone").waitFor();
  await cardOf("d").getByText("Name as you entered it, number read on this phone").waitFor();
  assert.equal(was.c.name, "");
  await cardOf("c").getByText("No name or number could be read").waitFor();
  assert(was.e.amber > 0);
  await cardOf("f").getByText("You marked this Accepted. Confirming sets it to Needs review.").waitFor();
  const numbers = () => sheet.getByRole("group", { name: "Show" }).locator("button").allInnerTexts();
  const certainOnes = Object.keys(was).filter((k) => was[k].name && !was[k].amber);
  assert.deepEqual((await numbers())[1], "Certain · " + certainOnes.length);
  assert.equal(await p.getByText(/Claude|Anthropic/).count(), 0);
  await shot("list");
  for (const width of [360, 390]) {
    await p.setViewportSize({ width, height: 844 });
    assert(await sheet.evaluate((s) => s.scrollWidth <= s.clientWidth), "scrolls sideways at " + width);
    assert.deepEqual(
      await sheet.locator("button:visible").evaluateAll((l) => l.map((e) => [e.textContent, e.getBoundingClientRect().height]).filter(([, h]) => h < 44)),
      [],
    );
  }
  ok("each card has its suggestion and what it rests on, and Claude is not mentioned without a key");

  // The single-card panel says the same of every one of them, and reads nothing again.
  const workers = await p.evaluate(() => window.readers);
  for (const id of "abcdefg") {
    await cardOf(id).getByRole("button", { name: /^Open / }).click();
    await panel.waitFor();
    const same = {
      name: (await panel.locator(".idName").count()) ? await panel.locator(".idName").innerText() : "",
      facts: await panel.locator(".idFacts li").filter({ hasNotText: "fit equally well" }).allTextContents(),
    };
    same.facts = same.facts.map((t) => t.trim());
    assert.deepEqual(same, { name: was[id].name, facts: was[id].facts }, id);
    await p.getByLabel("Close", { exact: true }).click();
    await sheet.waitFor();
    await cardOf(id).waitFor();
    assert(await cardOf(id).evaluate((e) => {
      const r = e.getBoundingClientRect();
      return r.bottom > 0 && r.top < innerHeight;
    }), "back at " + id);
  }
  assert.equal(await p.evaluate(() => window.readers), workers);
  ok("the single-card panel suggests the same, opens by itself, and closes back to the card");

  // ---- Confirming ----
  // Through the single-card panel first, as the measure of what it must do.
  await cardOf("g").getByRole("button", { name: /^Open / }).click();
  await button("Use this printing").click();
  await button("Save item").click();
  await sheet.waitFor();
  const model = await row("g");
  await until("it has left the list", async () => (await cardOf("g").count()) === 0);
  await cardOf("a").getByRole("button", { name: /^Confirm Pikachu, 151 #025/ }).click();
  await until("a has left the list", async () => (await cardOf("a").count()) === 0);
  const one = await row("a");
  for (const k of ["ref", "name", "detail", "auth", "v"]) assert.equal(one[k], model[k], k);
  const { ref, name, detail, auth, v, ...others } = one;
  assert.deepEqual(others, {
    id: "a", category: "Pokémon", photoIds: ["p-a"], condition: "Unknown", sales: [], notes: "mine", created: 1000, cost: 3,
  });
  assert.deepEqual(Object.keys(one).sort(), Object.keys({ ...model, cost: 3 }).sort());
  await p.getByText(/^1 printing confirmed/).waitFor();
  await button("Undo").click();
  await cardOf("a").waitFor();
  assert.deepEqual(await row("a"), { ...others, ref: "", name: "Card 1", detail: "", auth: "Unchecked" });
  ok("one tap does exactly what the single-card choice does");

  // ---- All at once, and back ----
  // As if sync were paused: each change must be queued for it.
  await inDb(
    (db) =>
      new Promise((ok) => {
        const tx = db.transaction(["syncstate", "outbox"], "readwrite");
        tx.objectStore("syncstate").put({ id: "config", paused: true });
        tx.objectStore("outbox").clear();
        tx.oncomplete = ok;
      }),
  );
  const all = await rowsOf();
  const bulk = certainOnes.filter((k) => !"fg".includes(k));
  const confirmAll = button("Confirm all " + bulk.length + " certain");
  agree = false;
  asks = [];
  await confirmAll.click();
  assert.deepEqual(asks, ["Confirm all " + bulk.length + " certain printings? You can undo it straight afterwards."]);
  assert.deepEqual(await rowsOf(), all);
  agree = true;
  await confirmAll.click();
  await p.getByText(new RegExp("^" + bulk.length + " printings confirmed")).waitFor();
  for (const id of bulk) assert.equal((await row(id)).ref, id === "b" ? "swsh5-71" : "sv03.5-025");
  assert.equal((await row("f")).auth, "Accepted");
  assert.deepEqual((await table("outbox")).map((o) => [o.kind, o.key, o.op]).sort(), bulk.map((k) => ["item", k, "put"]).sort());
  await shot("confirmed");
  await button("Undo").click();
  await text("Undone").waitFor();
  assert.deepEqual(await rowsOf(), all);
  await button("Undo").waitFor({ state: "detached" });
  ok("all the certain ones together, after one question, and undone byte for byte");

  // ---- Changed or gone meanwhile ----
  await rawItem("a", { notes: "changed elsewhere" });
  await rawItem("d", null);
  const changed = await rowsOf();
  await confirmAll.click();
  await p.getByText(/2 cards changed meanwhile and were left as they are/).waitFor();
  assert.deepEqual(await rowsOf("a", "d"), changed.filter((r) => JSON.parse(r).id === "a"));
  await reload();
  await openMany();
  assert.equal(await cardOf("d").count(), 0);
  await cardOf("a").getByRole("button", { name: /^Confirm/ }).click();
  await p.getByText(/^1 printing confirmed/).waitFor();
  // Changed after it was confirmed: undoing leaves that alone.
  await rawItem("a", { notes: "again" });
  await button("Undo").click();
  await p.getByText(/^0 undone\. The rest had changed since/).waitFor();
  assert.deepEqual([(await row("a")).notes, (await row("a")).ref], ["again", "sv03.5-025"]);
  await close();
  ok("an item changed or deleted elsewhere is neither overwritten nor brought back");

  // ---- Claude ----
  await put([
    { id: "a", card: PIKACHU },
    ...Array.from({ length: 5 }, (_, k) => ({ id: "u" + k, card: null })),
  ]);
  shell = { ...STATE, key: true };
  heard.length = 0;
  await reload();
  await openMany();
  await done(6);
  await askBox.getByText(/could not settle 5 cards\. Claude can read their photos: 5 photos, sent to Anthropic under your key one at a time, and nothing else about the items\. That is about 4 US cents in all with Opus 5\.6\./).waitFor();
  await shot("offer");
  await p.waitForTimeout(300);
  assert(!heard.includes("send"));
  assert.deepEqual(loaded, []);
  let open;
  gate = new Promise((go) => (open = go));
  answer = () => reply();
  await button("Send 5 photos to Claude").click();
  await askBox.getByText("Claude is reading photo 1 of 5").waitFor();
  await until("it is sent", () => photos.length === 1);
  await p.waitForTimeout(300);
  assert.equal(photos.length, 1);
  await shot("asking");
  await button("Stop after this photo").click();
  await askBox.getByText("Stopping after this photo").waitFor();
  open();
  gate = null;
  await askBox.getByText("Stopped after 1 of 5 photos").waitFor();
  assert.equal(photos.length, 1);
  assert.equal((await answers()).length, 1);
  await cardOf("u0").getByText("Name and number read by Claude").waitFor();
  // Suggested, and nothing more.
  assert.equal((await row("u0")).ref, "");
  await button("Send 4 photos to Claude").waitFor();
  ok("only the unsettled are offered, with their number and cost, and stopping keeps the answer");

  // ---- Shared with the single-card panel, both ways ----
  await cardOf("u0").getByRole("button", { name: /^Open / }).click();
  await p.getByRole("region", { name: "What Claude read" }).waitFor();
  await p.getByLabel("Close", { exact: true }).click();
  await sheet.waitFor();
  await cardOf("u1").getByRole("button", { name: /^Open / }).click();
  gate = new Promise((go) => (open = go));
  await button("Send this photo to Claude").click();
  await until("it is sent", () => photos.length === 2);
  await p.getByLabel("Close", { exact: true }).click();
  await sheet.waitFor();
  await button("Send 3 photos to Claude").waitFor();
  open();
  gate = null;
  await cardOf("u1").getByText("Name and number read by Claude").waitFor();
  assert.equal(photos.length, 2);
  // Killed while one is on its way: what has come back is kept.
  let n = photos.length;
  answer = (k) => {
    if (k > n + 1) gate = new Promise(() => {});
    return reply();
  };
  await button("Send 3 photos to Claude").click();
  await until("the second is on its way", () => photos.length === n + 2);
  await reload();
  gate = null;
  await openMany();
  await done(6);
  const given = async () => (await answers()).filter((a) => Object.keys(a.answers).length).length;
  assert.equal(await given(), 3);
  // The one that was on its way may have been charged, so it is left to the owner.
  await button("Send 1 photo to Claude").waitFor();
  await cardOf("u3").getByText(/HoloVault closed while Claude was reading this photo\. It may still be charged/).waitFor();
  ok("an answer from either place counts in the other, and one on its way is not asked for again");

  // ---- What goes wrong ----
  const fresh = async (count) => {
    if (await sheet.count()) await close();
    await put(Array.from({ length: count }, (_, k) => ({ id: "w" + k, card: null })));
    await reload();
    await openMany();
    await done(count);
    await button("Send " + count + " photos to Claude").waitFor();
    photos.length = 0;
  };
  const refused = (error) => ({ status: 0, error });
  const theirs = (status, type = "x") => ({ ...reply(), status, body: JSON.stringify({ type: "error", error: { type, message: "" } }) });
  await fresh(4);
  const said = askBox.locator(".idWarn");
  for (const [out, want] of [
    [refused("budget"), /Not enough of this month’s Claude budget/],
    [refused("offline"), /You are offline/],
    [theirs(401), /did not accept your key/],
    [theirs(402), /billing problem/],
    [theirs(404), /not available to your key/],
    [
      { ...theirs(429), body: JSON.stringify({ type: "error", error: { type: "rate_limit_error", message: "You have reached your specified API usage limits." } }) },
      /reached a limit/,
    ],
    [theirs(400), /could not accept this request/],
  ]) {
    const had = photos.length;
    answer = (k) => (k === had + 1 ? out : reply());
    await button("Send 4 photos to Claude").click();
    await said.filter({ hasText: want }).waitFor();
    await askBox.getByText("Stopped after 0 of 4 photos").waitFor();
    assert.equal(photos.length, had + 1);
  }
  await shot("refused");
  // One photo that Claude cannot read does not hold up the others, and is not offered
  // again. One that may have been charged stops everything, and is left to the owner.
  let had = photos.length;
  answer = (k) =>
    k === had + 1 ? reply({}, { stop_reason: "refusal", content: [] }) : k === had + 3 ? refused("failed") : reply();
  await button("Send 4 photos to Claude").click();
  await said.filter({ hasText: /The connection to Claude failed/ }).waitFor();
  await askBox.getByText("Stopped after 2 of 4 photos").waitFor();
  assert.equal(photos.length, had + 3);
  await cardOf("w0").getByText(/Claude declined to read this photo/).waitFor();
  await cardOf("w1").getByText("Name and number read by Claude").waitFor();
  await cardOf("w2").getByText(/it may still be charged/).waitFor();
  await button("Send 1 photo to Claude").waitFor();
  // Nor after the app has been closed, with any model, and the card still says why.
  for (const model of ["claude-sonnet-5-6", "claude-opus-5-6"]) {
    await p.evaluate((m) => localStorage.setItem("claudeModel", m), model);
    await reload();
    await openMany();
    await done(4);
    await button("Send 1 photo to Claude").waitFor();
    await cardOf("w0").getByText(/Claude declined to read this photo/).waitFor();
    await cardOf("w2").getByText(/it may still be charged/).waitFor();
    // Answered by Opus, and so answered.
    await cardOf("w1").getByText("Name and number read by Claude").waitFor();
  }
  await cardOf("w2").getByRole("button", { name: /^Open / }).click();
  await p.locator(".askClaude .idWarn").filter({ hasText: /it may still be charged/ }).waitFor();
  // A refusal that cost nothing does not wipe out the earlier charge.
  answer = refused("budget");
  await button("Send this photo to Claude").click();
  await p.locator(".askClaude .idWarn").filter({ hasText: /Not enough of this month/ }).waitFor();
  await p.getByLabel("Close", { exact: true }).click();
  await sheet.waitFor();
  // The key goes: the answers stay, and why it stopped is said.
  had = photos.length;
  answer = () => ((shell = { ...shell, key: false }), refused("no-key"));
  await button("Send 1 photo to Claude").click();
  await said.filter({ hasText: /No Claude key is set/ }).waitFor();
  await p.waitForTimeout(300);
  await cardOf("w1").getByText("Name and number read by Claude").waitFor();
  assert.equal(await p.getByRole("button", { name: /^Send \d/ }).count(), 0);
  ok("whatever would repeat stops it with its sentence, and a single bad photo does not");

  // Three in a row with nothing usable: not the photos' fault.
  shell = { ...STATE, key: true };
  await fresh(5);
  answer = () => reply({}, { stop_reason: "max_tokens", content: [] });
  await button("Send 5 photos to Claude").click();
  await said.filter({ hasText: /cut short/ }).waitFor();
  assert.equal(photos.length, 3);
  // Confirmed, or gone, while others were being read: not sent.
  await fresh(3);
  gate = new Promise((go) => (open = go));
  answer = () => reply();
  await button("Send 3 photos to Claude").click();
  await until("it is sent", () => photos.length === 1);
  await hide(true);
  open();
  gate = null;
  await until("its answer is kept", async () => (await answers()).length === 1);
  await p.waitForTimeout(1500);
  assert.equal(photos.length, 1);
  await askBox.getByText("Waiting until HoloVault is open").waitFor();
  await hide(false);
  await askBox.getByText("Claude has been through 3 photos").waitFor();
  assert.equal(photos.length, 3);
  assert.equal((await answers()).length, 3);
  await close();
  ok("nothing is sent while the app is out of sight, nor after three useless answers in a row");

  // ---- A rate limit passes ----
  await fresh(2);
  answer = (k) => (k === 1 || k === 3 ? theirs(429, "rate_limit_error") : reply());
  await button("Send 2 photos to Claude").click();
  await askBox.getByText("Claude has been through 2 photos").waitFor();
  assert.equal(photos.length, 4);
  assert.deepEqual([photos[0], photos[2]], [photos[1], photos[3]]);
  ok("a passing rate limit from Anthropic is waited out, a spending limit is not");

  // ---- Only what he agreed to ----
  await fresh(3);
  gate = new Promise((go) => (open = go));
  answer = () => reply();
  await button("Send 3 photos to Claude").click();
  await until("it is sent", () => photos.length === 1);
  // The second card gets another first photo meanwhile, in another window of the app.
  const other = await ctx.newPage();
  other.on("dialog", (d) => d.accept());
  await other.goto(root);
  await other.getByRole("button", { name: "Collection", exact: true }).click();
  await other.getByText("Card 2", { exact: true }).first().click();
  await other.getByRole("button", { name: "Remove photo 1", exact: true }).click();
  const shotOf = Buffer.from(
    (await p.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 1074;
      c.height = 1500;
      c.getContext("2d").fillRect(0, 0, 500, 500);
      return c.toDataURL("image/png");
    })).split(",")[1],
    "base64",
  );
  await other.locator(".sheet .links input[type=file]").first().setInputFiles({ name: "new.png", mimeType: "image/png", buffer: shotOf });
  await other.getByRole("button", { name: "Remove photo 1", exact: true }).waitFor();
  await other.getByRole("button", { name: "Save item", exact: true }).click();
  await until("it is saved", async () => (await row("w1")).photoIds[0] !== "p-w1");
  // And this window has been told.
  await other.locator(".sheet").waitFor({ state: "detached" });
  await other.waitForTimeout(500);
  await other.close();
  await p.bringToFront();
  await until("it is read here", async () => {
    const id = "t:" + (await row("w1")).photoIds[0];
    return (await readings()).some((x) => x.id === id);
  });
  open();
  gate = null;
  await askBox.getByText("Claude has been through 3 photos").waitFor();
  assert.equal(photos.length, 2);
  await button("Send 1 photo to Claude").waitFor();
  ok("a photo that took the place of an agreed one is not sent in its stead");

  // ---- Stopped before it has left ----
  await fresh(2);
  await p.evaluate(() => (window.held = []));
  await button("Send 2 photos to Claude").click();
  await until("it is being prepared", () => p.evaluate(() => window.held.length === 1));
  await button("Stop after this photo").click();
  await p.evaluate(() => window.held.splice(0).forEach((go) => go(), (window.held = null)));
  await askBox.getByText("Stopped after 0 of 2 photos").waitFor();
  await p.waitForTimeout(300);
  assert.equal(photos.length, 0);
  // Nothing was sent, so nothing is held against it.
  await button("Send 2 photos to Claude").waitFor();
  assert.equal((await answers()).filter((a) => a.failed).length, 0);
  // Its card opened while the photo is being prepared: that ends the batch, and looking
  // at a card is not asking for its photo. It does not leave, and the button is there.
  await p.evaluate(() => (window.held = []));
  await button("Send 2 photos to Claude").click();
  await until("it is being prepared", () => p.evaluate(() => window.held.length === 1));
  await cardOf("w0").getByRole("button", { name: /^Open / }).click();
  await panel.waitFor();
  await p.evaluate(() => window.held.splice(0).forEach((go) => go(), (window.held = null)));
  await button("Send this photo to Claude").waitFor();
  await p.waitForTimeout(400);
  assert.equal(photos.length, 0, "a photo left for a card that was only opened");
  assert.equal(await p.getByRole("region", { name: "What Claude read" }).count(), 0);
  assert.equal((await answers()).filter((a) => a.failed).length, 0);
  await p.getByLabel("Close", { exact: true }).click();
  await sheet.waitFor();
  await button("Send 2 photos to Claude").waitFor();
  // The note that a photo is leaving cannot be stored: then it does not leave, since
  // nothing would say afterwards that it may have been charged.
  await p.evaluate(() => (window.noNotes = true));
  await button("Send 2 photos to Claude").click();
  await said.filter({ hasText: /could not note that this photo was being sent/ }).waitFor();
  await askBox.getByText("Stopped after 0 of 2 photos").waitFor();
  assert.equal(photos.length, 0);
  await p.evaluate(() => (window.noNotes = false));
  await button("Send 2 photos to Claude").waitFor();
  // Closed while one is on its way: seen through, and the next one does not follow,
  // however long the sheet takes to go.
  gate = new Promise((go) => (open = go));
  await button("Send 2 photos to Claude").click();
  await until("it is sent", () => photos.length === 1);
  await p.evaluate(() => (window.slow = true));
  await p.getByLabel("Close", { exact: true }).click();
  open();
  gate = null;
  await until("its answer is kept", given);
  await p.waitForTimeout(1000);
  assert.equal(await sheet.count(), 1);
  assert.equal(photos.length, 1);
  await p.evaluate(() => (window.slow = false));
  await p.locator(".sheet").waitFor({ state: "detached" });
  await openMany();
  await button("Send 1 photo to Claude").waitFor();
  ok("a stop, and closing, hold for every photo that has not left");

  // ---- What was on screen ----
  await close();
  await put([
    { id: "s0", card: ["Pikachu", ""] },
    { id: "s1", card: PIKACHU },
    { id: "s2", card: ["Pikachu", "025/165", "173/165"] },
    { id: "s3", card: null },
  ]);
  await reload();
  await openMany();
  await done(4);
  await cardOf("s2").getByText("The number was read as 173/165 or 025/165").waitFor({ state: "attached" });
  await button("Confirm all 1 certain").waitFor();
  // The answers come in while the screen has yet to hear of them.
  const first0 = cardOf("s0").getByRole("button", { name: /^Confirm Pikachu/ });
  const offered = await first0.getAttribute("aria-label");
  photos.length = 0;
  answer = (k) => (k === 1 ? reply({ number: "173" }) : reply({ confidence: "medium" }));
  await p.evaluate(() => (window.slow = true));
  await button("Send 3 photos to Claude").click();
  await until("all are answered", async () => (await given()) === 3);
  await p.waitForTimeout(400);
  assert.equal(await first0.getAttribute("aria-label"), offered);
  await first0.click();
  await p.getByText("1 card changed meanwhile and was left as it is").waitFor();
  assert.equal((await row("s0")).ref, "");
  await p.evaluate(() => (window.slow = false));
  await askBox.getByText("Claude has been through 3 photos").waitFor();
  await cardOf("s0").getByText("151 · #173", { exact: true }).waitFor();
  // Certain now, by Claude's own account. The others fit as well, but it was not sure.
  await button("Confirm all 2 certain").waitFor();
  for (const id of ["s2", "s3"])
    await cardOf(id).getByText("Claude’s confidence in this is medium").waitFor({ state: "attached" });
  ok("a confirm applies what was on screen or nothing, and a doubt is never certain");

  // ---- One at a time, and not after a pause ----
  await close();
  await put(Array.from({ length: 6 }, (_, k) => ({ id: "r" + k, card: GLIGAR })));
  shell = { ...STATE };
  await reload();
  await p.evaluate(() => {
    window.onPhoto = () =>
      [...document.querySelectorAll("button")].find((b) => b.textContent === "Pause").click();
  });
  await openMany();
  await button("Resume").waitFor();
  await p.waitForTimeout(1500);
  assert.equal(await p.evaluate(() => window.readers), 0);
  assert.equal((await readings()).length, 0);
  await button("Resume").click();
  // Away to the single-card panel while a photo is being read: of that very card, so
  // that both wait for one reading, and of one still to come.
  for (const which of ["now", "r5"]) {
    const at = sheet.locator("[data-id]", { hasText: "Reading the photo" });
    await until("a photo is being read", () => p.evaluate(() => window.bitmaps === 1));
    const id = which === "now" ? await at.getAttribute("data-id") : which;
    await cardOf(id).getByRole("button", { name: /^Open / }).click();
    await panel.locator(".idName").waitFor({ timeout: 60000 });
    // Kept for nobody once the screen that wanted more has gone.
    await p.waitForTimeout(700);
    assert.equal(await p.evaluate(() => window.openReaders()), 0);
    await p.getByLabel("Close", { exact: true }).click();
    await sheet.waitFor();
  }
  await done(6);
  assert.deepEqual(await p.evaluate(() => [window.most, window.mostBitmaps]), [1, 1]);
  // Closed in the middle of one: the reader goes with the screen.
  await close();
  await put(Array.from({ length: 3 }, (_, k) => ({ id: "q" + k, card: GLIGAR })));
  await reload();
  await openMany();
  await until("a photo is being read", () => p.evaluate(() => window.bitmaps === 1));
  await close();
  await p.waitForTimeout(1500);
  assert.deepEqual(await p.evaluate(() => [window.openReaders(), window.bitmaps]), [0, 0]);
  ok("one photo is read at a time wherever it is asked for, and a pause holds at once");

  // ---- Pictures from the catalogue, only when asked for ----
  shell = { ...STATE };
  assert.deepEqual(calls, []);
  await put([{ id: "a", card: GLIGAR, name: "Gligar" }]);
  await reload();
  await openMany();
  await done(1);
  await cardOf("a").locator(".idName").waitFor();
  await p.waitForTimeout(300);
  assert.deepEqual(calls, []);
  await button("Show catalogue pictures").click();
  await until("the card is looked up", () => calls.length > 0);
  assert.match(calls[0], /^https:\/\/api\.tcgdex\.net\/v2\/en\/cards\/swsh5-71$/);
  await shot("pictures");
  await cardOf("a").getByRole("button", { name: /^Confirm/ }).click();
  await text("Every card with a photo has a printing.").waitFor();
  assert.deepEqual((await table("cards")).map((c) => c.id), ["swsh5-71"]);
  // What was on screen is what is written, not what came with the picture.
  const chosen = await row("a");
  assert.deepEqual([chosen.name, chosen.detail], ["Gligar", "Battle Styles #71"]);
  await button("Undo").click();
  await cardOf("a").waitFor();
  await close();
  ok("catalogue pictures are fetched only after the owner asks for them");

  // ---- Three hundred ----
  // CARDS, how many; KEPT, how many of them are read already; SLOW, how many times
  // slower than this computer the page's processor is to seem.
  const N = +process.env.CARDS || 300,
    KEPT = +(process.env.KEPT ?? N - 30);
  await put(Array.from({ length: N }, (_, k) => ({ id: "n" + String(k).padStart(4, "0"), card: k % 3 ? PIKACHU : null })));
  // As if the phone had read all but the last 30.
  await p.evaluate(
    (n) =>
      new Promise((ok) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const db = e.target.result,
            tx = db.transaction("checks", "readwrite");
          for (let k = 0; k < n; k++)
            tx.objectStore("checks").put({
              id: "t:p-n" + String(k).padStart(4, "0"), v: 1,
              name: k % 3 ? ["Pikachu\n", "Pikachu\n"] : ["", ""],
              number: k % 3 ? ["025/165\n", "025/165\n", "025/165\n", "", ""] : ["", "", "", "", ""],
              whole: k % 3 ? "" : "nothing to see", width: 1074, height: 1500,
            });
          tx.oncomplete = () => (db.close(), ok());
        };
      }),
    KEPT,
  );
  await reload();
  await p.waitForTimeout(1500);
  if (process.env.SLOW)
    await (await ctx.newCDPSession(p)).send("Emulation.setCPUThrottlingRate", { rate: +process.env.SLOW });
  const opened = await p.evaluate(async (n) => {
    const frame = () => new Promise(requestAnimationFrame);
    const start = performance.now();
    [...document.querySelectorAll("button")].find((b) => /^Identify \d+ cards/.test(b.textContent)).click();
    while (document.querySelectorAll("[data-id]").length < n) await frame();
    await frame();
    await frame();
    return performance.now() - start;
  }, N);
  const gaps = async () =>
    p.evaluate(async () => {
      const el = document.querySelector(".sheet"),
        frame = () => new Promise(requestAnimationFrame),
        out = [];
      await new Promise((ok) => setTimeout(ok, 400));
      const start = await frame();
      for (let last = start, k = 0; k < 1; ) {
        const now = await frame();
        out.push(now - last);
        last = now;
        k = Math.min(1, (now - start) / 3000);
        el.scrollTop = k * (el.scrollHeight - el.clientHeight);
      }
      out.sort((a, b) => a - b);
      return { frames: out.length, median: out[out.length >> 1], p95: out[Math.floor(out.length * 0.95)], worst: out.at(-1), slow: out.filter((g) => g > 50).length };
    });
  // While it is matching and reading, and again once it has finished.
  const busy = await gaps();
  const heap = () =>
    p.evaluate(async () => {
      for (let k = 0; k < 4; k++) (window.gc(), await new Promise((ok) => setTimeout(ok, 50)));
      return performance.memory.usedJSHeapSize / 1048576;
    });
  const progress = async () => +/Read (\d+) of/.exec(await sheet.locator(".manyWork b").innerText())?.[1];
  await until("the first of them is read", async () => (await progress()) > KEPT);
  const from = await progress(),
    first = await heap();
  assert(from < N - 5, "too few left to measure: " + from);
  await sheet.getByText("All " + N + " read on this phone").waitFor({ timeout: 900000 });
  // The reader that is used again for the next photo reads as a new one does.
  const same = (await readings()).filter((r) => r.id.slice(5) % 3).map((r) => JSON.stringify([r.name, r.number]));
  assert.equal(new Set(same).size, 1);
  const last = await heap();
  const calm = await gaps();
  const fmt = (g) => g.frames + " frames, median " + g.median.toFixed(1) + " ms, 95th " + g.p95.toFixed(1) + ", worst " + g.worst.toFixed(1) + ", over 50 ms: " + g.slow;
  console.log("    " + N + " cards: open in " + opened.toFixed(0) + " ms; script heap " + first.toFixed(1) + " MB, and " + last.toFixed(1) + " MB after " + (N - from) + " more were read");
  console.log("    scrolling while working: " + fmt(busy));
  console.log("    scrolling afterwards: " + fmt(calm));
  assert.equal(await p.evaluate(() => window.mostBitmaps), 1);
  assert(opened < 1500, "opened in " + opened);
  assert(last - first < 12, "grew by " + (last - first) + " MB");
  assert(calm.slow <= 2, "slow frames");
  ok("with " + N + " cards it opens at once, scrolls smoothly and does not grow");

  assert.deepEqual(calls.filter((u) => !/tcgdex/.test(u)), []);
  assert.deepEqual(errors, []);
  ok("nothing else was requested, and nothing went wrong unseen");
  console.log("many cards tests passed: " + passed);
} catch (e) {
  console.log("    page errors:", errors, await p.evaluate(() => document.body.innerText.slice(0, 300).replaceAll("\n", " | ")).catch(String));
  await shot("failed");
  throw e;
} finally {
  await ctx.close();
  await server.close();
  await rm(profile, { recursive: true, force: true });
}
