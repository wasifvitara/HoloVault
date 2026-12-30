// The card match panel in the built app, with the real bundled OCR reading
// generated card fronts. Every request to another host is answered here or
// refused, and recorded. Needs a build: npm test makes one.
import { chromium } from "playwright";
import { preview } from "vite";
import assert from "node:assert/strict";
import { BANDS } from "../src/bands.js";
import { checkRow } from "../src/schema.js";

const server = await preview({
  preview: { host: "127.0.0.1", port: 4192, strictPort: true },
});
const root = server.resolvedUrls.local[0];
const browser = await chromium.launch({ channel: "chrome", headless: true });
let passed = 0;
const ok = (name) => {
  passed++;
  console.log("  ok", name);
};

const both = {
  normal: true,
  reverse: true,
  holo: false,
  firstEdition: false,
  wPromo: false,
};
const one = { ...both, normal: false, reverse: false, holo: true };
const saved = [
  {
    id: "sv03.5-025",
    localId: "025",
    name: "Pikachu",
    set: "151",
    variants: both,
  },
  {
    id: "base1-58",
    localId: "58",
    name: "Pikachu",
    set: "Base Set",
    variants: one,
  },
  {
    id: "swsh4-43",
    localId: "43",
    name: "Pikachu",
    set: "Vivid Voltage",
    variants: one,
  },
  {
    id: "hgss4-58",
    localId: "58",
    name: "Gligar",
    set: "Triumphant",
    variants: one,
  },
];
// The public catalogue, as TCGdex answers it, with sets newer than the index.
const remote = {
  "zz01-007": {
    name: "Zorblax",
    localId: "007",
    set: { id: "zz01", name: "First New Set" },
    variants: both,
  },
  "zz02-007": {
    name: "Zorblax",
    localId: "007",
    set: { id: "zz02", name: "Second New Set" },
    variants: one,
  },
  "zz03-035": {
    name: "Zorblax",
    localId: "035",
    set: { id: "zz03", name: "Third New Set" },
    variants: one,
  },
};

// Answers no card should be made from, by the name that finds each one.
const broken = {
  "zz10-1": ["Wrongid", { id: "zz10-2" }],
  "zz11-1": ["Objectname", { name: { en: "Objectname" } }],
  "zz12-1": ["Objectset", { set: { name: { en: "x" } } }],
  "zz13-1": ["Numberpicture", { image: 5 }],
  "zz14-1": ["Largecard", { description: "x".repeat(100000) }],
  "zz15-1": ["Hugecard", { description: "x".repeat(3000000) }],
  "zz16-1": ["Nullcard", null],
};
for (const [id, [name, change]] of Object.entries(broken))
  remote[id] = {
    name,
    localId: "1",
    set: { id: id.slice(0, 4), name: "Broken Set" },
    variants: one,
    answer: change && {
      id,
      name,
      localId: "1",
      set: { name: "Broken Set" },
      ...change,
    },
  };

const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const p = await ctx.newPage();
p.setDefaultTimeout(8000);
const errors = [];
p.on("pageerror", (e) => errors.push(String(e)));
const calls = [];
let indexLoads = 0;
p.on("request", (r) => {
  if (/\/catalogue-[^/]*\.js$/.test(r.url())) indexLoads++;
});
let reachable = true;
// While set, answers from the catalogue wait for it.
let gate = null;
const hold = () => {
  let open;
  gate = new Promise((ok) => (open = ok));
  return () => ((gate = null), open());
};
await ctx.route(
  (url) =>
    url.origin !== new URL(root).origin && /^https?:$/.test(url.protocol),
  async (route) => {
    const url = new URL(route.request().url());
    calls.push(url.href);
    await gate;
    if (!reachable || url.hostname !== "api.tcgdex.net") return route.abort();
    const id = decodeURIComponent(url.pathname.split("/cards/")[1] || "");
    const brief = ([id, c]) => ({ id, name: c.name, localId: c.localId });
    const body = id
      ? remote[id] && "answer" in remote[id]
        ? remote[id].answer
        : remote[id] && { id, ...remote[id] }
      : Object.entries(remote)
          .filter(
            ([, c]) =>
              c.name
                .toLowerCase()
                .includes(url.searchParams.get("name").toLowerCase()) &&
              c.localId.includes(url.searchParams.get("localId") || ""),
          )
          .map(brief);
    return route.fulfill({
      status: body || remote[id] ? 200 : 404,
      headers: { "access-control-allow-origin": "*" },
      contentType: "application/json",
      body: JSON.stringify(body ?? null),
    });
  },
);
// Each read of a photo starts one OCR worker. With window.stall set, it gets
// nothing to do until window.resume() is called.
await ctx.addInitScript(() => {
  window.workers = window.ended = 0;
  const waiting = [];
  window.resume = () => {
    window.stall = false;
    waiting.splice(0).forEach((send) => send());
  };
  const Real = window.Worker;
  window.Worker = class extends Real {
    constructor(...args) {
      super(...args);
      window.workers++;
    }
    postMessage(...args) {
      if (window.stall) waiting.push(() => super.postMessage(...args));
      else super.postMessage(...args);
    }
    terminate() {
      window.ended++;
      super.terminate();
    }
  };
});

