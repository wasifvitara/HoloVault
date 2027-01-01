// "Ask Claude" in the built app: the Settings section and the card match panel,
// with a stand-in for the Android shell. Every request to another host is refused
// and recorded. Needs a build: npm test makes one.
import { chromium } from "playwright";
import { preview } from "vite";
import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";

const server = await preview({ preview: { host: "127.0.0.1", port: 4197, strictPort: true } });
const root = server.resolvedUrls.local[0];
const browser = await chromium.launch({ channel: "chrome", headless: true });
let passed = 0;
const ok = (name) => {
  passed++;
  console.log("  ok", name);
};

const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
const p = await ctx.newPage();
p.setDefaultTimeout(8000);
const errors = [],
  calls = [];
let sdkLoads = 0;
p.on("pageerror", (e) => errors.push(String(e)));
p.on("request", (r) => {
  if (/\/claudesdk-[^/]*\.js$/.test(r.url())) sdkLoads++;
});
await ctx.route(
  (url) => url.origin !== new URL(root).origin && /^https?:$/.test(url.protocol),
  (route) => {
    calls.push(route.request().url());
    return route.abort();
  },
);

// The shell, kept here so that it outlives a reload. `answer` is the next reply to a
// photo: an object, or a function of the message. `gate` holds replies back.
const DEFAULT = { key: false, month: "2027-01", spent: 0, requests: 0, budget: 5000000000 };
let state = { ...DEFAULT },
  answer = null,
  dialog = () => {},
  deaf = false,
  confirmed = true,
  gate = null;
const heard = [],
  photos = [];
const reading = (over = {}) => ({
  name: "Pikachu",
  number: "025",
  printed_total: "165",
  set_name: "151",
  confidence: "high",
  wear: ["whitening along the top edge", "small crease at the lower left corner"],
  ...over,
});
const reply = (out, over = {}) => ({
  status: 200,
  requestId: "req_1",
  retryAfter: "",
  body: JSON.stringify({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-opus-5-6",
    content: [{ type: "text", text: JSON.stringify(out) }],
    stop_reason: "end_turn",
    usage: { input_tokens: 2300, output_tokens: 90 },
    ...over,
  }),
});
await ctx.exposeFunction("shellHears", async (text) => {
  const m = /^claude:([a-z]+):([0-9a-f]{16})(?::(.*))?$/s.exec(text);
  if (!m) return null;
  const [, verb, id, rest] = m;
  heard.push(verb);
  if (deaf) return null;
  let out;
  if (verb === "state") out = state;
  if (verb === "key") {
    dialog();
    out = state;
  }
  if (verb === "budget") {
    // A higher one waits for the owner, in the shell's own dialog.
    const agreed = +rest <= state.budget || (await confirmed);
    if (agreed) state = { ...state, budget: +rest };
    out = state;
  }
  if (verb === "send") {
    const message = JSON.parse(rest);
    photos.push({ message, raw: rest, body: JSON.parse(message.body) });
    await gate;
    const r = typeof answer === "function" ? answer(message) : answer;
    if (r.status) state = { ...state, requests: state.requests + 1, spent: state.spent + 10000000 };
    out = { ...r, state };
  }
  return "claude:" + verb + ":" + id + ":" + JSON.stringify(out);
});
await ctx.addInitScript(() => {
  // With window.stall set, the phone's own reader gets nothing to do until
  // window.resume() is called.
  const waiting = [];
  window.resume = () => {
    window.stall = false;
    waiting.splice(0).forEach((send) => send());
  };
  const Real = window.Worker;
  window.Worker = class extends Real {
    postMessage(...args) {
      if (window.stall) waiting.push(() => super.postMessage(...args));
      else super.postMessage(...args);
    }
  };
  window.connect = () => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = async (e) => {
      const out = await window.shellHears(String(e.data));
      if (out) port1.postMessage(out);
    };
    window.postMessage("vault", "*", [port2]);
  };
  addEventListener("load", () => !sessionStorage.getItem("bare") && window.connect());
});

