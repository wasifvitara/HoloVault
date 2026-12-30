// The card match panel in the built app, with the real bundled OCR reading
// generated card fronts. Every request to another host is answered here or
// refused, and recorded. Needs a build: npm test makes one.
import { chromium } from "playwright";
import { preview } from "vite";
import assert from "node:assert/strict";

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
await ctx.route(
  (url) =>
    url.origin !== new URL(root).origin && /^https?:$/.test(url.protocol),
  (route) => {
    const url = new URL(route.request().url());
    calls.push(url.href);
    if (!reachable || url.hostname !== "api.tcgdex.net") return route.abort();
    const id = decodeURIComponent(url.pathname.split("/cards/")[1] || "");
    const brief = ([id, c]) => ({ id, name: c.name, localId: c.localId });
    const body = id
      ? remote[id] && { id, ...remote[id] }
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
      status: body ? 200 : 404,
      headers: { "access-control-allow-origin": "*" },
      contentType: "application/json",
      body: JSON.stringify(body || {}),
    });
  },
);
// Each read of a photo starts one OCR worker.
await p.addInitScript(() => {
  window.workers = 0;
  const Real = window.Worker;
  window.Worker = class extends Real {
    constructor(...args) {
      super(...args);
      window.workers++;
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
  assert((await panel.locator(".idStrip").count()) >= 2);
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
  await panel.getByText("Base Set · #58", { exact: true }).first().waitFor();
  await button("Use this printing").click();
  await panel.waitFor({ state: "detached" });
  assert.deepEqual(await values(), ["Pikachu", "Base Set #58", "Needs review"]);
  await p.waitForTimeout(300);
  assert.equal(await finish.count(), 0);
  await close();
  ok("one finish: no question");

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
  await close();
  ok("the whole photo is read when the bands miss");

  // ---- Online, only when asked ----
  calls.length = 0;
  await capture("Zorblax", "007/250");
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

  // ---- No connection ----
  for (const how of ["unreachable", "offline"]) {
    calls.length = 0;
    await capture("Pikachu", "025/165");
    await identify();
    await head("Possible match");
    if (how === "offline") await ctx.setOffline(true);
    else reachable = false;
    await send().click();
    await panel
      .getByText(
        how === "offline"
          ? /You are offline, so nothing was sent/
          : /Could not reach TCGdex/,
      )
      .waitFor();
    if (how === "offline") assert.deepEqual(calls, []);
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
  await close();
  ok("other categories read text only");

  assert.deepEqual(errors, []);
  console.log("identify UI tests passed: " + passed);
} finally {
  await browser.close();
  await server.close();
}