const button = (name) => p.getByRole("button", { name, exact: true });
const field = (label) => p.getByLabel(label, { exact: true });
const panel = p.getByRole("region", { name: "Card match" });
const head = (text) => panel.locator(".idHead", { hasText: text }).waitFor();
const send = () => panel.getByRole("button", { name: /to TCGdex$/ });
const values = async () => [
  await field("Name").inputValue(),
  await field("Set, number, finish or model").inputValue(),
  await p.getByLabel("Authenticity").inputValue(),
];
const table = (name) =>
  p.evaluate(
    (name) =>
      new Promise((done) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const db = e.target.result;
          db.transaction(name).objectStore(name).getAll().onsuccess = (g) => {
            db.close();
            done(g.target.result.map(({ blob, ...r }) => r));
          };
        };
      }),
    name,
  );
// A card front with ordinary printed text: far easier to read than a real one.
const front = (name, number, { margin = 0, right = false } = {}) =>
  p.evaluate(
    async ([name, number, margin, right]) => {
      const c = document.createElement("canvas");
      c.width = 1074;
      c.height = 1500;
      const g = c.getContext("2d");
      g.fillStyle = "#5a4a3c";
      g.fillRect(0, 0, 1074, 1500);
      g.translate(1074 * margin, 1500 * margin);
      g.scale(1 - 2 * margin, 1 - 2 * margin);
      g.fillStyle = "#f3df7c";
      g.fillRect(0, 0, 1074, 1500);
      g.fillStyle = "#7fb4d6";
      g.fillRect(90, 180, 894, 600);
      g.fillStyle = "#111";
      g.font = "bold 62px Arial";
      if (name) g.fillText(name, 190, 118);
      g.font = "34px Arial";
      g.fillText("Quick Attack", 120, 900);
      g.font = "24px Arial";
      if (number) g.fillText(number, right ? 800 : 130, 1432);
      const blob = await new Promise((ok) => c.toBlob(ok, "image/png"));
      return [...new Uint8Array(await blob.arrayBuffer())];
    },
    [name, number, margin, right],
  );
async function capture(...args) {
  const buffer = Buffer.from(await front(...args));
  await button("Scan").click();
  await button("Enter manually").click();
  await p
    .locator(".sheet .links input[type=file]")
    .first()
    .setInputFiles({ name: "card.png", mimeType: "image/png", buffer });
  await button("Identify card").waitFor();
}
const identify = async () => {
  await button("Identify card").click();
  await panel.waitFor({ timeout: 60000 });
};
// The part of the photo each strip really shows, from where things are drawn.
const strips = () =>
  panel.locator(".idStrip").evaluateAll((list) =>
    list.map((el) => {
      const f = el.getBoundingClientRect(),
        i = el.querySelector("img").getBoundingClientRect();
      return [
        (f.left - i.left) / i.width,
        (f.top - i.top) / i.height,
        f.width / i.width,
        f.height / i.height,
      ];
    }),
  );
const isBand = (shown, of) =>
  BANDS.some(
    (b) => b.of === of && b.box.every((v, k) => Math.abs(v - shown[k]) < 0.002),
  );
const close = async () => {
  p.once("dialog", (d) => d.accept());
  await field("Close").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
};

