// The live scanner, in headless Chrome on the built app. Run `npm run build`
// first. The camera is a canvas this test draws on: cards arrive, settle and
// leave. SHOTS=<folder> also saves screenshots.
import { chromium } from "playwright";
import { preview } from "vite";
import assert from "node:assert/strict";
import { join } from "node:path";
import { bmp } from "./cards.js";
import { cardArt } from "./frames.js";

const server = await preview({
  preview: { host: "127.0.0.1", port: 4193, strictPort: true },
});
const browser = await chromium.launch({ channel: "chrome", headless: true });
let passed = 0;
const ok = (name) => (passed++, console.log("  ok " + name));

// Replaces the camera. window.scene is what it sees; window.camera how it
// behaves: fail (an error name), hold (the answer waits for camera.give()).
function fakeCamera(art) {
  const cards = {};
  for (const name in art) {
    const raw = Uint8Array.from(atob(art[name]), (c) => c.charCodeAt(0));
    createImageBitmap(new Blob([raw], { type: "image/bmp" })).then((b) => (cards[name] = b));
  }
  window.tracks = [];
  window.asked = [];
  window.buzzed = 0;
  navigator.vibrate = () => !!++window.buzzed;
  window.scene = { card: null, x: 0.5, y: 0.5, tall: 0.72, turn: 3, blur: 0, light: 1 };
  window.camera = { fail: sessionStorage.getItem("fail") || "", hold: false, give: null };
  window.paint = (g, w, h, s = window.scene) => {
    g.filter = "none";
    g.fillStyle = "rgb(" + [58, 62, 72].map((v) => v * s.light) + ")";
    g.fillRect(0, 0, w, h);
    if (!s.card || !cards[s.card]) return;
    g.save();
    g.filter = "blur(" + (s.blur * w) / 720 + "px) brightness(" + s.light + ")";
    g.translate(s.x * w, s.y * h);
    g.rotate((s.turn * Math.PI) / 180);
    const tall = s.tall * h,
      wide = (tall * 63) / 88;
    g.beginPath();
    g.roundRect(-wide / 2, -tall / 2, wide, tall, wide * 0.047);
    g.clip();
    g.drawImage(cards[s.card], -wide / 2, -tall / 2, wide, tall);
    g.restore();
  };
  const real = MediaStreamTrack.prototype.stop;
  const open = () => {
    const c = document.createElement("canvas");
    [c.width, c.height] = [720, 960];
    const g = c.getContext("2d");
    window.paint(g, 720, 960);
    const timer = setInterval(() => window.paint(g, 720, 960), 50);
    const s = c.captureStream(20);
    for (const t of s.getTracks()) {
      window.tracks.push(t);
      t.stop = () => {
        clearInterval(timer);
        real.call(t);
      };
    }
    return s;
  };
  Object.defineProperty(navigator, "mediaDevices", {
    value: {
      getUserMedia: async (want) => {
        window.asked.push(want);
        const { fail, hold } = window.camera;
        if (hold) await new Promise((go) => (window.camera.give = go));
        if (fail) throw new DOMException("simulated", fail);
        return open();
      },
    },
  });
  // Off unless a test asks for it: then a still is larger than the video.
  window.stills = 0;
  window.ImageCapture = class {
    async getPhotoCapabilities() {
      return { fillLightMode: ["auto", "off"], imageWidth: { max: 1440 }, imageHeight: { max: 1920 } };
    }
    async takePhoto(options) {
      window.stills++;
      window.stillOptions = options;
      if (!window.camera.still) throw Error("no stills");
      if (window.camera.still === "never") return new Promise(() => {});
      const c = new OffscreenCanvas(1440, 1920);
      window.paint(c.getContext("2d"), 1440, 1920, { ...window.scene, ...window.camera.still });
      return c.convertToBlob({ type: "image/jpeg", quality: 0.95 });
    }
  };
  window.hide = (on) => {
    Object.defineProperty(document, "hidden", { value: on, configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  };
}

try {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
  });
  const p = await context.newPage();
  p.setDefaultTimeout(8000);
  const errors = [],
    outside = [];
  p.on("console", (m) => m.type() === "error" && process.env.SHOTS && console.log("   ", m.text()));
  p.on("pageerror", (e) => errors.push(String(e)));
  await p.route("https://**", (r) => r.abort());
  const art = Object.fromEntries(
    Object.entries({ A: ["yellow", 1], B: ["silver", 2], C: ["white", 3] }).map(([k, [kind, seed]]) => [
      k,
      bmp(cardArt(kind, seed)).toString("base64"),
    ]),
  );
  await p.addInitScript(fakeCamera, art);
  const root = server.resolvedUrls.local[0];
  await p.goto(root);
  await p.locator("nav").waitFor();
  // The app checks prices once a day by itself: done, so any request from now
  // on comes from these flows.
  await p.evaluate(
    () =>
      new Promise((done) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const tx = e.target.result.transaction("meta", "readwrite");
          tx.objectStore("meta").put({ id: "checked", time: Date.now() });
          tx.oncomplete = () => (e.target.result.close(), done());
        };
      }),
  );
  await p.reload();
  await p.locator("nav").waitFor();
  p.on("request", (r) => {
    if (!r.url().startsWith(root) && !/^(blob|data):/.test(r.url())) outside.push(r.url());
  });

  const shoot = async (name) => {
    if (process.env.SHOTS) await p.screenshot({ path: join(process.env.SHOTS, "live-" + name + ".png") });
  };
  const button = (name) => p.getByRole("button", { name, exact: true });
  const until = async (test, what, ms = 8000) => {
    for (const end = Date.now() + ms; Date.now() < end; await p.waitForTimeout(50)) if (await test()) return;
    await shoot("failure");
    assert.fail("never happened: " + what);
  };
  const rows = (table) =>
    p.evaluate(
      (table) =>
        new Promise((done) => {
          indexedDB.open("HoloVault").onsuccess = (e) => {
            const db = e.target.result;
            db.transaction(table).objectStore(table).getAll().onsuccess = (g) => {
              db.close();
              done(g.target.result);
            };
          };
        }),
      table,
    );
  const tray = async () => (await rows("captures")).filter((r) => r.thumbs).sort((a, b) => a.n - b.n);
  const items = async () => (await rows("items")).sort((a, b) => b.created - a.created);
  const show = (s) => p.evaluate((s) => void Object.assign(window.scene, { blur: 0, light: 1, tall: 0.72 }, s), s);
  const camera = (c) => p.evaluate((c) => void Object.assign(window.camera, c), c);
  const running = () => p.evaluate(() => window.tracks.filter((t) => t.readyState === "live").length);
  const asked = () => p.evaluate(() => window.asked.length);
  const line = p.locator(".liveLine");
  const says = (text) =>
    line.filter({ hasText: text }).waitFor().catch(async (e) => {
      await shoot("failure");
      throw Error("The scanner said: " + (await line.allInnerTexts()) + "\n" + errors + "\n" + e.message);
    });
  const thumbs = p.locator(".liveTray li button");
  const has = (n) => until(async () => (await thumbs.count()) === n && (await tray()).length === n, n + " captures");
  const shutter = button("Take photo");
  const gone = () => p.locator(".sheet").waitFor({ state: "detached" });
  const back = async () => {
    await p.evaluate(() => window.closeVaultSheet());
    await gone();
  };
  const enter = async () => {
    await button("Scan").click();
    await p.locator(".liveEntry button").click();
    await p.locator(".liveView").waitFor();
  };
  // The size and some average colours of a stored photo.
  const photo = (table, id) =>
    p.evaluate(
      ([table, id]) =>
        new Promise((done) => {
          indexedDB.open("HoloVault").onsuccess = (e) => {
            const db = e.target.result;
            db.transaction(table).objectStore(table).get(id).onsuccess = async (g) => {
              db.close();
              const img = await createImageBitmap(g.target.result.blob);
              const c = new OffscreenCanvas(img.width, img.height).getContext("2d");
              c.drawImage(img, 0, 0);
              const at = (x, y) => [...c.getImageData(img.width * x, img.height * y, 1, 1).data].slice(0, 3);
              done({ width: img.width, height: img.height, side: at(0.03, 0.5), top: at(0.5, 0.025), foot: at(0.5, 0.975) });
            };
          };
        }),
      [table, id],
    );
  const near = (a, b, what) =>
    assert(a.every((v, k) => Math.abs(v - b[k]) < 40), what + ": " + a + " is not " + b);
  const YELLOW = [232, 196, 62],
    SILVER = [186, 192, 198];

  // ---- Before the camera is used ----
  assert.equal(
    await p.evaluate(() => {
      const kind = typeof window.stopVaultCamera;
      window.stopVaultCamera();
      window.stopVaultCamera();
      return kind;
    }),
    "function",
  );
  assert.equal(await asked(), 0);
  ok("stopVaultCamera is there from the start and harmless with nothing running");

  await enter();
  await p.getByText(/processed on this phone and not sent anywhere/).waitFor();
  assert.equal(await asked(), 0, "asked for the camera before saying what it is for");
  await shoot("intro");
  ok("the first visit says what the camera is for before anything asks");

  // Stopped while the answer is still on its way.
  await camera({ hold: true });
  for (const [name, stop, after] of [
    ["the shell", () => p.evaluate(() => window.stopVaultCamera()), () => button("Start the camera").waitFor()],
    ["hiding the page", () => p.evaluate(() => window.hide(true)), async () => {}],
    ["closing the scanner", back, async () => {}],
  ]) {
    const before = await p.evaluate(() => window.tracks.length);
    const start = button("Turn on the camera").or(button("Start the camera"));
    if (await start.count()) await start.click();
    await until(() => p.evaluate(() => !!window.camera.give), "a request on its way");
    await stop();
    await p.evaluate(() => (window.camera.give(), (window.camera.give = null)));
    await until(async () => (await p.evaluate(() => window.tracks.length)) === before + 1, "the late stream");
    await until(async () => !(await running()), "the late stream stopped after " + name);
    assert.equal(await p.locator("video").evaluateAll((all) => all.filter((v) => v.srcObject).length), 0);
    await after();
    if (name === "hiding the page") {
      // Coming back asks again by itself; that request is the next one's.
      await p.evaluate(() => window.hide(false));
    }
  }
  await camera({ hold: false });
  ok("a stream that arrives after a stop, after hiding or after closing is stopped at once");

  // ---- Refusals ----
  const other = async () => {
    await button("Add photos another way").click();
    const picker = p.locator(".sheet input[type=file]").last();
    await picker.setInputFiles({ name: "a.bmp", mimeType: "image/bmp", buffer: bmp(cardArt("yellow", 1)) });
    await p.getByRole("heading", { name: "Item details" }).waitFor();
    p.once("dialog", (d) => d.accept());
    await back();
  };
  await camera({ fail: "NotAllowedError" });
  await enter();
  await button("Turn on the camera").click();
  await p.getByText("Camera access is off for HoloVault").waitFor();
  await p.getByText(/Android's app settings/).waitFor();
  await shoot("refused");
  let before = await asked();
  await p.evaluate(() => (window.hide(true), window.hide(false)));
  await p.waitForTimeout(300);
  assert.equal(await asked(), before, "asked again by itself");
  await other();
  await enter();
  await p.getByText("Camera access is off for HoloVault").waitFor();
  assert.equal(await asked(), before, "asked again on the next visit");
  await button("Try again").click();
  await until(async () => (await asked()) === before + 1, "asked after a tap");
  ok("a refusal is explained, is not asked about again unprompted, and photos can still be chosen");
  await camera({ fail: "NotFoundError" });
  await button("Try again").click();
  await p.getByText("No camera found").waitFor();
  await other();
  await camera({ fail: "NotReadableError" });
  await enter();
  await button("Try again").click();
  await p.getByText("The camera did not start").waitFor();
  assert.equal(await running(), 0);
  await camera({ fail: "" });
  await button("Try again").click();
  await says("No card found");
  ok("no camera and a camera in use each say so, and trying again works");
  assert(
    await p.evaluate(() => window.asked.every((w) => w.video && !("audio" in w))),
    "asked for more than video",
  );
  assert.equal(await p.evaluate(() => document.querySelector("video").srcObject.getTracks()[0] === window.tracks.at(-1)), true);
  ok("only video is asked for, and it plays in a video element in the page");

  // ---- Capturing by itself ----
  await shoot("none");
  await show({ card: "A" });
  await p.locator(".liveOutline polygon").waitFor();
  const corners = await p.locator(".liveOutline polygon").evaluate((el) => el.getAttribute("points").split(" ").map((q) => q.split(",").map(Number)));
  // Half the card's height on a 720 x 960 frame, turned by three degrees.
  const turn = (3 * Math.PI) / 180, b = 0.36 * 960, a = (b * 63) / 88;
  const real = [[-a, -b], [a, -b], [a, b], [-a, b]].map(([x, y]) => [
    360 + x * Math.cos(turn) - y * Math.sin(turn), 480 + x * Math.sin(turn) + y * Math.cos(turn),
  ]);
  const off = Math.max(...real.map(([x, y], k) => Math.hypot(x - corners[k][0], y - corners[k][1])));
  assert(off < 9, "the outline is " + off.toFixed(1) + " px out on a 720 × 960 frame");
  ok("the outline sits on the card");
  await p.locator(".liveDone", { hasText: "Captured 1" }).waitFor();
  await shoot("captured");
  await has(1);
  await says("Captured. Show the next card");
  assert.equal(await p.evaluate(() => window.buzzed), 1);
  await p.waitForTimeout(3000);
  await show({ x: 0.47, turn: -4 });
  await p.waitForTimeout(2000);
  await has(1);
  ok("a steady sharp card is captured once, and not again while it stays");

  await show({ card: null });
  await p.waitForTimeout(1200);
  await show({ card: "B", blur: 7, x: 0.5 });
  await says("Blurred");
  await p.waitForTimeout(2500);
  await has(1);
  await shoot("blurred");
  await show({ card: "B" });
  await has(2);
  ok("a blurred card is not captured until it is sharp");

  await show({ card: null });
  await p.waitForTimeout(1200);
  await show({ card: "B" });
  await says("Same card as the last one");
  await p.waitForTimeout(1500);
  await has(2);
  await shutter.click();
  await has(3);
  ok("the same card back again waits for the shutter, which adds a second copy");

  const first = await tray();
  assert.deepEqual(first.map((r) => r.use), ["card", "card", "card"]);
  const straight = await photo("captures", "part/" + first[0].id + "/card");
  assert(Math.abs(straight.width / straight.height - 63 / 88) < 0.01, "proportions " + straight.width + " × " + straight.height);
  near(straight.side, YELLOW, "left border");
  near(straight.top, YELLOW, "top border");
  near(straight.foot, YELLOW, "bottom border");
  assert.deepEqual(
    await photo("captures", "part/" + first[0].id + "/frame").then((f) => [f.width, f.height]),
    [720, 960],
  );
  ok("the photo is the card alone, upright, with the whole frame kept beside it");

  // ---- By hand ----
  await p.getByRole("switch", { name: "Auto capture" }).click();
  await show({ card: "A", x: 0.5 });
  await says("Tap the shutter");
  await p.waitForTimeout(1500);
  await has(3);
  await p.getByRole("switch", { name: "Auto capture" }).click();
  await has(4);
  await show({ card: null });
  await says("No card found");
  await shutter.click();
  await has(5);
  assert.deepEqual((await tray())[4].use, "frame");
  await shutter.dblclick();
  await until(async () => (await tray()).length >= 6, "a double tap");
  await p.waitForTimeout(1000);
  await has(6);
  ok("capturing by itself can be switched off, and the shutter works with no card in sight");

  // ---- One capture on its own ----
  await thumbs.nth(5).click();
  await button("Remove").click();
  await has(5);
  await thumbs.nth(0).click();
  await p.getByRole("img", { name: "Capture 1, straightened" }).waitFor();
  await shoot("one");
  await button("Use whole photo").click();
  await p.getByRole("img", { name: "Capture 1, whole photo" }).waitFor();
  assert.equal((await tray())[0].use, "frame");
  await button("Use straightened").click();
  await p.getByRole("img", { name: "Capture 1, straightened" }).waitFor();
  ok("a capture can be removed, and its uncorrected photo used instead");
  await show({ card: "C" });
  await p.waitForTimeout(1500);
  assert.equal((await tray()).length, 5, "captured behind an open capture");
  await button("Retake").click();
  await says("Retaking capture 1");
  await p.waitForTimeout(1500);
  assert.equal((await tray())[0].taken, first[0].taken, "retaken without a tap");
  await shoot("retake");
  await button("Retake capture 1").click();
  await p.locator(".liveDone", { hasText: "Replaced 1" }).waitFor();
  const second = await tray();
  assert.equal(second.length, 5);
  assert.deepEqual(second.map((r) => r.id), [...first.slice(0, 3).map((r) => r.id), ...second.slice(3).map((r) => r.id)]);
  near((await photo("captures", "part/" + second[0].id + "/card")).side, [240, 240, 238], "the new photo");
  await p.waitForTimeout(1500);
  await has(5);
  ok("a retake waits for the shutter, replaces only that capture and keeps its place");

  // ---- The camera goes off ----
  assert.equal(await running(), 1);
  await p.evaluate(() => window.stopVaultCamera());
  assert.equal(await running(), 0);
  await p.getByText("Camera paused").waitFor();
  await shoot("paused");
  await button("Start the camera").click();
  await line.waitFor();
  await until(async () => (await running()) === 1, "started again");
  await p.evaluate(() => window.hide(true));
  assert.equal(await running(), 0);
  before = await asked();
  await p.waitForTimeout(300);
  assert.equal(await asked(), before, "started while hidden");
  await p.evaluate(() => window.hide(false));
  await until(async () => (await running()) === 1, "back on screen");
  await line.waitFor();
  await p.evaluate(() => window.tracks.at(-1).dispatchEvent(new Event("ended")));
  await p.getByText("The camera did not start").waitFor();
  assert.equal(await running(), 0);
  await button("Try again").click();
  await until(async () => (await running()) === 1, "started after it was lost");
  ok("stopVaultCamera, hiding the page and a lost camera stop every track; coming back starts it");

  // The card captured last still lies there when the scanner opens again.
  await back();
  assert.equal(await running(), 0);
  await p.waitForTimeout(200);
  await button("Scan").click();
  await button("Continue live scan").waitFor();
  await p.getByText(/^5 captures waiting/).waitFor();
  await shoot("entry");
  await p.locator(".liveEntry button").click();
  await line.waitFor();
  await p.waitForTimeout(2500);
  await has(5);
  await p.reload();
  await p.locator("nav").waitFor();
  assert.equal(await running(), 0);
  await show({ card: "C" });
  await enter();
  await line.waitFor();
  await p.waitForTimeout(2500);
  await has(5);
  assert.deepEqual((await tray()).map((r) => r.stamp), second.map((r) => r.stamp));
  ok("the tray survives closing the scanner and a reload, and the last card is not taken again");

  // ---- A full-resolution still ----
  await camera({ still: {} });
  await p.evaluate(() => window.hide(true));
  await p.evaluate(() => window.hide(false));
  await line.waitFor();
  await show({ card: null });
  await p.waitForTimeout(1200);
  await show({ card: "A" });
  await has(6);
  const large = await photo("captures", "part/" + (await tray())[5].id + "/card");
  assert(large.height > 1.7 * straight.height, large.height + " after " + straight.height);
  assert.equal(await p.evaluate(() => window.stillOptions.fillLightMode), "off");
  // The card was swapped before the still was taken.
  await camera({ still: { card: "C" } });
  await show({ card: null });
  await p.waitForTimeout(1200);
  await show({ card: "B" });
  await has(7);
  near((await photo("captures", "part/" + (await tray())[6].id + "/card")).side, SILVER, "the card that was judged");
  assert.equal(await p.evaluate(() => window.stills > 1), true);
  await camera({ still: "never" });
  await show({ card: null });
  await p.waitForTimeout(1200);
  await show({ card: "A" });
  await has(8);
  ok("a larger still is used if it shows the same card, and never waited for long");

  // Closed right after a tap: the photo is still kept.
  await show({ card: "C" });
  await p.waitForTimeout(300);
  await shutter.click();
  await back();
  assert.equal(await running(), 0);
  await until(async () => (await tray()).length >= 9, "the photo taken as the scanner closed");
  await p.waitForTimeout(500);
  const last = await tray();
  assert.equal(last.length, 9);
  ok("a photo taken just before closing is kept, once");

  // ---- Saving ----
  await show({ card: null });
  await enter();
  await button("Save 9 for review").waitFor();
  const chosen = [];
  for (const r of last) chosen.push(await photo("captures", "part/" + r.id + "/" + r.use));
  assert.equal((await items()).length, 0);
  await shoot("tray");
  // Twice in one go, as a second tap or a retry would.
  await button("Save 9 for review").evaluate((el) => (el.click(), el.click()));
  await gone();
  await until(async () => (await items()).length > 0, "saved");
  await p.waitForTimeout(600);
  const saved = await items();
  assert.deepEqual(saved.map((i) => i.name), last.map((_, i) => "Card " + (i + 1)));
  assert(saved.every((i) => i.auth === "Needs review" && i.photoIds.length === 1));
  for (const [k, i] of saved.entries()) assert.deepEqual(await photo("photos", i.photoIds[0]), chosen[k], "photo " + (k + 1));
  assert.deepEqual(await rows("captures"), []);
  assert.equal((await rows("thumbs")).length, 9);
  await p.getByText("Card 1", { exact: true }).waitFor();
  await enter();
  await p.getByText("Captures appear here").waitFor();
  assert(await button("Save 0 for review").isDisabled());
  assert.equal((await items()).length, 9);
  ok("saving makes one item per capture, in order, empties the tray, and happens once");

  // A save that fails part way leaves everything as it was.
  await show({ card: "A" });
  await has(1);
  await p.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    window.mend = () => (IDBObjectStore.prototype.put = put);
    IDBObjectStore.prototype.put = function (...args) {
      if (this.name === "items") throw new DOMException("simulated", "QuotaExceededError");
      return put.apply(this, args);
    };
  });
  await button("Save 1 for review").click();
  await p.getByText("Could not save. Your captures are still here.").waitFor();
  assert.equal((await items()).length, 9);
  assert.equal((await tray()).length, 1);
  await p.evaluate(() => window.mend());
  await button("Save 1 for review").click();
  await gone();
  assert.equal((await items()).length, 10);
  assert.equal((await tray()).length, 0);
  ok("a save that fails keeps the tray and adds nothing; trying again adds it once");

  // ---- A full tray ----
  await enter();
  await show({ card: "B" });
  await has(1);
  await back();
  await p.evaluate(
    () =>
      new Promise((done) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const db = e.target.result,
            tx = db.transaction("captures", "readwrite"),
            store = tx.objectStore("captures");
          store.getAll().onsuccess = (g) => {
            const row = g.target.result.find((r) => r.thumbs),
              frame = g.target.result.find((r) => r.id.endsWith("/frame"));
            for (let n = 2; n <= 50; n++) {
              const id = "0-" + String(n).padStart(3, "0");
              store.put({ ...row, id, n: row.n + n, use: "frame", taken: 1 });
              store.put({ ...frame, id: "part/" + id + "/frame" });
            }
          };
          tx.oncomplete = () => (db.close(), done());
        };
      }),
  );
  await enter();
  await says("The tray is full");
  await p.getByText(/^50 of 50 captures/).waitFor();
  assert(await shutter.isDisabled());
  await show({ card: "A" });
  await p.waitForTimeout(1500);
  assert.equal((await tray()).length, 50);
  p.once("dialog", (d) => d.accept());
  await button("Discard all").click();
  await has(1);
  assert.equal((await rows("captures")).filter((r) => r.thumbs).length, 1);
  ok("a full tray says so and takes no more; it can be discarded");

  // ---- Fits, and is quick enough ----
  await show({ card: "B" });
  await has(2);
  const time = await p.locator("video").getAttribute("data-ms"),
    took = await p.locator("video").getAttribute("data-took");
  for (const [width, height] of [[320, 568], [390, 844], [800, 1100]]) {
    await p.setViewportSize({ width, height });
    await p.waitForTimeout(150);
    const bad = await p.locator(".sheet.live").evaluate((el) => {
      const out = [];
      if (el.scrollWidth > el.clientWidth) out.push("scrolls sideways");
      for (const b of el.querySelectorAll("button")) {
        const r = b.getBoundingClientRect();
        if (r.width < 47.5 || r.height < 47.5) out.push(b.innerText + " " + r.width + "x" + r.height);
        if (!b.closest(".liveTray") && (r.left < 0 || r.right > innerWidth + 0.5)) out.push(b.innerText + " is cut off");
      }
      return out;
    });
    assert.deepEqual(bad, [], width + " × " + height);
    await shoot("size-" + width);
  }
  await back();
  assert.equal(await running(), 0);
  ok("the controls fit small and large screens and are large enough to tap");
  assert.deepEqual(outside, []);
  assert.deepEqual(errors, []);
  ok("nothing was requested from the network");
  console.log("    one frame analysed in " + time + " ms and a capture made and stored in " + took + " ms, in Chrome on this computer; cards of " +
    straight.width + " × " + straight.height + " from the video, " + large.width + " × " + large.height + " from a still");
  console.log("live scanner tests passed: " + passed);
} finally {
  await browser.close();
  await new Promise((done) => server.httpServer.close(done));
}