// Edits are thrown away whenever the editor asks.
p.on("dialog", (d) => d.accept());
const button = (name) => p.getByRole("button", { name, exact: true });
const field = (label) => p.getByLabel(label, { exact: true });
const panel = p.getByRole("region", { name: "Card match" });
const read = p.getByRole("region", { name: "What Claude read" });
const head = (text) => panel.locator(".idHead", { hasText: text }).waitFor();
const sendIt = button("Send this photo to Claude");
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
// A picture with nothing on it that the phone's own reader could read.
const picture = (shade, width = 1074, height = 1500) =>
  p.evaluate(
    async ([shade, width, height]) => {
      const c = document.createElement("canvas");
      c.width = width;
      c.height = height;
      const g = c.getContext("2d");
      g.fillStyle = shade;
      g.fillRect(0, 0, width, height);
      g.fillStyle = "#7fb4d6";
      g.fillRect(90, 180, 400, 300);
      const blob = await new Promise((ok) => c.toBlob(ok, "image/png"));
      return [...new Uint8Array(await blob.arrayBuffer())];
    },
    [shade, width, height],
  );
// A card front with printed text that the phone's own reader can read.
const front = (name, number) =>
  p.evaluate(
    async ([name, number]) => {
      const c = document.createElement("canvas");
      c.width = 1074;
      c.height = 1500;
      const g = c.getContext("2d");
      g.fillStyle = "#f3df7c";
      g.fillRect(0, 0, 1074, 1500);
      g.fillStyle = "#7fb4d6";
      g.fillRect(90, 180, 894, 600);
      g.fillStyle = "#111";
      g.font = "bold 62px Arial";
      g.fillText(name, 190, 118);
      g.font = "24px Arial";
      g.fillText(number, 130, 1432);
      const blob = await new Promise((ok) => c.toBlob(ok, "image/png"));
      return [...new Uint8Array(await blob.arrayBuffer())];
    },
    [name, number],
  );
const capture = async (shade, ...size) => add(await picture(shade, ...size));
async function add(bytes) {
  const buffer = Buffer.from(bytes);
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
  await field("Close").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
};
const settings = async () => {
  await field("Settings").click();
  await p.locator("h2", { hasText: /^Claude$/ }).waitFor();
};
const tall = async (where) =>
  assert.deepEqual(
    await where
      .locator("button, input")
      .evaluateAll((l) =>
        l
          .map((e) => [e.textContent, e.getBoundingClientRect().height])
          .filter(([, h]) => h < 48),
      ),
    [],
  );
const fits = async () =>
  assert(
    await p.evaluate(() => {
      const s = document.querySelector(".sheet");
      return s.scrollWidth <= s.clientWidth;
    }),
    "the sheet scrolls sideways",
  );

