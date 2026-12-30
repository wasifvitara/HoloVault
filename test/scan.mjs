// Photo warnings and binder pages in progress, in headless Chrome on the built
// app. Run `npm run build` first. SHOTS=<folder> also saves screenshots.
import { chromium } from "playwright";
import { preview } from "vite";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { card, drawCard, picture, blurred, bmp } from "./cards.js";

const server = await preview({
  preview: { host: "127.0.0.1", port: 4191, strictPort: true },
});
const browser = await chromium.launch({ channel: "chrome", headless: true });
const temp = await mkdtemp(join(tmpdir(), "holovault-scan-"));
let passed = 0;
const ok = (name) => (passed++, console.log("  ok " + name));
try {
  // Every pocket has its own border colour, so a photo tells where it is from.
  const COLOURS = [
    [220, 40, 40], [40, 180, 60], [50, 80, 220],
    [230, 200, 40], [200, 60, 200], [40, 200, 210],
    [240, 130, 30], [120, 70, 30], [130, 130, 220],
  ];
  const NEW = [255, 160, 190];
  // Blur in pixels of the stored photo, which these pictures are small enough to
  // keep: enough to be marked, and too little to be.
  const SOFT = 4,
    MILD = 2;
  const file = async (name, p) => {
    const path = join(temp, name + ".bmp");
    await writeFile(path, bmp(p));
    return path;
  };
  // A page of n × n cards. twins: pocket 2 holds a copy of the card in pocket 1.
  const binder = (n, { soft = [], twins = false } = {}) => {
    const w = 640,
      h = 890,
      page = picture(w * n, h * n, [30, 32, 38]);
    for (let i = 0; i < n * n; i++) {
      const k = twins && i === 1 ? 0 : i;
      let one = drawCard(picture(w, h, [30, 32, 38]), 40, 45, w - 80, h - 90, COLOURS[k], k + 1);
      if (soft.includes(i)) one = blurred(one, SOFT);
      for (let y = 0; y < h; y++)
        page.data.set(
          one.data.subarray(4 * y * w, 4 * (y + 1) * w),
          4 * ((Math.floor(i / n) * h + y) * page.width + (i % n) * w),
        );
    }
    return page;
  };
  const NINE = await file("nine", binder(3, { soft: [4], twins: true }));
  const FOUR = await file("four", binder(2));
  const SHARP = await file("sharp", card(900, 1260, NEW));
  const BLURRED = await file("blurred", blurred(card(900, 1260, COLOURS[0]), SOFT));
  const OTHER = await file("other", blurred(card(900, 1260, COLOURS[1]), MILD));
  const BROKEN = join(temp, "broken.jpg");
  await writeFile(BROKEN, "not a picture");

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    reducedMotion: "reduce",
  });
  const p = await context.newPage();
  p.setDefaultTimeout(8000);
  const errors = [];
  p.on("pageerror", (e) => errors.push(String(e)));
  // The app checks prices once a day by itself: that is done here, so any
  // request at all from now on comes from these flows.
  const outside = [];
  await p.route("https://**", (r) => r.abort());
  const root = server.resolvedUrls.local[0];
  await p.goto(root);
  await p.locator("nav").waitFor();
  const put = (table, row) =>
    p.evaluate(
      ([table, row]) =>
        new Promise((done) => {
          indexedDB.open("HoloVault").onsuccess = (e) => {
            const tx = e.target.result.transaction(table, "readwrite");
            tx.objectStore(table).put(row);
            tx.oncomplete = () => (e.target.result.close(), done());
          };
        }),
      [table, row],
    );
  await put("meta", { id: "checked", time: Date.now() });
  await p.reload();
  await p.locator("nav").waitFor();
  p.on("request", (r) => {
    if (!r.url().startsWith(root) && !/^(blob|data):/.test(r.url())) outside.push(r.url());
  });

  const shoot = async (name) => {
    if (process.env.SHOTS) await p.screenshot({ path: join(process.env.SHOTS, name + ".png") });
  };
  const button = (name) => p.getByRole("button", { name, exact: true });
  const pocket = (n) => p.locator(".pockets button").nth(n - 1);
  const resume = p.getByRole("button", { name: /^Resume/ });
  const gone = () => p.locator(".sheet").waitFor({ state: "detached" });
  const back = async () => {
    await p.evaluate(() => window.closeVaultSheet());
    await gone();
  };
  const until = async (test, what) => {
    for (let n = 0; n < 160; n++) {
      if (await test()) return;
      await p.waitForTimeout(50);
    }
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
  const drafts = async () => (await rows("pages")).filter((r) => r.grid);
  // Runs a tap that opens the camera or the picker, and answers it.
  const answer = async (tap, path) => {
    const [chooser] = await Promise.all([p.waitForEvent("filechooser"), tap()]);
    assert.equal(chooser.isMultiple(), false);
    const camera = (await chooser.element().getAttribute("capture")) === "environment";
    await chooser.setFiles(path);
    return camera;
  };
  // The average colour of a card's top border in an image, by its address.
  const border = (src) =>
    p.evaluate(async (src) => {
      const img = new Image();
      img.src = src;
      await img.decode();
      const c = document.createElement("canvas");
      c.width = img.width;
      c.height = img.height;
      const g = c.getContext("2d");
      g.drawImage(img, 0, 0);
      const { data } = g.getImageData(img.width * 0.4, img.height * 0.055, img.width * 0.2, 3);
      return [0, 1, 2].map((k) => {
        let sum = 0;
        for (let o = k; o < data.length; o += 4) sum += data[o];
        return Math.round((4 * sum) / data.length);
      });
    }, src);
  const near = (a, b, what) =>
    assert(a.every((v, k) => Math.abs(v - b[k]) < 45), what + ": " + a + " is not " + b);
  const previews = () =>
    p.locator(".pockets img").evaluateAll((all) =>
      Promise.all(
        all.map(async (el) => {
          const b = new Uint8Array(await (await fetch(el.src)).arrayBuffer());
          const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
          return sum.slice(0, 8).join();
        }),
      ),
    );
  const picker = p.locator(".sheet input[type=file]").last();
  const scan = async (mode) => {
    await button("Scan").click();
    if (mode) await button(mode).click();
  };
  const items = async () =>
    (await rows("items")).sort((a, b) => b.created - a.created);

  // ---- A page in progress ----
  await scan("3 × 3");
  await picker.setInputFiles(NINE);
  await p.locator(".pockets img").nth(8).waitFor();
  assert.equal((await drafts()).length, 1);
  for (const n of [1, 5, 9])
    near(await border(await pocket(n).locator("img").getAttribute("src")), COLOURS[n - 1], "pocket " + n);
  await pocket(3).click();
  await pocket(7).click();
  await button("Save 7 for review").waitFor();
  ok("a page is stored as soon as it is chosen, with a preview of each pocket");

  // Closed by Android back, then a full reload.
  await back();
  await scan();
  await resume.waitFor();
  await p.getByText("7 pockets selected", { exact: true }).waitFor();
  await shoot("drafts");
  await p.reload();
  await scan();
  await resume.click();
  await button("Save 7 for review").waitFor();
  assert.deepEqual(
    await p.locator(".pockets button").evaluateAll((all) => all.map((b) => b.ariaPressed)),
    [1, 1, 0, 1, 1, 1, 0, 1, 1].map((on) => String(!!on)),
  );
  ok("a page survives closing the sheet and a reload");

  // Only the soft pocket is marked, in words.
  const notice = p.getByRole("group", { name: "Pocket 5", exact: true });
  await notice.waitFor();
  assert.equal(await p.locator(".photoNotice").count(), 1);
  assert.match(await notice.innerText(), /Pocket 5 looks blurred/);
  assert.equal(await p.locator(".pockets .flag").innerText(), "Blurred");
  assert.equal(await pocket(5).getAttribute("aria-label"), "Pocket 5, blurred");
  await shoot("page");
  // Leaving the pocket out leaves its warning out too.
  await pocket(5).click();
  await notice.waitFor({ state: "detached" });
  await pocket(5).click();
  await notice.waitFor();
  ok("a blurred pocket has its badge and line, and only that pocket");

  // The cut.
  const atFirst = await previews();
  await button("Adjust the cut").click();
  await button("Tighter").click();
  await p.getByText("Margin 5% · Not moved").waitFor();
  const changed = (was) =>
    until(async () => (await previews()).every((s, i) => s !== was[i]), "new previews");
  await changed(atFirst);
  const tighter = await previews();
  for (const name of ["Right", "Down", "Down"]) await button(name).click();
  await p.getByText("Margin 5% · Moved 3% right and 6% down").waitFor();
  await changed(tighter);
  await shoot("cut");
  for (let n = 0; n < 6; n++) await button("Tighter").click();
  await until(() => button("Tighter").isDisabled(), "the tightest margin");
  for (const s of await p.locator(".sheet :not(.tabs) > button:visible").all()) {
    const box = await s.boundingBox();
    assert(box.height >= 48, (await s.innerText()) + " is " + box.height + " high");
  }
  assert(await p.evaluate(() => {
    const s = document.querySelector(".sheet");
    return s.scrollWidth <= s.clientWidth;
  }));
  await p.reload();
  await scan();
  await resume.click();
  await p.locator(".pockets img").nth(8).waitFor();
  assert.deepEqual((await drafts())[0].cut, { margin: 20, x: 3, y: 6 });
  await button("Adjust the cut").click();
  await button("Reset the cut").click();
  await until(
    async () => (await previews()).join() === atFirst.join(),
    "the first cut again",
  );
  ok("adjusting the cut changes every pocket, is kept, and can be reset");

  // One pocket again: from its warning with the camera, then from the panel.
  const camera = await answer(() => button("Retake pocket 5").click(), SHARP);
  assert.equal(camera, true);
  await p.getByRole("button", { name: "Pocket 5, replaced", exact: true }).waitFor();
  await until(async () => (await previews())[4] !== atFirst[4], "the new pocket");
  const swapped = await previews();
  assert.deepEqual(swapped.filter((_, i) => i !== 4), atFirst.filter((_, i) => i !== 4));
  near(await border(await pocket(5).locator("img").getAttribute("src")), NEW, "new pocket 5");
  await notice.waitFor({ state: "detached" });
  await button("Replace a pocket").click();
  await p.getByLabel("Pocket to replace").selectOption({ label: "Pocket 9" });
  assert.equal(
    await answer(() => button("Choose photo for pocket 9").click(), BLURRED),
    false,
  );
  await button("Pocket 9, replaced, blurred").waitFor();
  assert.deepEqual((await previews()).slice(0, 8), swapped.slice(0, 8));
  // The replaced one is not stored twice, and an unreadable file changes nothing.
  await answer(() => button("Choose another for pocket 9").click(), BLURRED);
  await until(async () => (await rows("pages")).length === 4, "one page, photo and two pockets");
  await answer(() => button("Retake pocket 9").click(), BROKEN);
  await p.getByText("Unable to open image").waitFor();
  assert.equal((await rows("pages")).length, 4);
  await button("Keep pocket 9").waitFor();
  await shoot("replaced");
  await button("Keep pocket 9").click();
  await button("Pocket 9, replaced").waitFor();
  ok("retaking a pocket replaces only that pocket");

  // ---- Saving ----
  // A failed write keeps the page and adds nothing.
  const failNext = (table) =>
    p.evaluate((table) => {
      const real = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (...args) {
        if (this.name !== table) return real.apply(this, args);
        IDBObjectStore.prototype.put = real;
        throw new DOMException("simulated", "DataError");
      };
    }, table);
  await failNext("items");
  await button("Save 7 for review").click();
  await p.getByText("Could not save page").waitFor();
  assert.deepEqual([(await drafts()).length, (await items()).length], [1, 0]);
  // Two taps in one go, before the button can change.
  await button("Save 7 for review").evaluate((el) => (el.click(), el.click()));
  await gone();
  await p.locator(".grid button").nth(6).waitFor();
  const saved = await items();
  const order = [1, 2, 4, 5, 6, 8, 9];
  assert.deepEqual(saved.map((i) => i.name), order.map((n) => "Pocket " + n));
  assert(saved.every((i) => i.auth === "Needs review" && i.photoIds.length === 1));
  assert.equal(new Set(saved.flatMap((i) => i.photoIds)).size, 7);
  assert.equal((await rows("photos")).length, 7);
  assert.equal((await rows("pages")).length, 0);
  const wanted = { 2: COLOURS[0], 5: NEW, 9: COLOURS[0] };
  for (const [k, n] of order.entries()) {
    await p.locator(".grid button").nth(k).click();
    const shown = p.locator(".sheet .strip .shot img");
    await shown.waitFor();
    // Blur spreads the last one's border into its surroundings.
    if (n !== 9) near(await border(await shown.getAttribute("src")), wanted[n] || COLOURS[n - 1], "item " + n);
    if (n === 9) {
      await p.waitForTimeout(600);
      assert.equal(await p.locator(".photoNotice").count(), 0, "a kept pocket is marked again");
    }
    await back();
  }
  ok("saving adds the selected pockets in order, once, and removes the page");
  ok("two copies of the same card stay two items");

  // Two pages of the app saving the same page: one wins, nothing is doubled.
  await scan("2 × 2");
  await picker.setInputFiles(FOUR);
  await button("Save 4 for review").waitFor();
  const q = await context.newPage();
  await q.route("https://**", (r) => r.abort());
  await q.goto(root);
  await q.getByRole("button", { name: "Scan", exact: true }).click();
  await q.getByRole("button", { name: /^Resume/ }).click();
  const second = q.getByRole("button", { name: "Save 4 for review", exact: true });
  await second.waitFor();
  await q.waitForTimeout(400);
  await Promise.all([
    button("Save 4 for review").click(),
    second.click().catch(() => {}),
  ]);
  await until(async () => (await drafts()).length === 0, "the page is saved");
  await p.waitForTimeout(1200);
  assert.equal((await items()).length, 11);
  await q.close();
  if (await p.locator(".sheet").count()) await back();
  ok("a page saved from two places at once is saved once");

  // At most twelve, none pushed out; one can be discarded.
  await p.evaluate(
    () =>
      new Promise((done) => {
        const c = document.createElement("canvas");
        c.width = c.height = 20;
        c.toBlob((blob) => {
          indexedDB.open("HoloVault").onsuccess = (e) => {
            const tx = e.target.result.transaction("pages", "readwrite");
            for (let n = 0; n < 12; n++) {
              const id = "1" + n;
              tx.objectStore("pages").put({
                id, created: Date.now() - n * 1e6, stamp: "s", grid: 2, thumb: blob,
                cut: { margin: 2.5, x: 0, y: 0 }, skip: [], keep: [], retakes: {},
              });
              tx.objectStore("pages").put({ id: "part/" + id + "/photo", blob });
            }
            tx.oncomplete = () => (e.target.result.close(), done());
          };
        }, "image/jpeg");
      }),
  );
  await scan("3 × 3");
  await p.getByText("You have 12 pages in progress").waitFor();
  assert(await picker.isDisabled());
  const bin = p.getByRole("button", { name: /^Discard 2 × 2 page/ }).first();
  p.once("dialog", (d) => d.dismiss());
  await bin.click();
  assert.equal((await rows("pages")).length, 24);
  p.once("dialog", (d) => d.accept());
  await bin.click();
  await until(async () => (await rows("pages")).length === 22, "one page discarded");
  await until(() => picker.isEnabled(), "scanning allowed again");
  await back();
  ok("a dozen pages at most, and discarding one asks first");

  // ---- The item editor ----
  const strip = p.locator(".sheet .strip .shot");
  await scan("Single");
  await picker.setInputFiles([OTHER, BLURRED]);
  await p.getByLabel("Name", { exact: true }).fill("Checked");
  const second2 = p.getByRole("group", { name: "Photo 2", exact: true });
  await second2.waitFor();
  assert.equal(await p.locator(".photoNotice").count(), 1);
  assert.equal(await strip.nth(1).locator(".flag").innerText(), "Blurred");
  assert.equal(await strip.nth(0).locator(".flag").count(), 0);
  await shoot("editor");
  await button("Save item").click();
  await gone();
  const checked = (await items()).find((i) => i.name === "Checked");
  const open = async () => {
    await button("Collection").click();
    await p.locator(".grid").getByRole("button", { name: "Checked" }).click();
    await strip.nth(1).waitFor();
  };
  const row = async (id) => (await rows("checks")).find((r) => r.id === "q:" + id);
  await open();
  await second2.waitFor();
  const result = await until(
    async () => (await row(checked.photoIds[0])) && (await row(checked.photoIds[1])),
    "both results stored",
  ).then(() => row(checked.photoIds[1]));
  assert.deepEqual([result.v > 0, result.issues], [true, ["blur"]]);
  ok("a blurred photo is marked in the editor, before and after saving");

  // A stored result is used as it is; one from an older method is not.
  await back();
  await put("checks", { ...result, issues: ["glare"] });
  await open();
  await p.getByText("Photo 2 has glare").waitFor();
  await back();
  await put("checks", { ...result, v: 0, issues: ["glare"] });
  await open();
  await p.getByText("Photo 2 looks blurred").waitFor();
  await until(async () => (await row(checked.photoIds[1])).v === result.v, "measured again");
  ok("results are reused until the method changes");

  // Retake: that photo only, in its place, and written only by Save.
  const first = await strip.nth(0).locator("img").getAttribute("src");
  assert.equal(await answer(() => button("Retake photo 2").click(), SHARP), true);
  await second2.waitFor({ state: "detached" });
  assert.equal(await strip.count(), 2);
  assert.equal(await strip.nth(0).locator("img").getAttribute("src"), first);
  near(await border(await strip.nth(1).locator("img").getAttribute("src")), NEW, "photo 2");
  assert.deepEqual((await items()).find((i) => i.name === "Checked").photoIds, checked.photoIds);
  await button("Save item").click();
  await gone();
  const after = (await items()).find((i) => i.name === "Checked").photoIds;
  assert.equal(after[0], checked.photoIds[0]);
  assert.notEqual(after[1], checked.photoIds[1]);
  ok("Retake replaces only that photo");

  // Keep, on a photo that is not saved yet, stays through saving and reopening.
  await open();
  await p.locator(".sheet input[type=file]").first().setInputFiles(BLURRED);
  await button("Keep photo 3").click();
  await p.locator(".photoNotice").waitFor({ state: "detached" });
  assert.equal(await p.locator(".sheet .flag").count(), 0);
  await button("Save item").click();
  await gone();
  await p.reload();
  await open();
  await strip.nth(2).waitFor();
  await p.waitForTimeout(800);
  assert.equal(await p.locator(".sheet .flag").count(), 0);
  await back();
  ok("Keep stays after reopening");

  // Saving does not wait for measuring.
  await p.evaluate(() => {
    const real = CanvasRenderingContext2D.prototype.getImageData;
    CanvasRenderingContext2D.prototype.getImageData = function () {
      CanvasRenderingContext2D.prototype.getImageData = real;
      throw Error("simulated");
    };
  });
  await scan("Single");
  await picker.setInputFiles(BLURRED);
  await strip.first().waitFor();
  await p.getByLabel("Name", { exact: true }).fill("Unmeasured");
  await p.waitForTimeout(500);
  assert.equal(await p.locator(".sheet .flag").count(), 0);
  await button("Save item").click();
  await gone();
  assert.equal((await items())[0].name, "Unmeasured");
  ok("a photo that cannot be measured has no badge and still saves");

  assert.deepEqual(outside, []);
  ok("nothing was requested from the network");
  assert.deepEqual(errors, []);
  console.log("scan tests passed: " + passed);
} finally {
  await browser.close();
  await server.close();
  await rm(temp, { recursive: true, force: true });
}
