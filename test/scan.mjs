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
  // gate(): image decoding waits for openGate(). A "broken" session key makes it
  // fail from the first moment. `urls` holds the object URLs not released yet.
  await p.addInitScript(() => {
    const decode = window.createImageBitmap;
    window.gate = () => {
      const waiting = [];
      window.createImageBitmap = async (...args) => {
        await new Promise((ok) => waiting.push(ok));
        return decode(...args);
      };
      window.openGate = () => {
        window.createImageBitmap = decode;
        waiting.forEach((ok) => ok());
      };
    };
    if (sessionStorage.getItem("broken"))
      window.createImageBitmap = async () => {
        throw Error("simulated");
      };
    window.urls = new Set();
    const make = URL.createObjectURL,
      free = URL.revokeObjectURL;
    URL.createObjectURL = (b) => {
      const url = make.call(URL, b);
      window.urls.add(url);
      return url;
    };
    URL.revokeObjectURL = (url) => {
      window.urls.delete(url);
      free.call(URL, url);
    };
  });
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
  // A preview is redrawn under a new address and the old one let go, so one
  // listed a moment ago may be gone by the time it is read: look again.
  const previews = async () => {
    for (let n = 0; ; n++) {
      const got = await p.locator(".pockets img").evaluateAll((all) =>
        Promise.all(
          all.map(async (el) => {
            try {
              const b = new Uint8Array(await (await fetch(el.src)).arrayBuffer());
              const sum = new Uint8Array(await crypto.subtle.digest("SHA-256", b));
              return sum.slice(0, 8).join();
            } catch {
              return null;
            }
          }),
        ),
      );
      if (!got.includes(null)) return got;
      assert(n < 60, "a pocket preview could not be read");
      await p.waitForTimeout(50);
    }
  };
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
  // The controls and every pocket are on the screen at once, below the heading.
  const inView = async () => {
    const { height } = p.viewportSize();
    const top = await p.locator(".sheet .heading").evaluate((el) => el.getBoundingClientRect().bottom);
    for (const el of await p.locator(".cutter button, .pockets button").all()) {
      const box = await el.boundingBox();
      if (box.y < top - 1 || box.y + box.height > height) return false;
    }
    return true;
  };
  await until(inView, "controls and pockets in view");
  await shoot("cut");
  for (const size of [{ width: 360, height: 640 }, { width: 412, height: 915 }]) {
    await button("Done").click();
    await p.setViewportSize(size);
    await button("Adjust the cut").click();
    await until(inView, "in view at " + size.width + " x " + size.height);
    await shoot("cut-" + size.width);
  }
  await button("Done").click();
  assert.equal(await p.locator(".cutter").count(), 0);
  await p.setViewportSize({ width: 390, height: 844 });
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
  assert(await inView(), "still in view after adjusting");
  await shoot("cut-moved");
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

  // ---- Edges found in review ----
  const tab = (name) => button(name);
  const captures = p.locator(".sheet .links input[type=file]");
  const capturesOff = async () =>
    (await captures.evaluateAll((all) => all.map((el) => el.disabled))).join();
  for (const d of await drafts())
    await p.evaluate(
      (id) =>
        new Promise((done) => {
          indexedDB.open("HoloVault").onsuccess = (e) => {
            const tx = e.target.result.transaction("pages", "readwrite");
            tx.objectStore("pages").delete(id);
            tx.objectStore("pages").delete("part/" + id + "/photo");
            tx.oncomplete = () => (e.target.result.close(), done());
          };
        }),
      d.id,
    );
  await p.reload();

  // Nothing else can be started while a photo is on its way.
  await scan("2 × 2");
  assert.deepEqual(
    await captures.evaluateAll((all) => all.map((el) => el.multiple)),
    [false, false],
  );
  await p.evaluate(() => window.gate());
  await picker.setInputFiles(FOUR);
  await p.getByText("Processing…").waitFor();
  for (const name of ["Single", "2 × 2", "3 × 3"]) assert(await tab(name).isDisabled(), name);
  assert.equal(await capturesOff(), "true,true");
  await p.evaluate(() => window.openGate());
  await button("Save 4 for review").waitFor();
  assert.equal(await tab("2 × 2").getAttribute("aria-pressed"), "true");
  assert(await tab("Single").isEnabled());
  // Left for another sheet meanwhile: the page is in the list, and nothing opens.
  await button("Leave for later").click();
  await p.evaluate(() => window.gate());
  await picker.setInputFiles(FOUR);
  await p.getByText("Processing…").waitFor();
  await back();
  await scan("Single");
  await p.evaluate(() => window.openGate());
  await until(async () => (await drafts()).length === 2, "the second page stored");
  await p.waitForTimeout(300);
  assert.equal(await p.locator(".pockets").count(), 0);
  assert.equal(await tab("Single").getAttribute("aria-pressed"), "true");
  assert.equal(await captures.last().evaluate((el) => el.multiple), true);
  ok("one import at a time, opened only where it was asked for; one photo per page");

  // A replacement on its way holds its page, even in a sheet opened since.
  await resume.first().click();
  await p.locator(".pockets img").nth(3).waitFor();
  await button("Replace a pocket").click();
  await p.evaluate(() => window.gate());
  await answer(() => button("Choose photo for pocket 1").click(), SHARP);
  const heldBack = async () => {
    for (const name of ["Save 4 for review", "Leave for later", "Discard page", "Single", "3 × 3"])
      await until(() => button(name).isDisabled(), name + " unavailable");
    assert.equal(await capturesOff(), "true,true");
  };
  await heldBack();
  await back();
  await scan();
  await resume.first().click();
  await heldBack();
  await p.evaluate(() => window.openGate());
  await button("Pocket 1, replaced").waitFor();
  await until(() => button("Save 4 for review").isEnabled(), "Save available again");
  // Discarded from the list before the photo is ready.
  await button("Replace a pocket").click();
  await p.getByLabel("Pocket to replace").selectOption({ label: "Pocket 2" });
  await p.evaluate(() => window.gate());
  await answer(() => button("Choose photo for pocket 2").click(), SHARP);
  await heldBack();
  await back();
  await scan();
  const before = (await drafts()).length;
  p.once("dialog", (d) => d.accept());
  await p.getByRole("button", { name: /^Discard 2 × 2 page/ }).first().click();
  await until(async () => (await drafts()).length === before - 1, "discarded");
  await p.evaluate(() => window.openGate());
  await p.getByText("so the new photo of pocket 2 was not used").waitFor();
  assert.equal((await rows("pages")).length, 2);
  ok("a replacement in flight holds its page, and is never dropped silently");

  // Every pocket deselected while the save is cutting them.
  await resume.first().click();
  await p.locator(".pockets img").nth(3).waitFor();
  const [draft] = await drafts();
  const had = (await items()).length;
  await p.evaluate(() => window.gate());
  await button("Save 4 for review").click();
  await p.waitForTimeout(200);
  await p.evaluate(
    (id) =>
      new Promise((done) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const tx = e.target.result.transaction("pages", "readwrite"),
            store = tx.objectStore("pages");
          store.get(id).onsuccess = (g) =>
            store.put({ ...g.target.result, skip: [0, 1, 2, 3], stamp: "elsewhere" });
          tx.oncomplete = () => (e.target.result.close(), done());
        };
      }),
    draft.id,
  );
  await p.evaluate(() => window.openGate());
  await p.getByText("Nothing was saved: no pockets are selected").waitFor();
  assert.equal((await items()).length, had);
  assert.equal((await rows("pages")).length, 2);
  await back();
  ok("a page with nothing selected is left alone");

  // The fourth pocket cannot be drawn: the first three pictures are released.
  await scan();
  await resume.waitFor();
  await p.waitForTimeout(200);
  const open0 = await p.evaluate(() => window.urls.size);
  await p.evaluate(() => {
    const real = HTMLCanvasElement.prototype.toDataURL;
    let n = 0;
    HTMLCanvasElement.prototype.toDataURL = function (...rest) {
      if (++n < 4) return real.apply(this, rest);
      HTMLCanvasElement.prototype.toDataURL = real;
      // What a canvas that cannot be encoded gives.
      return "data:,";
    };
  });
  await resume.click();
  await p.getByText("This page's photo cannot be read").waitFor();
  assert.equal(await p.locator(".pockets img").count(), 0);
  assert.equal(await p.evaluate(() => window.urls.size), open0 - 1, "only the list's picture went");
  await button("Leave for later").click();
  await resume.waitFor();
  await until(async () => (await p.evaluate(() => window.urls.size)) === open0, "no more, no less");
  await back();
  ok("pictures already made are released when a later pocket fails");

  // Ids from a restored file that are also names every object has, results for
  // photos that are gone, and photos that cannot be changed.
  const NAMES = ["constructor", "toString", "__proto__"];
  await p.evaluate(
    (ids) =>
      new Promise((done) => {
        const c = document.createElement("canvas");
        // Small enough to be marked.
        c.width = 200;
        c.height = 280;
        c.toBlob((blob) => {
          indexedDB.open("HoloVault").onsuccess = (e) => {
            const tx = e.target.result.transaction(["items", "photos", "checks"], "readwrite");
            const item = {
              category: "Other", ref: "", detail: "", auth: "Unchecked",
              condition: "Unknown", sales: [], notes: "",
            };
            const add = (table, row) => tx.objectStore(table).put(row);
            add("items", { ...item, id: "odd", name: "Odd ids", photoIds: ids, created: Date.now() + 1e6 });
            for (const id of ids) add("photos", { id, item: "odd", blob, bytes: blob.size, sha256: "" });
            add("items", {
              ...item, id: "old", name: "Old layout", created: Date.now() + 2e6,
              photos: [c.toDataURL("image/jpeg"), c.toDataURL("image/jpeg")],
            });
            for (const id of ["q:gone", "t:gone", "c:gone", "x:gone", "t:constructor", "q:toString"])
              add("checks", { id, v: 0, issues: [] });
            tx.oncomplete = () => (e.target.result.close(), done());
          };
        }, "image/jpeg");
      }),
    NAMES,
  );
  await p.evaluate(() => sessionStorage.setItem("broken", "1"));
  await p.reload();
  await p.locator("nav").waitFor();
  const ids = async () => (await rows("checks")).map((r) => r.id);
  assert((await ids()).includes("q:gone"), "swept before photo checks were used");
  const names = () =>
    p.locator(".sheet .strip .shot").evaluateAll((all) => all.map((el) => el.ariaLabel));
  const openNamed = async (name, n) => {
    await button("Collection").click();
    await p.locator(".grid").getByRole("button", { name }).click();
    await strip.nth(n - 1).waitFor();
  };
  await openNamed("Old layout", 2);
  await p.getByText("Photos cannot be changed for this item").waitFor();
  assert.deepEqual(await names(), ["Photo 1", "Photo 2"]);
  await back();
  await p.evaluate(() => sessionStorage.removeItem("broken"));
  await until(async () => !(await ids()).includes("q:gone"), "leftovers removed");
  const left = await ids();
  assert(!left.includes("t:gone"));
  assert(!left.includes("c:gone"));
  // Other rows, and those of photos still here, are not touched.
  for (const id of ["x:gone", "t:constructor", "q:toString"]) assert(left.includes(id), id);
  ok("results of photos that are gone are removed, once checks are used");
  ok("a locked photo still has a name");

  await p.reload();
  await openNamed("Odd ids", 3);
  await button("Keep photo 1").click();
  await until(async () => (await p.locator(".photoNotice").count()) === 2, "one notice closed");
  assert.deepEqual(await names(), ["Remove photo 1", "Remove photo 2", "Remove photo 3"]);
  p.once("dialog", (d) => d.accept());
  await button("Remove photo 2").click();
  await until(async () => (await strip.count()) === 2, "that photo removed");
  ok("photo ids that are object names work, and each button names its photo");

  assert.deepEqual(outside, []);
  ok("nothing was requested from the network");
  assert.deepEqual(errors, []);
  console.log("scan tests passed: " + passed);
} finally {
  await browser.close();
  await server.close();
  await rm(temp, { recursive: true, force: true });
}