try {
  await p.goto(root);
  await p.locator("nav").waitFor();
  await p.evaluate(
    () =>
      new Promise((done) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const db = e.target.result,
            tx = db.transaction(["meta"], "readwrite");
          // The daily price check has run, so any request seen here is ours.
          tx.objectStore("meta").put({ id: "checked", time: Date.now() });
          tx.oncomplete = () => (db.close(), done());
        };
      }),
  );

  // ---- Without the Android app, and without a key ----
  await p.evaluate(() => sessionStorage.setItem("bare", "1"));
  await p.reload();
  await p.locator("nav").waitFor();
  calls.length = 0;
  await settings();
  assert.equal(
    await p.locator("h2", { hasText: /^Claude$/ }).evaluate((h) => h.nextElementSibling.textContent),
    "Available in the Android app.",
  );
  await p.evaluate(() => sessionStorage.removeItem("bare"));
  await p.reload();
  await p.locator("nav").waitFor();
  await settings();
  await p.getByText("No key is set", { exact: true }).waitFor();
  await p.getByText(/only when you tap the button for that photo/).waitFor();
  await p.getByText(/no name, notes, prices or ids/).waitFor();
  assert.equal(await button("Replace or remove key").count(), 0);
  await close();
  await capture("#5a4a3c");
  await identify();
  await p.waitForTimeout(300);
  assert.equal(await panel.getByText(/Claude|Anthropic/).count(), 0);
  await close();
  assert.equal(sdkLoads, 0);
  assert.deepEqual(photos, []);
  ok("with no key only Settings mentions Claude, and the SDK is not loaded");

  // ---- Settings ----
  await settings();
  dialog = () => (state = { ...state, key: true });
  await button("Enter key").click();
  await p.getByText("Your key is set", { exact: true }).waitFor();
  // Closed without a change, then used to take the key away and put it back.
  dialog = () => {};
  await button("Replace or remove key").click();
  await p.getByText("Your key is set", { exact: true }).waitFor();
  dialog = () => (state = { ...state, key: false });
  await button("Replace or remove key").click();
  await p.getByText("No key is set", { exact: true }).waitFor();
  dialog = () => (state = { ...state, key: true });
  await button("Enter key").click();
  await p.getByText("Your key is set", { exact: true }).waitFor();
  ok("the key is entered, replaced and removed only through the shell's dialog");

  const models = p.getByRole("group", { name: "Model" });
  const picked = () => models.locator("[aria-pressed=true] b").innerText();
  assert.equal(await picked(), "Opus 5.6");
  assert.deepEqual(await models.locator("small").allInnerTexts(), [
    "About 1 US cent a photo",
    "About half a US cent a photo",
    "About a thirtieth of a US cent a photo",
    "Reads the card, but is not used for wear: in testing it reported wear that was not there.",
  ]);
  await p.getByText(/keeps what is sent to Opus 5.6 for 30 days/).waitFor();
  await models.getByRole("button", { name: /^Haiku 5.5/ }).click();
  assert.equal(await picked(), "Haiku 5.5");
  assert.equal(await p.getByText(/for 30 days/).count(), 0);
  await p.reload();
  await p.locator("nav").waitFor();
  await settings();
  assert.equal(await picked(), "Haiku 5.5");
  await models.getByRole("button", { name: /^Opus 5.6/ }).click();

  const budget = field("Monthly budget in US dollars");
  await p.getByText(/January 2027: 0 requests, US\$0.00 of US\$5.00 counted/).waitFor();
  assert.equal(await budget.inputValue(), "5");
  assert(await button("Save budget").isDisabled());
  for (const bad of ["", "-1", "50.01"]) {
    await budget.fill(bad);
    assert(await button("Save budget").isDisabled(), bad);
  }
  await budget.fill("2.5");
  await button("Save budget").click();
  await p.getByText(/US\$0.00 of US\$2.50/).waitFor();
  assert.equal(state.budget, 2500000000);
  // Raised: longer than an ordinary reply may take, then refused, then agreed to.
  let decide;
  confirmed = new Promise((done) => (decide = done));
  await budget.fill("9");
  await button("Save budget").click();
  await p.waitForTimeout(6000);
  assert(await budget.isDisabled());
  assert.equal(await p.getByText("Android did not confirm the change").count(), 0);
  decide(false);
  await p.getByText("Claude budget not changed").waitFor();
  assert.equal(await budget.inputValue(), "2.5");
  confirmed = true;
  await budget.fill("9");
  await button("Save budget").click();
  await p.getByText(/US\$0.00 of US\$9.00/).waitFor();
  await budget.fill("2.5");
  await button("Save budget").click();
  await p.getByText(/US\$0.00 of US\$2.50/).waitFor();
  for (const width of [360, 390]) {
    await p.setViewportSize({ width, height: 844 });
    await fits();
  }
  await tall(models);
  if (process.env.SHOTS) {
    await p.getByText(/January 2027/).scrollIntoViewIfNeeded();
    await p.screenshot({ path: process.env.SHOTS + "/budget.png" });
    await p.locator("h2", { hasText: /^Claude$/ }).scrollIntoViewIfNeeded();
    await p.screenshot({ path: process.env.SHOTS + "/settings.png" });
  }
  await close();
  deaf = true;
  await settings();
  await p.getByText("Claude settings could not be loaded.").waitFor();
  deaf = false;
  await close();
  ok("the model is remembered, and the budget is checked, saved and shown with the total");

  // ---- A reading, matched to an exact printing ----
  await capture("#604a3c", 2000, 2800);
  await field("Name").fill("SECRETNAME");
  await field("Set, number, finish or model").fill("SECRETDETAIL");
  await field("Wear, tests, missing parts or concerns").fill("SECRETNOTE");
  await field("My value (AUD)").fill("98765");
  await identify();
  await panel.getByText(/and nothing else about the item\. About 1 US cent a photo with Opus 5.6/).waitFor();
  await tall(panel);
  if (process.env.SHOTS) await p.screenshot({ path: process.env.SHOTS + "/offer.png" });
  assert.equal(sdkLoads, 0);
  assert.deepEqual(photos, []);
  answer = reply(reading());
  await sendIt.click();
  await read.waitFor();
  assert.equal(sdkLoads, 1);
  assert.equal(photos.length, 1);
  await read.getByText("Read by Claude Opus 5.6").waitFor();
  assert.deepEqual(await read.locator("dd").allInnerTexts(), ["Pikachu", "025/165", "151", "high"]);
  assert.equal(await field("Name on the card").inputValue(), "Pikachu");
  assert.equal(await field("Number on the card").inputValue(), "025/165");
  await head("Possible match");
  await panel.getByText("151 · #025", { exact: true }).waitFor();
  await panel.getByText("Set total 165 matches", { exact: true }).waitFor();
  await panel.getByText(/Read by Claude\. Check it against the card/).first().waitFor();
  ok("a reading from Claude gives the exact printing");

  const [sent] = photos;
  assert.deepEqual(Object.keys(sent.message).sort(), ["beta", "betas", "body", "version"]);
  const [message] = sent.body.messages;
  assert.equal(sent.body.messages.length, 1);
  assert.deepEqual(message.content.map((c) => c.type), ["image", "text"]);
  const { data, media_type } = message.content[0].source;
  assert.equal(media_type, "image/jpeg");
  const size = await p.evaluate(async (data) => {
    const img = await createImageBitmap(
      new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))]),
    );
    return [img.width, img.height];
  }, data);
  assert(Math.max(...size) === 1400, "sent at " + size);
  const words = JSON.stringify({ ...sent.body, messages: [{ ...message, content: [message.content[1]] }] });
  const ids = [...(await table("items")), ...(await table("photos")), ...(await table("checks"))]
    .flatMap((r) => [r.id, r.id.slice(2)]);
  for (const secret of ["SECRETNAME", "SECRETDETAIL", "SECRETNOTE", "98765", ...ids])
    assert(!words.includes(secret) && !sent.message.betas.includes(secret), "sent " + secret);
  assert.deepEqual(Object.keys(sent.body).sort(), ["max_tokens", "messages", "model", "output_config", "system"]);
  // No text hides in the picture either: it is a fresh JPEG with no metadata.
  const bytes = Buffer.from(data, "base64").toString("latin1");
  assert(!/Exif|SECRET|http/.test(bytes));
  ok("the request has one photo of at most 1,400 pixels and nothing about the item");

  // ---- Wear ----
  const notes = field("Wear, tests, missing parts or concerns");
  await read.getByText("These are observations from one photo, not a grade and not proof of authenticity.").waitFor();
  assert.equal(await notes.inputValue(), "SECRETNOTE");
  await button("Add to notes: small crease at the lower left corner").click();
  assert.equal(await notes.inputValue(), "SECRETNOTE; small crease at the lower left corner");
  assert(await button("Added to notes: small crease at the lower left corner").isDisabled());
  await button("Add to notes: whitening along the top edge").click();
  assert.equal(
    await notes.inputValue(),
    "SECRETNOTE; small crease at the lower left corner; whitening along the top edge",
  );
  await tall(panel);
  for (const width of [360, 390]) {
    await p.setViewportSize({ width, height: 844 });
    await fits();
  }
  if (process.env.SHOTS) {
    await read.scrollIntoViewIfNeeded();
    await p.screenshot({ path: process.env.SHOTS + "/reading.png" });
  }
  ok("wear is added to the notes one line at a time");

  // ---- Corrected, and put back ----
  await field("Number on the card").fill("4/102");
  await panel.getByText(/Using the number you typed/).waitFor();
  await button("Use what Claude read").click();
  assert.equal(await field("Number on the card").inputValue(), "025/165");
  assert.equal(await button("Use what Claude read").count(), 0);
  await button("Use this printing").click();
  await panel.waitFor({ state: "detached" });
  assert.equal(await field("Name").inputValue(), "Pikachu");
  assert.equal(await p.getByLabel("Authenticity").inputValue(), "Needs review");
  ok("what Claude read can be corrected, put back and accepted");

  // ---- Not paid for twice ----
  await identify();
  await read.waitFor();
  assert.equal(await sendIt.count(), 0);
  await button("Save item").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  await p.reload();
  await p.locator("nav").waitFor();
  const [photo] = await table("photos");
  const row = (await table("checks")).find((r) => r.id === "c:" + photo.id);
  assert.deepEqual(Object.keys(row.answers), ["claude-opus-5-6"]);
  const openItem = async () => {
    await button("Collection").click();
    await p.getByText("Pikachu", { exact: true }).first().click();
    await button("Identify card").waitFor();
  };
  await openItem();
  await identify();
  await read.waitFor();
  assert.equal(await field("Number on the card").inputValue(), "025/165");
  await field("Close").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  assert.equal(photos.length, 1);
  // Another model has not been asked, and neither has anyone with other instructions.
  await p.evaluate(() => localStorage.setItem("claudeModel", "claude-sonnet-5-6"));
  await openItem();
  await identify();
  await sendIt.waitFor();
  await panel.getByText(/with Sonnet 5.6/).waitFor();
  await field("Close").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  await p.evaluate(
    (row) =>
      new Promise((done) => {
        localStorage.removeItem("claudeModel");
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const db = e.target.result,
            tx = db.transaction("checks", "readwrite");
          tx.objectStore("checks").put({ ...row, v: 0 });
          tx.oncomplete = () => (db.close(), done());
        };
      }),
    row,
  );
  await p.reload();
  await p.locator("nav").waitFor();
  await openItem();
  await identify();
  await sendIt.waitFor();
  assert.equal(photos.length, 1);
  ok("an answer is kept by photo, model and version of the instructions");

  // ---- Refusals, in plain words, with nothing filled in ----
  const denied = (message) => ({
    ...reply({}),
    status: 400,
    body: JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } }),
  });
  const warned = panel.locator(".askClaude .idWarn");
  for (const [out, want] of [
    [{ status: 0, error: "budget" }, "Not enough of this month’s Claude budget of US$2.50 is left for this model, so nothing was sent. A cheaper model or a higher budget in Settings may let it through."],
    [{ status: 0, error: "offline" }, "You are offline, so nothing was sent."],
    [reply({}, { stop_reason: "refusal", content: [] }), "Claude declined to read this photo. Try another photo, or another model in Settings."],
    [reply({}, { stop_reason: "max_tokens", content: [{ type: "text", text: '{"name":"P' }] }), "Claude’s answer was cut short, so it was not used."],
    [denied(""), "Anthropic could not accept this request."],
    [
      denied("You have reached your <b>API</b> usage limits."),
      "Anthropic could not accept this request. Anthropic said: “You have reached your <b>API</b> usage limits.”",
    ],
  ]) {
    answer = out;
    await sendIt.click();
    await warned.filter({ hasText: want }).waitFor();
    assert.equal((await warned.innerText()).trim(), want);
    assert.equal(await warned.locator("b").count(), 0);
  }
  assert.equal(photos.length, 7);
  assert.equal(await read.count(), 0);
  // No answer, that is. That the photo was read, and charged for, without one is kept.
  const { answers: none, failed } = (await table("checks")).find((r) => r.id === "c:" + photo.id);
  assert.deepEqual([none, failed], [{}, { "claude-opus-5-6": "cut" }]);
  ok("the budget and other refusals are said plainly and nothing is kept");

  // ---- Typed while Claude was reading ----
  let open;
  gate = new Promise((done) => (open = done));
  answer = reply(reading({ name: "Gligar", number: "58", printed_total: "102", wear: [] }), {
    model: "claude-opus-5-5",
  });
  await sendIt.click();
  await button("Claude is reading the photo").waitFor();
  await field("Name on the card").fill("My own words");
  open();
  gate = null;
  await read.getByText("Read by Claude opus-5-5").waitFor();
  await read.getByText(/None pointed out in this photo/).waitFor();
  assert.equal(await field("Name on the card").inputValue(), "My own words");
  await button("Use what Claude read").click();
  assert.equal(await field("Name on the card").inputValue(), "Gligar");
  await field("Close").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  ok("a late answer does not replace what was typed meanwhile");

  // ---- Closed while Claude was reading ----
  await capture("#123456");
  await identify();
  gate = new Promise((done) => (open = done));
  answer = reply(reading());
  const before = photos.length;
  await sendIt.click();
  await button("Claude is reading the photo").waitFor();
  while (photos.length === before) await p.waitForTimeout(20);
  await button("Hide card match").click();
  await identify();
  await button("Claude is reading the photo").waitFor();
  open();
  gate = null;
  await read.waitFor();
  assert.equal(photos.length, before + 1);
  await close();
  // Settings has the figures as they stand after the last answer.
  await settings();
  await p.getByText("January 2027: " + state.requests + " requests, US$0.0" + state.requests).waitFor();
  await close();
  // The shell's month, whatever the phone's calendar says.
  state = { ...state, month: "2031-02" };
  await settings();
  await p.getByText("February 2031: " + state.requests + " requests").waitFor();
  assert.equal(await p.getByText(/This month|January 2027/).count(), 0);
  state = { ...state, month: "2027-01" };
  await close();
  ok("closing and reopening the panel does not send the photo again");

  // ---- The item closed and opened again while Claude was reading ----
  // Opening it again reads the photo from storage: the same id, another Blob.
  await capture("#654321");
  await field("Name").fill("Opened twice");
  await button("Save item").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  const openTwice = async () => {
    await button("Collection").click();
    await p.getByText("Opened twice", { exact: true }).first().click();
    await button("Identify card").waitFor();
    await button("Identify card").click();
  };
  await openTwice();
  gate = new Promise((done) => (open = done));
  answer = reply(reading());
  const once = photos.length;
  await sendIt.click();
  while (photos.length === once) await p.waitForTimeout(20);
  await close();
  await openTwice();
  await button("Claude is reading the photo").waitFor();
  assert.equal(await sendIt.count(), 0);
  open();
  gate = null;
  await read.waitFor();
  await read.getByText("025/165", { exact: true }).waitFor();
  await close();
  await openTwice();
  await read.waitFor();
  assert.equal(photos.length, once + 1);
  await close();
  ok("an item opened again finds the request on its way, and the photo is sent once");

  // ---- A failure that arrives after the item has closed ----
  await capture("#778899");
  await field("Name").fill("Left early");
  await button("Save item").click();
  await p.locator(".sheet").waitFor({ state: "detached" });
  const comeBack = async () => {
    await button("Collection").click();
    await p.getByText("Left early", { exact: true }).first().click();
    await button("Identify card").waitFor();
    await identify();
  };
  const leaveAndFail = async (out) => {
    gate = new Promise((done) => (open = done));
    answer = out;
    const n = photos.length,
      states = heard.filter((v) => v === "state").length;
    await sendIt.click();
    while (photos.length === n) await p.waitForTimeout(20);
    await close();
    open();
    gate = null;
    // The figures are asked for again once the request has settled.
    while (heard.filter((v) => v === "state").length === states) await p.waitForTimeout(20);
  };
  const lost = warned.filter({
    hasText: "The connection to Claude failed. If the photo got there, it may still be charged.",
  });
  await comeBack();
  await leaveAndFail({ status: 0, error: "failed" });
  const sentBy = photos.length;
  for (let k = 0; k < 2; k++) {
    await comeBack();
    await lost.waitFor();
    assert(await sendIt.isEnabled());
    await close();
  }
  assert.equal(photos.length, sentBy);
  // It belongs to the model that was asked.
  await p.evaluate(() => localStorage.setItem("claudeModel", "claude-sonnet-5-6"));
  await comeBack();
  await sendIt.waitFor();
  await p.waitForTimeout(200);
  assert.equal(await warned.count(), 0);
  await close();
  await p.evaluate(() => localStorage.removeItem("claudeModel"));
  // Gone as soon as the owner taps, and the next failure takes its place.
  await comeBack();
  await lost.waitFor();
  gate = new Promise((done) => (open = done));
  answer = reply({}, { stop_reason: "refusal", content: [] });
  await sendIt.click();
  await button("Claude is reading the photo").waitFor();
  assert.equal(await warned.count(), 0);
  open();
  gate = null;
  await warned.filter({ hasText: "Claude declined to read this photo." }).waitFor();
  await close();
  await comeBack();
  await warned.filter({ hasText: "Claude declined to read this photo." }).waitFor();
  assert.equal(await warned.count(), 1);
  await close();
  // Nor lost once the app has closed: it was paid for, and would be again.
  await p.reload();
  await p.locator("nav").waitFor();
  await comeBack();
  await sendIt.waitFor();
  await warned.filter({ hasText: "Claude declined to read this photo." }).waitFor();
  // Nor after an answer.
  await leaveAndFail({ status: 0, error: "failed" });
  await comeBack();
  await lost.waitFor();
  answer = reply(reading());
  await sendIt.click();
  await read.waitFor();
  assert.equal(await warned.count(), 0);
  await close();
  await comeBack();
  await read.waitFor();
  assert.equal(await warned.count(), 0);
  await close();
  ok("a failure that came after the item closed is said when it is opened again");

  // ---- A request come back to is not one just asked for ----
  await capture("#245689");
  await identify();
  gate = new Promise((done) => (open = done));
  answer = reply(reading());
  await sendIt.click();
  await button("Claude is reading the photo").waitFor();
  await button("Hide card match").click();
  await field("Name").fill("My own name");
  await identify();
  await button("Claude is reading the photo").waitFor();
  open();
  gate = null;
  await read.waitFor();
  assert.equal(await field("Name on the card").inputValue(), "My own name");
  await button("Use what Claude read").click();
  assert.equal(await field("Name on the card").inputValue(), "Pikachu");
  await close();
  ok("an answer come back to leaves the owner's own name alone");

  // ---- The key turns out to be unusable ----
  await capture("#986532");
  await identify();
  state = { ...state, key: false };
  answer = { status: 0, error: "no-key" };
  await sendIt.click();
  const noKey = warned.filter({ hasText: "No Claude key is set, so nothing was sent. Add one in Settings." });
  await noKey.waitFor();
  await p.waitForTimeout(300);
  assert(await noKey.isVisible());
  assert.equal(await sendIt.count(), 0);
  state = { ...state, key: true };
  await close();
  ok("a refusal for want of a key is still said");

  // ---- It cannot be noted that the photo is leaving, so it does not leave ----
  await capture("#556677");
  await identify();
  await p.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    window.mend = () => (IDBObjectStore.prototype.put = put);
    // full: nothing about a request can be stored. Otherwise the first note, that a
    // photo is leaving, can be, and what comes of it cannot.
    window.full = true;
    let notes = 0;
    IDBObjectStore.prototype.put = function (row, ...rest) {
      if (
        this.name === "checks" &&
        String(row?.id).startsWith("c:") &&
        (window.full || notes++ > 0)
      )
        throw new DOMException("full", "QuotaExceededError");
      return put.call(this, row, ...rest);
    };
  });
  answer = reply(reading());
  const paid = photos.length;
  await sendIt.click();
  await warned
    .filter({ hasText: "HoloVault could not note that this photo was being sent, so nothing was sent. Check device space." })
    .waitFor();
  assert.equal(photos.length, paid);
  assert.equal(await read.count(), 0);
  ok("a photo whose leaving cannot be noted is not sent");

  // ---- Paid for, and it cannot be stored ----
  await p.evaluate(() => (window.full = false));
  await sendIt.click();
  await read.getByText(/could not be kept on this phone\. Once HoloVault has closed, asking again for this photo would be charged again/).waitFor();
  assert.equal(await read.getByText(/is kept on this phone/).count(), 0);
  assert.equal(await field("Number on the card").inputValue(), "025/165");
  // Until then it is still there.
  await button("Hide card match").click();
  await identify();
  await read.getByText(/could not be kept/).waitFor();
  assert.equal(photos.length, paid + 1);
  await p.evaluate(() => window.mend());
  await close();
  ok("an answer that cannot be stored is shown, and that is said");

  // ---- Before the phone has read anything ----
  const phoneReading = p.getByText("Reading the card", { exact: true });
  const nameBox = field("Name on the card"),
    numberBox = field("Number on the card");
  const stall = () => p.evaluate(() => (window.stall = true));
  const resume = async () => {
    await p.evaluate(() => window.resume());
    await phoneReading.waitFor({ state: "detached", timeout: 60000 });
  };
  const start = async (...card) => {
    await stall();
    await add(await front(...card));
    await button("Identify card").click();
    await sendIt.waitFor();
    await phoneReading.waitFor();
    assert.equal(await nameBox.count(), 0);
  };
  // Claude first: matched at once, and still the source when the phone has read too.
  await start("Gligar", "58/102");
  answer = reply(reading());
  await sendIt.click();
  await head("Possible match");
  await panel.getByText("151 · #025", { exact: true }).waitFor();
  await phoneReading.waitFor();
  assert.deepEqual([await nameBox.inputValue(), await numberBox.inputValue()], ["Pikachu", "025/165"]);
  await resume();
  await panel.locator(".idStrip").first().waitFor();
  assert.deepEqual([await nameBox.inputValue(), await numberBox.inputValue()], ["Pikachu", "025/165"]);
  assert.equal(await panel.getByText(/^Read by Claude\. Check it against the card/).count(), 2);
  await read.waitFor();
  await close();
  // A box typed in meanwhile is the owner's: neither reading touches it, and the
  // phone fills only what nobody has.
  await start("Gligar", "58/102");
  answer = reply(reading({ number: "", printed_total: "" }));
  await sendIt.click();
  await nameBox.waitFor();
  await nameBox.fill("My own words");
  await resume();
  assert.deepEqual([await nameBox.inputValue(), await numberBox.inputValue()], ["My own words", "58/102"]);
  await close();
  // The phone first, while Claude is still reading: its answer is kept and wins.
  await start("Gligar", "58/102");
  gate = new Promise((done) => (open = done));
  answer = reply(reading());
  const asked = photos.length;
  await sendIt.click();
  await resume();
  assert.deepEqual([await nameBox.inputValue(), await numberBox.inputValue()], ["Gligar", "58/102"]);
  await button("Claude is reading the photo").waitFor();
  open();
  gate = null;
  await read.waitFor();
  assert.deepEqual([await nameBox.inputValue(), await numberBox.inputValue()], ["Pikachu", "025/165"]);
  assert.equal(photos.length, asked + 1);
  await close();
  ok("the button does not wait for the phone's own reading, and either may come first");

  // ---- Wear from Haiku ----
  await p.evaluate(() => localStorage.setItem("claudeModel", "claude-haiku-5-5"));
  await capture("#335577");
  await identify();
  answer = reply(reading(), { model: "claude-haiku-5-5" });
  await sendIt.click();
  await read.getByText("Read by Claude Haiku 5.5").waitFor();
  assert.equal(photos.at(-1).body.model, "claude-haiku-5-5");
  assert.equal(await read.getByText(/wear|whitening|crease|grade/i).count(), 0);
  assert.equal(await panel.getByRole("button", { name: /to notes/ }).count(), 0);
  const kept = (await table("checks")).map((r) => r.answers?.["claude-haiku-5-5"]).filter(Boolean);
  assert.equal(kept.length, 1);
  assert(!("wear" in kept[0]));
  await close();
  await p.evaluate(() => localStorage.removeItem("claudeModel"));
  ok("a reading from Haiku says nothing about wear and keeps none");

  // ---- What the build carries ----
  assert.doesNotMatch(await readFile("dist/index.html", "utf8"), /anthropic/i);
  for (const f of await readdir("dist/assets")) {
    if (!f.endsWith(".js")) continue;
    // The SDK quotes one Node import in the words of an error message.
    const code = (await readFile("dist/assets/" + f, "utf8")).replace("import('node:buffer').File", "");
    assert(!/(from|import|import\(|require\()\s*["'`]node:/.test(code), f + " imports a Node module");
    assert(!/sk-ant-[a-z0-9]{4}/i.test(code), f + " holds a key");
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(errors, []);
  ok("nothing was requested from the network, and the page's policy does not name Anthropic");
  console.log("Claude UI tests passed: " + passed);
} finally {
  await browser.close();
  await server.close();
}