try {
  await p.goto(root);
  await p.locator("nav").waitFor();
  await p.evaluate(
    (cards) =>
      new Promise((done) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const db = e.target.result,
            tx = db.transaction(["cards", "meta"], "readwrite");
          for (const c of cards) tx.objectStore("cards").put(c);
          // The daily price check has run, so any request seen here is ours.
          tx.objectStore("meta").put({ id: "checked", time: Date.now() });
          tx.oncomplete = () => (db.close(), done());
        };
      }),
    saved,
  );
  await p.reload();
  await p.locator("nav").waitFor();
  calls.length = 0;

  // ---- Read, suggested from saved cards, accepted ----
  await capture("Pikachu", "025/165");
  assert.equal(indexLoads, 0, "the index was loaded before it was needed");
  await identify();
  assert.equal(indexLoads, 1);
  assert.equal(await field("Name on the card").inputValue(), "Pikachu");
  assert.equal(await field("Number on the card").inputValue(), "025/165");
  await head("Possible match");
  assert.equal(await panel.locator(".idName").innerText(), "Pikachu");
  await panel.getByText("151 · #025", { exact: true }).waitFor();
  for (const t of [
    "Name matches",
    "Number 025 matches",
    "Set total 165 matches",
  ])
    await panel.getByText(t, { exact: true }).waitFor();
  const others = await panel.locator(".idOther").count();
  assert(others >= 1 && others <= 4, "alternatives: " + others);
  const [top, bottom] = await strips();
  assert(isBand(top, "name"), "name strip shows " + top);
  assert(
    isBand(bottom, "number") && bottom[0] < 0.5,
    "number strip shows " + bottom,
  );
  assert.deepEqual(calls, []);
  assert.equal(await p.evaluate(() => window.workers), 1);
  ok("a read card is matched to a saved one with no request");

  assert.deepEqual(await values(), ["", "", "Unchecked"]);
  assert.equal(await p.getByRole("group", { name: "Finish" }).count(), 0);
  const small = await panel
    .locator("button, input")
    .evaluateAll((l) =>
      l.map((e) => e.getBoundingClientRect().height).filter((h) => h < 48),
    );
  assert.deepEqual(small, []);
  for (const width of [360, 390]) {
    await p.setViewportSize({ width, height: 844 });
    assert(
      await p.locator(".sheet").evaluate((e) => e.scrollWidth <= e.clientWidth),
      "sideways scroll at " + width,
    );
  }
  await p.screenshot({ path: "/private/tmp/holo-identify.png" });

  // Another one can be looked at, refused, and nothing is filled in by that.
  const second = panel.locator(".idOther").first();
  await second.click();
  assert.notEqual(
    await panel.getByText("151 · #025", { exact: true }).count(),
    0,
  );
  await button("Not this one").click();
  assert.deepEqual(await values(), ["", "", "Unchecked"]);
  await panel
    .locator(".compare + .idName + small", { hasText: "151 · #025" })
    .waitFor();
  await button("Use this printing").click();
  await panel.waitFor({ state: "detached" });
  assert.deepEqual(await values(), ["Pikachu", "151 #025", "Needs review"]);
  ok("nothing is filled in before Use this printing, and then all of it");

  const finish = p.getByRole("group", { name: "Finish" });
  await finish.waitFor();
  await p.screenshot({ path: "/private/tmp/holo-identify-finish.png" });
  assert.deepEqual(await finish.getByRole("button").allInnerTexts(), [
    "Normal",
    "Reverse holo",
  ]);
  assert.equal((await values())[1], "151 #025");
  await button("Normal").click();
  await button("Reverse holo").click();
  assert.equal((await values())[1], "151 #025 · Reverse holo");
  ok("two finishes: asked, with only those, and written in words");

  // ---- Saved, reopened: not read again ----
  await button("Save item").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  const [photo] = await table("photos");
  for (let n = 0; ; n++) {
    if ((await table("checks")).some((r) => r.id === "t:" + photo.id)) break;
    assert(n < 40, "the reading was not stored");
    await p.waitForTimeout(50);
  }
  await p.reload();
  await button("Collection").click();
  await p.locator(".grid button", { hasText: "Pikachu" }).first().click();
  await button("Identify card").click();
  await panel.waitFor();
  assert.equal(await field("Number on the card").inputValue(), "025/165");
  await head("Possible match");
  assert.equal(await p.evaluate(() => window.workers), 0);
  // The linked item shows its catalogue picture as before; nothing was looked up.
  assert(
    calls.every((u) => !u.includes("api.tcgdex.net")),
    calls.join(),
  );
  await field("Close").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  ok("a reopened saved item uses the stored reading");

  // ---- One finish: nothing asked. Older cards print the number on the right ----
  await capture("Pikachu", "58/102", { right: true });
  await identify();
  assert.equal(await field("Number on the card").inputValue(), "58/102");
  const right = (await strips())[1];
  assert(
    isBand(right, "number") && right[0] > 0.5,
    "number strip shows " + right,
  );
  await panel.getByText("Base Set · #58", { exact: true }).first().waitFor();
  await button("Use this printing").click();
  await panel.waitFor({ state: "detached" });
  assert.deepEqual(await values(), ["Pikachu", "Base Set #58", "Needs review"]);
  await p.waitForTimeout(300);
  assert.equal(await finish.count(), 0);
  await close();
  ok("one finish: no question");

  // ---- The regulation mark read as part of the number ----
  await capture("Pikachu ex", "H238/H191");
  await identify();
  assert.equal(await field("Number on the card").inputValue(), "238/191");
  await panel.getByText(/^Possibly 238\/191\. Check it/).waitFor();
  await panel
    .locator(".idName + small", { hasText: "Surging Sparks · #238" })
    .waitFor();
  // Typing replaces the reading, in words as well.
  await field("Number on the card").fill("238/19");
  await panel.getByText(/^Using the number you typed\./).waitFor();
  assert.equal(await panel.getByText(/Possibly 238/).count(), 0);
  await field("Name on the card").fill("Pikachu");
  await panel.getByText(/^Using the name you entered\./).waitFor();
  assert.equal(await panel.getByText(/Possibly/).count(), 0);
  await close();
  ok("a stray letter is left out, and a typed value replaces the reading");

  // ---- Name read, number not: typing it is enough ----
  calls.length = 0;
  await capture("Pikachu", "");
  await identify();
  assert.equal(await field("Number on the card").inputValue(), "");
  await panel.getByText(/No number could be read, so type it in/).waitFor();
  await head("Several printings share this name: add the number to narrow it");
  await p.screenshot({ path: "/private/tmp/holo-identify-name.png" });
  await field("Number on the card").fill("43/185");
  await head("Possible match");
  await panel
    .getByText("Vivid Voltage · #43", { exact: true })
    .first()
    .waitFor();
  await field("Number on the card").fill("999");
  await head("Nothing on this phone fits “Pikachu” 999");
  assert.equal(await button("Use this printing").count(), 0);
  await field("Number on the card").fill("??");
  await panel.getByText(/does not look like a card number/).waitFor();
  assert(await send().isDisabled());
  assert.deepEqual(calls, []);
  assert.deepEqual(await values(), ["", "", "Unchecked"]);
  await close();
  ok("a typed number finds the printing as well as a read one");

  // ---- A printing known only from the bundled index, with no connection ----
  await capture("Furret", "");
  // The app's own files stay reachable, as they are inside the APK.
  reachable = false;
  await identify();
  assert.equal(await field("Name on the card").inputValue(), "Furret");
  await field("Number on the card").fill("136/189");
  await panel
    .locator(".idName + small", { hasText: "Darkness Ablaze · #136" })
    .waitFor();
  assert.deepEqual(await values(), ["", "", "Unchecked"]);
  await button("Use this printing").click();
  await panel.waitFor({ state: "detached" });
  assert.deepEqual(await values(), [
    "Furret",
    "Darkness Ablaze #136",
    "Needs review",
  ]);
  assert.equal(await finish.count(), 0);
  await p.getByText(/Linked to catalogue card swsh3-136/).waitFor();
  await p.getByText("No picture on this phone", { exact: true }).waitFor();
  await p
    .getByText("No picture on this phone", { exact: true })
    .scrollIntoViewIfNeeded();
  await p.screenshot({ path: "/private/tmp/holo-identify-index.png" });
  assert.equal(await p.locator(".compare img").count(), 1);
  await button("Save item").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  const kept = (await table("items")).find((x) => x.name === "Furret");
  assert.equal(kept.ref, "swsh3-136");
  assert(!(await table("cards")).some((x) => x.id === "swsh3-136"));
  await button("Collection").click();
  await p.locator(".grid button", { hasText: "Furret" }).first().click();
  await button("Unlink swsh3-136").click();
  assert.equal(await p.getByText(/Linked to catalogue card/).count(), 0);
  await close();
  assert.deepEqual(calls, []);
  reachable = true;
  ok(
    "a read name and a typed number give the printing from the index, offline",
  );

  // ---- A card that does not fill the frame ----
  await capture("Pikachu", "025/165", { margin: 0.2 });
  await identify();
  assert.equal(await field("Name on the card").inputValue(), "Pikachu");
  // The strips are not where it was read, so they are not shown as if they were.
  await panel
    .getByText(/came from the text of the whole photo, not the top/)
    .waitFor();
  assert.equal(
    await panel.getByRole("img", { name: /^Top of your photo/ }).count(),
    0,
  );
  await close();
  ok("the whole photo is read when the bands miss, and that is said");

  // ---- A noisy reading matched to a real name ----
  await capture("Pikachul", "025/165");
  await identify();
  assert.equal(await field("Name on the card").inputValue(), "Pikachu");
  await panel
    .getByText("Name was read as “Pikachul”; closest is Pikachu")
    .waitFor();
  assert.equal(
    await panel.getByText("Name matches", { exact: true }).count(),
    0,
  );
  // A name the owner types is theirs, and can match.
  await field("Name on the card").fill("pikachu");
  await panel.getByText("Name matches", { exact: true }).waitFor();
  // The list never lags behind the boxes: checked before anything else can run.
  const instant = await panel.evaluate((el) => {
    const box = el.querySelector("input[placeholder]");
    const put = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "value",
    ).set;
    return ["58/102", "58/999", "025/165"].map((v) => {
      put.call(box, v);
      box.dispatchEvent(new Event("input", { bubbles: true }));
      return el.querySelector(".idName + small")?.textContent || "none";
    });
  });
  assert.deepEqual(instant, ["Base Set · #58", "none", "151 · #025"]);
  assert.equal(
    await field("Name on the card").getAttribute("maxlength"),
    "100",
  );
  assert.equal(
    await field("Number on the card").getAttribute("maxlength"),
    "20",
  );
  await close();
  ok("evidence says what was read, and the list keeps up with the boxes");

  // ---- Online, only when asked ----
  calls.length = 0;
  await capture("Zorblax", "H007/H250");
  await identify();
  assert.equal(await field("Name on the card").inputValue(), "Zorblax");
  await head("Nothing on this phone fits “Zorblax” 007/250");
  assert.deepEqual(calls, []);
  assert.equal(await send().innerText(), "Send “Zorblax” and “7” to TCGdex");
  await send().click();
  await head("Possible match");
  const api = calls.filter((u) => u.includes("api.tcgdex.net"));
  assert.equal(
    api[0],
    "https://api.tcgdex.net/v2/en/cards?name=Zorblax&localId=7",
  );
  assert.deepEqual(api.slice(1).sort(), [
    "https://api.tcgdex.net/v2/en/cards/zz01-007",
    "https://api.tcgdex.net/v2/en/cards/zz02-007",
  ]);
  // Neither set is in the index, so nothing here separates the two. That is
  // said, and the other one can be picked.
  await panel
    .getByText("2 printings fit equally well.", { exact: true })
    .waitFor();
  const other = panel.locator(".idOther", { hasText: "First New Set · #007" });
  await other
    .getByText("same number in a different set", { exact: true })
    .waitFor();
  await other.click();
  await panel
    .locator(".idName + small", { hasText: "First New Set · #007" })
    .waitFor();
  await panel.locator(".idOther").first().scrollIntoViewIfNeeded();
  await p.screenshot({ path: "/private/tmp/holo-identify-online.png" });
  assert.deepEqual(await values(), ["", "", "Unchecked"]);
  assert(!(await table("cards")).some((c) => c.id === "zz01-007"));
  await button("Use this printing").click();
  await finish.waitFor();
  assert.deepEqual(await values(), [
    "Zorblax",
    "First New Set #007",
    "Needs review",
  ]);
  assert((await table("cards")).some((c) => c.id === "zz01-007"));
  await close();
  ok("the online step sends the name and number, after its button");

  // ---- Answers that cannot be used ----
  const cached = (await table("cards")).length;
  await capture("Pikachu", "");
  await identify();
  for (const [name] of Object.values(broken)) {
    await field("Name on the card").fill(name);
    await field("Number on the card").fill("1");
    await send().click();
    await panel
      .getByText(
        name === "Hugecard"
          ? /Could not reach TCGdex|Card unavailable/
          : /^\s*Card unavailable/,
      )
      .waitFor();
    assert.equal(await button("Use this printing").count(), 0, name);
  }
  await button("Hide card match").click();
  await field("Name").fill("Wrongid");
  await button("Match printing online").click();
  await p.locator(".strip button", { hasText: "zz10-1" }).click();
  await p
    .locator("aside[role=status]", { hasText: "Card unavailable" })
    .waitFor();
  assert.equal((await values())[1], "");
  assert.equal((await table("cards")).length, cached);
  await close();
  ok("a card with a wrong id, wrong types or a huge answer is unavailable");

  // ---- Late answers ----
  await capture("Zorblax", "007/250");
  await identify();
  let release = hold();
  await send().click();
  await panel.getByText("Looking online", { exact: true }).waitFor();
  await field("Number on the card").fill("35");
  await send().waitFor();
  release();
  await p.waitForTimeout(400);
  assert.equal(await button("Use this printing").count(), 0);
  await head("Nothing on this phone fits “Zorblax” 35");
  // The answer to the question now asked does count.
  await send().click();
  await panel
    .locator(".idName + small", { hasText: "Third New Set · #035" })
    .waitFor();

  // Accepting while the write is held up, then changing category.
  const lock = () =>
    p.evaluate(
      () =>
        new Promise((ready) => {
          indexedDB.open("HoloVault").onsuccess = (e) => {
            const db = e.target.result;
            let on = true;
            window.unlock = () => (on = false);
            const store = db
              .transaction("cards", "readwrite")
              .objectStore("cards");
            const spin = () => {
              ready();
              if (on) store.count().onsuccess = spin;
              else db.close();
            };
            store.count().onsuccess = spin;
          };
        }),
    );
  await lock();
  await button("Use this printing").click();
  assert(await button("Use this printing").isDisabled());
  assert(await field("Number on the card").isDisabled());
  await p.getByLabel("Category").selectOption("Game");
  await p.evaluate(() => window.unlock());
  await p.waitForTimeout(400);
  assert.deepEqual(await values(), ["", "", "Unchecked"]);
  await close();

  // The manual strip follows the same rules.
  await capture("Zorblax", "");
  await field("Name").fill("Zorblax");
  release = hold();
  await button("Match printing online").click();
  await field("Name").fill("Zorb");
  release();
  await p.waitForTimeout(300);
  assert.equal(
    await p.locator(".strip button", { hasText: "zz01" }).count(),
    0,
  );
  await close();
  ok("an answer to earlier words, or for another category, is dropped");

  // ---- No connection ----
  for (const how of ["unreachable", "offline"]) {
    calls.length = 0;
    await capture("Pikachu", "025/165");
    await identify();
    await head("Possible match");
    if (how === "offline") {
      // Said before any tap, and taken back when the connection returns.
      const off = button("Offline: online search unavailable");
      const why = panel.getByText(/^You are offline, so nothing can be sent/);
      await ctx.setOffline(true);
      await off.waitFor();
      assert(await off.isDisabled());
      await why.waitFor();
      await ctx.setOffline(false);
      await send().waitFor();
      assert.equal(await why.count(), 0);
      await ctx.setOffline(true);
      await off.waitFor();
      assert.deepEqual(calls, []);
    } else {
      reachable = false;
      await send().click();
      await panel.getByText(/Could not reach TCGdex/).waitFor();
    }
    await head("Possible match");
    await button("Use this printing").click();
    assert.equal((await values())[1], "151 #025");
    await ctx.setOffline(false);
    reachable = true;
    await close();
  }
  ok("no connection is said plainly and saved cards still work");

  // ---- A catalogue picture that will not load ----
  await p.evaluate(
    (card) =>
      new Promise((done) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const db = e.target.result,
            tx = db.transaction(["cards", "items"], "readwrite");
          tx.objectStore("cards").put(card);
          tx.objectStore("items").put({
            id: "lost-picture",
            name: "Lost picture",
            category: "Pokémon",
            ref: card.id,
            detail: "",
            photoIds: [],
            auth: "Unchecked",
            condition: "Unknown",
            sales: [],
            notes: "",
            created: Date.now(),
          });
          tx.oncomplete = () => (db.close(), done());
        };
      }),
    {
      id: "sm1-7",
      localId: "7",
      name: "Fomantis",
      set: "Sun & Moon",
      image: "https://assets.tcgdex.net/en/sm/sm1/7",
    },
  );
  await p.reload();
  await button("Collection").click();
  await p.locator(".grid button", { hasText: "Lost picture" }).click();
  await p.getByText("No picture on this phone", { exact: true }).waitFor();
  assert.equal(await p.getByAltText("Catalogue reference").count(), 0);
  await field("Close").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  ok("a picture that fails to load leaves words, not a broken image");

  // ---- Other categories keep the plain reader ----
  await capture("Pikachu", "025/165", { margin: 0.2 });
  await p.getByLabel("Category").selectOption("Game");
  assert.equal(await button("Identify card").count(), 0);
  await button("Read text").click();
  const text = field("Text read from the photo");
  await text.waitFor({ timeout: 60000 });
  assert.match(await text.inputValue(), /Pikachu/);
  assert.deepEqual(await values(), ["", "", "Unchecked"]);
  p.once("dialog", (d) => d.accept());
  await p.locator(".sheet .strip button", { hasText: "Remove" }).click();
  await text.waitFor({ state: "detached" });
  await close();
  ok("other categories read text only, and it goes with its photo");

  // ---- The life of a reading ----
  await p.reload();
  let openIndexFile;
  const waiting = new Promise((ok) => (openIndexFile = ok));
  const chunk = /\/catalogue-[^/]*\.js$/;
  await p.route(chunk, async (route) => {
    await waiting;
    await route.continue();
  });
  await capture("Pikachu", "025/165");
  await button("Identify card").click();
  await p.getByText("Reading the card", { exact: true }).waitFor();
  await close();
  openIndexFile();
  await p.waitForTimeout(500);
  assert.equal(await p.evaluate(() => window.workers), 0);
  await p.unroute(chunk);
  ok("nothing is read for an editor that has closed");

  await capture("Pikachu", "025/165");
  await field("Name").fill("Read twice");
  await button("Save item").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  const reopen = async () => {
    await button("Collection").click();
    await p.locator(".grid button", { hasText: "Read twice" }).click();
    await button("Identify card").click();
    await p.getByText("Reading the card", { exact: true }).waitFor();
  };
  await p.evaluate(() => (window.stall = true));
  await reopen();
  await p.waitForFunction(() => window.workers === 1);
  await button("Hide card match").click();
  await button("Identify card").click();
  await field("Close").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  await reopen();
  await p.waitForTimeout(300);
  assert.equal(await p.evaluate(() => window.workers), 1);
  await p.evaluate(() => window.resume());
  await panel.waitFor({ timeout: 60000 });
  assert.equal(await field("Number on the card").inputValue(), "025/165");
  assert.deepEqual(
    await p.evaluate(() => [window.workers, window.ended]),
    [1, 1],
  );
  await field("Close").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  ok("a photo being read is not read a second time");

  await p.clock.install();
  await p.reload();
  await p.locator("nav").waitFor();
  await p.evaluate(() => (window.stall = true));
  await capture("Pikachu", "025/165");
  await button("Identify card").click();
  await p.waitForFunction(() => window.workers === 1);
  await p.clock.fastForward(55000);
  assert.equal(await panel.count(), 0);
  await p.clock.fastForward(6000);
  await panel
    .getByText(/took longer than a minute, so it was stopped/)
    .waitFor();
  assert.deepEqual(
    await p.evaluate(() => [window.workers, window.ended]),
    [1, 1],
  );
  // Typing still works, and asking again starts afresh.
  await field("Name on the card").fill("Pikachu");
  await field("Number on the card").fill("025/165");
  await head("Possible match");
  await p.evaluate(() => (window.stall = false));
  await button("Hide card match").click();
  await identify();
  assert.equal(await field("Number on the card").inputValue(), "025/165");
  await close();
  ok("a reading is stopped after a minute and that is said");

  // Whatever was cached in all of this can be backed up.
  for (const c of await table("cards")) checkRow("cards", c);

  assert.deepEqual(errors, []);
  console.log("identify UI tests passed: " + passed);
} finally {
  await browser.close();
  await server.close();
}
