import { chromium } from "playwright";
import { preview } from "vite";
import assert from "node:assert/strict";
import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const server = await preview({ preview: { host: "127.0.0.1", port: 4188 } });
const browser = await chromium.launch({ channel: "chrome", headless: true });
const temp = await mkdtemp(join(tmpdir(), "holovault-ui-"));
try {
  const p = await browser.newPage({ viewport: { width: 390, height: 844 } });
  p.setDefaultTimeout(5500);
  p.on("pageerror", console.error);
  p.on("console", (m) => {
    if (m.type() === "error") console.log(m.text().slice(0, 150));
  });
  await p.route("https://**", (r) => r.abort());
  // Builds with a cloud configured carry cloud.txt; sync is off here either way.
  const cloudBuild = await access("dist/cloud.txt").then(() => true, () => false);
  const cloudCalls = [];
  p.on("request", (r) => {
    if (/(^|\.)supabase\.co$/.test(new URL(r.url()).hostname)) cloudCalls.push(r.url());
  });
  await p.goto(server.resolvedUrls.local[0]);
  const click = (s) => p.getByText(s, { exact: true }).first().click();
  const capture = async (name) => {
    await p.evaluate(async () => {
      await document.fonts.ready;
      await Promise.all(
        document
          .getAnimations()
          .filter((a) => a.effect.getTiming().iterations !== Infinity)
          .map((a) => a.finished.catch(() => {})),
      );
    });
    await p.screenshot({ path: "/private/tmp/holo-" + name + ".png" });
  };
  await capture("home");
  assert(
    await p
      .getByRole("button", { name: "Scan", exact: true })
      .evaluate((el) => el.classList.contains("scanAction")),
  );

  await click("Scan");
  await capture("scan");
  await click("3 × 3");
  await capture("binder");
  const bar = await p.locator(".sheet .heading").boundingBox();
  await p.mouse.move(bar.x + 110, bar.y + 30);
  await p.mouse.down();
  await p.mouse.move(bar.x + 110, bar.y + 145, { steps: 10 });
  await p.mouse.up();
  await p.locator(".sheet").waitFor({ state: "detached" });
  await p.emulateMedia({ reducedMotion: "reduce" });
  await click("Market");
  assert.equal(await p.evaluate(() => document.getAnimations().length), 0);
  await click("Caterpie");
  await capture("detail");
  await p.getByLabel("Close", { exact: true }).click();
  await p.emulateMedia({ reducedMotion: "no-preference" });
  await click("Home");
  await click("Scan");
  await click("Enter manually");
  await p.getByLabel("Name", { exact: true }).fill("Pixel test");
  await p.getByLabel("Authenticity").selectOption("Accepted");
  await p.getByLabel("My value (AUD)").fill("45");
  await click("Save item");
  await p.locator("h1").filter({ hasText: "45.00" }).waitFor();
  await p.reload();
  await p.locator("h1").filter({ hasText: "45.00" }).waitFor();
  await capture("saved");
  await p.evaluate(async () => {
    const db = await new Promise((resolve) => {
      const req = indexedDB.open("HoloVault");
      req.onsuccess = () => resolve(req.result);
    });
    const tx = db.transaction(["items", "history"], "readwrite");
    const items = tx.objectStore("items"),
      req = items.openCursor();
    req.onsuccess = () => {
      const cursor = req.result;
      cursor.update({ ...cursor.value, manual: 14850.52 });
    };
    for (let i = 1; i <= 15; i++) {
      const time = Date.now() - i * 86400000;
      tx.objectStore("history").put({
        time,
        id: new Date(time).toISOString().slice(0, 10),
        total: 14770 - 125 * i + 225 * Math.sin(1.4 * i),
      });
    }
    await new Promise((resolve) => (tx.oncomplete = resolve));
    db.close();
  });
  await p.reload();
  await p.locator(".history").waitFor();
  await p.setViewportSize({ width: 360, height: 780 });
  await capture("chart");
  const chart = p.getByRole("slider");
  await chart.press("ArrowLeft");
  assert.equal(await chart.getAttribute("aria-valuenow"), "14");
  await click("7D");
  assert.equal(await chart.getAttribute("aria-valuenow"), "6");
  assert(
    await p
      .locator("h1")
      .evaluate(
        (el) =>
          el.clientHeight < parseFloat(getComputedStyle(el).lineHeight) * 1.5,
      ),
  );
  await p.setViewportSize({ width: 390, height: 844 });

  await click("Collection");
  await click("Pixel test");
  await p.getByLabel("Authenticity").selectOption("Replica");
  await click("Save item");
  await click("Home");
  await p.locator("h1").filter({ hasText: "$0.00" }).waitFor();
  await click("Market");
  await click("Caterpie");
  await click("Watch card");
  await p.getByLabel("Close", { exact: true }).click();
  await click("Watching");
  await click("Alerts");
  await click("Scan");
  await click("3 × 3");
  await p
    .locator("input[type=file]")
    .last()
    .setInputFiles("public/cards/sv03.5-173.webp");
  await click("Save 9 for review");
  await p.locator(".grid button").nth(8).waitFor();
  assert.deepEqual(
    (await p.locator(".grid button b").allInnerTexts()).filter((t) => /^Pocket/.test(t)),
    Array.from({ length: 9 }, (_, n) => "Pocket " + (n + 1)),
  );
  await click("Pocket 1");
  // A ninth of a small picture: nothing readable, so the boxes are left to type in.
  await click("Identify card");
  await p.getByLabel("Number on the card").waitFor({ timeout: 30000 });
  await p.getByLabel("Close", { exact: true }).click();
  for (const [width, height] of [
    [360, 780],
    [448, 998],
    [1280, 720],
  ]) {
    await p.setViewportSize({ width, height });
    assert(await p.evaluate(() => document.body.scrollWidth <= innerWidth));
  }
  await click("Home");
  await p.setViewportSize({ width: 360, height: 780 });
  await capture("tiny");

  // ---- Encrypted backup and restore, driven through Settings ----
  await p.setViewportSize({ width: 390, height: 844 });
  const PASS = "four unrelated words here";
  const PROBE = "Backup probe Zorblax";
  const button = (name) => p.getByRole("button", { name, exact: true });
  const field = (label) => p.getByLabel(label, { exact: true });
  const alertBox = p.getByRole("alert");
  const toast = p.locator("aside[role=status]");
  const total = (text) => p.locator("h1").filter({ hasText: text }).waitFor();
  const heading = (n) =>
    p
      .getByRole("heading", { name: "Collection · " + n, exact: true })
      .waitFor();
  const closeSheet = async () => {
    await field("Close").click();
    await p.locator(".sheet").waitFor({ state: "detached" });
  };
  const chooseBackup = (path) => field("Restore backup").setInputFiles(path);
  const unlock = async (passphrase) => {
    await field("Passphrase for this backup").fill(passphrase);
    await button("Check backup").click();
  };
  const confirmPanel = () => button("Replace my vault").waitFor();
  // Stored items, photo bytes (hashed) and watch rules, read straight from
  // IndexedDB so "nothing changed" does not rest on what the page displays.
  const stored = () =>
    p.evaluate(async () => {
      const done = (req) =>
        new Promise((ok, no) => {
          req.onsuccess = () => ok(req.result);
          req.onerror = () => no(req.error);
        });
      const db = await done(indexedDB.open("HoloVault"));
      const all = (t) => done(db.transaction(t).objectStore(t).getAll());
      const sorted = (v) =>
        Array.isArray(v)
          ? v.map(sorted)
          : v && typeof v === "object"
            ? Object.fromEntries(
                Object.keys(v)
                  .sort()
                  .map((k) => [k, sorted(v[k])]),
              )
            : v;
      const photos = [];
      for (const r of await all("photos")) {
        const sum = await crypto.subtle.digest(
          "SHA-256",
          (await r.blob?.arrayBuffer()) || new ArrayBuffer(0),
        );
        photos.push([
          r.id,
          r.item,
          r.blob?.size,
          [...new Uint8Array(sum)].join(),
        ]);
      }
      const out = {
        items: sorted(await all("items")),
        photos,
        watch: sorted(await all("watch")),
        staged: (await all("staged")).length,
      };
      db.close();
      return out;
    });
  // Records every progress bar that appears, however briefly. A restore reloads
  // the page, so the record is kept across loads.
  const recordProgress = () => {
    window.progressSeen = JSON.parse(sessionStorage.getItem("seen") || "[]");
    new MutationObserver(() => {
      const el = document.querySelector('.meter[role="progressbar"]');
      if (!el) return;
      window.progressSeen.push([
        el.getAttribute("aria-label"),
        el.getAttribute("aria-valuemin"),
        el.getAttribute("aria-valuenow"),
        el.getAttribute("aria-valuemax"),
      ]);
      sessionStorage.setItem("seen", JSON.stringify(window.progressSeen));
    }).observe(document, { subtree: true, childList: true, attributes: true });
  };
  // Slow and failing work. gate(): image decoding waits for openGate(), or fails
  // if the mode is "fail"; the "gate" session key applies it from page load.
  // lock(table): writes to the table wait until unlock(). failPut: the next
  // write of a row to that table fails.
  const faults = () => {
    const decode = window.createImageBitmap;
    window.gate = (mode) => {
      const waiting = [];
      window.createImageBitmap = async (...args) => {
        if (mode === "fail") throw Error("simulated");
        await new Promise((ok) => waiting.push(ok));
        return decode(...args);
      };
      window.openGate = () => {
        window.createImageBitmap = decode;
        waiting.forEach((ok) => ok());
      };
    };
    const wanted = sessionStorage.getItem("gate");
    if (wanted) window.gate(wanted);
    window.lock = (table) =>
      new Promise((ready) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const db = e.target.result;
          let on = true;
          window.unlock = () => (on = false);
          const store = db.transaction(table, "readwrite").objectStore(table);
          const spin = () => {
            ready();
            if (on) store.count().onsuccess = spin;
            else db.close();
          };
          store.count().onsuccess = spin;
        };
      });
    for (const name of ["put", "add"]) {
      const real = IDBObjectStore.prototype[name];
      IDBObjectStore.prototype[name] = function (...args) {
        if (window.failPut === this.name) {
          window.failPut = null;
          throw new DOMException("simulated", "DataError");
        }
        return real.apply(this, args);
      };
    }
  };
  for (const setup of [recordProgress, faults]) {
    await p.evaluate(setup);
    await p.addInitScript(setup);
  }
  let downloads = 0;
  p.on("download", () => downloads++);

  // A valued item, so Home shows a total worth comparing.
  await click("Scan");
  await click("Enter manually");
  await field("Name").fill(PROBE);
  await p.getByLabel("Authenticity").selectOption("Accepted");
  await p.getByLabel("My value (AUD)").fill("61.25");
  await click("Save item");
  await total("61.25");
  const exported = await stored();
  // Starting again with nothing changed leaves today's history row alone.
  const historyRows = () =>
    p.evaluate(
      () =>
        new Promise((ok) => {
          indexedDB.open("HoloVault").onsuccess = (e) => {
            const db = e.target.result;
            db.transaction("history").objectStore("history").getAll().onsuccess = (g) => {
              db.close();
              ok(g.target.result);
            };
          };
        }),
    );
  await p.waitForTimeout(200);
  const quiet = await historyRows();
  assert.equal(quiet.at(-1).total, 61.25);
  await p.reload();
  await total("61.25");
  await p.waitForTimeout(400);
  assert.deepEqual(await historyRows(), quiet);
  assert(exported.photos.length > 0, "the backup should include photos");
  const exportedOwned = exported.items.filter((i) => !i.sold).length;

  // Form validation. Neither mistake may start an export.
  await field("Settings").click();
  await button("Export encrypted backup").click();
  await field("Passphrase").fill("too short");
  await field("Repeat passphrase").fill("too short");
  await button("Create backup").click();
  await alertBox.filter({ hasText: "at least 10 characters" }).waitFor();
  await field("Passphrase").fill(PASS);
  await field("Repeat passphrase").fill(PASS + "!");
  await button("Create backup").click();
  await alertBox.filter({ hasText: "do not match" }).waitFor();
  assert.equal(downloads, 0);
  assert.deepEqual(await p.evaluate(() => window.progressSeen), []);

  await field("Repeat passphrase").fill(PASS);
  const [download] = await Promise.all([
    p.waitForEvent("download"),
    button("Create backup").click(),
  ]);
  await toast.filter({ hasText: "Backup saved" }).waitFor();
  assert(
    (await toast.innerText()).includes(
      "· " + exported.items.length + " items ·",
    ),
    "toast: " + (await toast.innerText()),
  );
  assert.match(
    download.suggestedFilename(),
    /^HoloVault-\d{4}-\d\d-\d\d\.hvault$/,
  );
  const good = join(temp, "good.hvault");
  await download.saveAs(good);
  const bytes = await readFile(good);
  assert.equal(bytes.subarray(0, 4).toString("latin1"), "HVBK");
  assert(!bytes.includes(PROBE), "item name is readable in the backup");
  await closeSheet();

  // Make the live vault differ from the backup.
  await click("Collection");
  await heading(exportedOwned);
  await p.locator(".grid").getByRole("button", { name: PROBE }).click();
  p.once("dialog", (d) => d.accept());
  await button("Delete").click();
  await heading(exportedOwned - 1);
  await p.locator(".sheet").waitFor({ state: "detached" });
  const changed = await stored();
  assert.equal(changed.items.length, exported.items.length - 1);

  await field("Settings").click();
  await chooseBackup(good);
  await unlock("not the right passphrase");
  await alertBox.waitFor();
  const refusal = await alertBox.innerText();
  assert(refusal.includes("Wrong passphrase"), refusal);
  assert(refusal.includes("Nothing was changed"), refusal);
  assert.deepEqual(await stored(), changed);

  await unlock(PASS);
  await confirmPanel();
  await p
    .locator(".sheet .panel")
    .filter({
      hasText:
        exported.items.length +
        " items · " +
        exported.photos.length +
        " photos",
    })
    .waitFor();
  await button("Keep current vault").click();
  await button("Export encrypted backup").waitFor();
  await p.waitForFunction(
    () =>
      new Promise((ok) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const db = e.target.result;
          db.transaction("staged").objectStore("staged").count().onsuccess = (
            c,
          ) => {
            db.close();
            ok(c.target.result === 0);
          };
        };
      }),
  );
  assert.deepEqual(await stored(), changed);

  // One flipped byte in the middle of the file.
  const bad = join(temp, "bad.hvault");
  const flipped = Buffer.from(bytes);
  flipped[flipped.length >> 1] ^= 1;
  await writeFile(bad, flipped);
  await chooseBackup(bad);
  await unlock(PASS);
  await alertBox.filter({ hasText: "Nothing was changed" }).waitFor();
  assert.match(await alertBox.innerText(), /damaged/);
  assert.equal(await button("Replace my vault").count(), 0);
  assert.deepEqual(await stored(), changed);
  await closeSheet();
  await heading(exportedOwned - 1);

  await field("Settings").click();
  await chooseBackup(good);
  await unlock(PASS);
  await confirmPanel();
  // A failed swap: the app is released, still the same page, nothing changed.
  await p.evaluate(() => {
    window.sameLoad = true;
    window.failPut = "items";
  });
  await button("Replace my vault").click();
  await alertBox.filter({ hasText: "Nothing was changed" }).waitFor();
  assert.equal(await p.evaluate(() => window.sameLoad), true);
  assert.deepEqual(await stored(), changed);
  await closeSheet();

  await field("Settings").click();
  await chooseBackup(good);
  await unlock(PASS);
  await confirmPanel();
  // Held for as long as the swap runs: no route closes Settings or leaves.
  await p.evaluate(() => window.lock("outbox"));
  await button("Replace my vault").click();
  await p.locator(".meter").waitFor();
  assert.equal(await p.evaluate(() => window.closeVaultSheet()), true);
  await p.keyboard.press("Escape");
  await field("Close").click();
  await p.mouse.click(195, 5);
  const grip = await p.locator(".sheet .heading").first().boundingBox();
  await p.mouse.move(grip.x + 110, grip.y + 30);
  await p.mouse.down();
  await p.mouse.move(grip.x + 110, grip.y + 145, { steps: 5 });
  await p.mouse.up();
  await p.waitForTimeout(250);
  assert.equal(await p.locator(".shade.closing").count(), 0);
  assert.equal(await p.locator(".sheet .meter").count(), 1);
  assert.equal(await p.locator(".sheet").evaluate((el) => el.style.translate), "");
  assert.equal(await p.evaluate(() => window.sameLoad), true);
  await p.evaluate(() => window.unlock());
  await toast
    .filter({ hasText: "Restored · " + exported.items.length + " item" })
    .waitFor();
  assert.equal(await p.evaluate(() => window.sameLoad), undefined, "no reload");
  assert.equal(await p.evaluate(() => sessionStorage.getItem("notice")), null);
  await total("61.25");
  await p.locator(".sheet").waitFor({ state: "detached" });
  // The local revision `v` stays on the device, so a restored item has none.
  const back = await stored();
  assert(exported.items.some((i) => i.v > 0));
  assert(!back.items.some((i) => "v" in i));
  assert.deepEqual(back, {
    ...exported,
    items: exported.items.map(({ v, ...i }) => i),
  });
  await click("Collection");
  await heading(exportedOwned);
  await p.locator(".grid").getByRole("button", { name: PROBE }).waitFor();

  // An unencrypted export from 0.2: no passphrase, straight to confirmation.
  const legacy = "test/fixtures/v1-export.json";
  const old = JSON.parse(await readFile(legacy, "utf8")).items;
  await field("Settings").click();
  await chooseBackup(legacy);
  await confirmPanel();
  assert.equal(await p.locator(".sheet input[type=password]").count(), 0);
  await p
    .locator(".sheet .panel")
    .filter({ hasText: "Earlier unencrypted backup" })
    .filter({ hasText: old.length + " items" })
    .waitFor();
  await button("Replace my vault").click();
  await toast.filter({ hasText: "Restored" }).waitFor();
  await p.locator(".sheet").waitFor({ state: "detached" });
  await click("Collection");
  await heading(old.filter((i) => !i.sold).length);
  assert.deepEqual(
    (await stored()).items.map((i) => i.id).sort(),
    old.map((i) => i.id).sort(),
  );

  const progress = await p.evaluate(() => window.progressSeen);
  for (const stage of [/^(Preparing|Encrypting)/, /^Checking/, /^Restoring/])
    assert(
      progress.some(([label]) => stage.test(label)),
      "no progress bar seen for " + stage,
    );
  for (const [label, min, now, max] of progress)
    assert(
      min === "0" && max === "100" && +now >= 0 && +now <= 100,
      label + " " + now,
    );
  assert.equal(downloads, 1);
  console.log("backup UI tests passed");

  // ---- Editor: unsaved edits, stale saves and awkward data ----
  // Writes one row behind the page's back, as another writer would.
  const plant = (table, row) =>
    p.evaluate(
      async ([table, row]) => {
        const done = (req) =>
          new Promise((ok, no) => {
            req.onsuccess = () => ok(req.result);
            req.onerror = () => no(req.error);
          });
        const db = await done(indexedDB.open("HoloVault"));
        const store = db.transaction(table, "readwrite").objectStore(table);
        const cur = (await done(store.get(row.id))) || {};
        // Half an emoji cannot travel through the test driver, so it is made here.
        if (row.name) row.name = row.name.replace("<half>", String.fromCharCode(0xd83d));
        await done(store.put({ ...cur, ...row }));
        db.close();
      },
      [table, row],
    );
  const named = async (name) =>
    (await stored()).items.filter((i) => i.name === name);
  // Runs an action and returns the questions asked, answering each the same way.
  const asked = async (answer, action) => {
    const seen = [];
    const on = (d) => {
      seen.push(d.message());
      return answer ? d.accept() : d.dismiss();
    };
    p.on("dialog", on);
    const result = await action();
    p.off("dialog", on);
    return { seen, result };
  };
  const ASK = ["Discard unsaved changes?"];
  const gone = () => p.locator(".sheet").waitFor({ state: "detached" });
  const openItem = async (name) => {
    await p.locator(".grid").getByRole("button", { name }).first().click();
    await field("Name").waitFor();
  };
  const androidBack = () => p.evaluate(() => window.closeVaultSheet());

  await plant("cards", {
    id: "test-undated",
    localId: "1",
    name: "Undated mover",
    set: "Test",
    pricing: { cardmarket: { avg7: 900, avg30: 1 } },
  });
  const plainItem = {
    category: "Other",
    ref: "",
    detail: "",
    auth: "Accepted",
    condition: "Unknown",
    sales: [],
    notes: "",
    manual: 20,
    photoIds: [],
  };
  await plant("items", {
    ...plainItem,
    id: "half",
    name: "Half <half> emoji",
    created: Date.now() + 1000,
  });
  await p.reload();
  await p.locator(".quotes").getByText("Undated mover").waitFor();
  await p.getByText("Date unavailable").waitFor();

  await click("Collection");
  await openItem(/^Half/);
  await field("Wear, tests, missing parts or concerns").fill("still opens");
  await click("Save item");
  await gone();
  const half = (await stored()).items.find((i) => i.id === "half");
  assert.deepEqual([half.notes, half.v], ["still opens", 1]);

  // An untouched item closes without a question, by every route.
  for (const route of [
    () => field("Close").click(),
    () => p.keyboard.press("Escape"),
    androidBack,
  ]) {
    await openItem(/^Half/);
    const { seen } = await asked(true, async () => {
      await route();
      await gone();
    });
    assert.deepEqual(seen, []);
  }
  // With edits, each route asks; refusing keeps the sheet and the edits.
  const notes = field("Wear, tests, missing parts or concerns");
  for (const route of [
    () => field("Close").click(),
    () => p.keyboard.press("Escape"),
    androidBack,
  ]) {
    await openItem(/^Half/);
    await notes.fill("unsaved");
    const kept = await asked(false, route);
    assert.deepEqual(kept.seen, ASK);
    if (route === androidBack) assert.equal(kept.result, true);
    assert.equal(await p.locator(".shade.closing").count(), 0);
    assert.equal(await notes.inputValue(), "unsaved");
    const left = await asked(true, async () => {
      const handled = await route();
      await gone();
      return handled;
    });
    assert.deepEqual(left.seen, ASK);
    if (route === androidBack) assert.equal(left.result, true);
  }
  // Typing something and putting it back is not a change; a photo is.
  await openItem(/^Half/);
  await notes.fill("x");
  await notes.fill("still opens");
  await field("Paid (AUD)").fill("5");
  await field("Paid (AUD)").fill("");
  assert.deepEqual((await asked(false, closeSheet)).seen, []);
  await openItem(/^Half/);
  await p
    .locator(".sheet input[type=file]")
    .setInputFiles("public/cards/sv03.5-173.webp");
  await p.locator(".sheet .strip img").waitFor();
  assert.deepEqual((await asked(false, androidBack)).seen, ASK);
  const saving = await asked(true, async () => {
    await click("Save item");
    await gone();
  });
  assert.deepEqual(saving.seen, []);

  // The stored item changes while its editor is open.
  await openItem(/^Half/);
  await field("Name").fill("Mine");
  await plant("items", { id: "half", name: "Theirs", v: 9 });
  await click("Save item");
  await alertBox.filter({ hasText: "changed while you were editing" }).waitFor();
  await toast.waitFor({ state: "detached" });
  // Both choices are on screen without scrolling.
  for (const name of ["Save mine as a copy", "Discard my edits"]) {
    const box = await button(name).boundingBox();
    assert(box.y > 0 && box.y + box.height <= 844, name + " is off screen");
  }
  await capture("clash");
  assert.equal(await field("Name").inputValue(), "Mine");
  assert.equal((await named("Theirs")).length, 1);
  assert.equal((await named("Mine")).length, 0);
  await button("Save mine as a copy").click();
  await gone();
  const [copy] = await named("Mine (copy)");
  const [theirs] = await named("Theirs");
  assert.equal(copy.auth, "Needs review");
  assert.notEqual(copy.id, theirs.id);
  assert.deepEqual([theirs.v, theirs.auth], [9, "Accepted"]);
  const shotOf = async (i) =>
    (await stored()).photos
      .filter((r) => r[1] === i.id)
      .map((r) => [r[0], r[3]]);
  const [mineShot, theirShot] = [await shotOf(copy), await shotOf(theirs)];
  assert.equal(mineShot.length, 1);
  assert.equal(mineShot[0][1], theirShot[0][1]);
  assert.notEqual(mineShot[0][0], theirShot[0][0]);
  await click("Review");
  await p.locator(".grid").getByRole("button", { name: "Mine (copy)" }).waitFor();
  await p.locator(".tabs").getByText("All", { exact: true }).click();

  // Deleted while open, and the edits dropped.
  await openItem("Theirs");
  await notes.fill("too late");
  await p.evaluate(
    () =>
      new Promise((ok) => {
        indexedDB.open("HoloVault").onsuccess = (e) => {
          const tx = e.target.result.transaction("items", "readwrite");
          tx.objectStore("items").delete("half");
          tx.oncomplete = () => (e.target.result.close(), ok());
        };
      }),
  );
  await click("Save item");
  await alertBox.filter({ hasText: "deleted while you were editing" }).waitFor();
  const dropped = await asked(true, async () => {
    await button("Discard my edits").click();
    await gone();
  });
  assert.deepEqual(dropped.seen, []);
  assert.equal((await stored()).items.filter((i) => i.id === "half").length, 0);

  // ---- Editor: races between the owner, slow work and other writers ----
  const CARD = "public/cards/sv03.5-173.webp";
  const picker = p.locator(".sheet input[type=file]").first();
  const strip = p.locator(".sheet .strip img.thumb");
  const saveButton = button("Save item");
  const said = (text) => toast.filter({ hasText: text }).waitFor();
  const item = async (id) => (await stored()).items.find((i) => i.id === id);
  const until = async (test, what) => {
    for (let n = 0; n < 100; n++) {
      if (await test()) return;
      await p.waitForTimeout(50);
    }
    assert.fail("never happened: " + what);
  };
  const photosShown = (n) =>
    until(async () => (await strip.count()) === n, n + " photos shown");
  const dropRow = (table, id) =>
    p.evaluate(
      ([table, id]) =>
        new Promise((ok) => {
          indexedDB.open("HoloVault").onsuccess = (e) => {
            const tx = e.target.result.transaction(table, "readwrite");
            tx.objectStore(table).delete(id);
            tx.oncomplete = () => (e.target.result.close(), ok());
          };
        }),
      [table, id],
    );
  // gate: "wait" or "fail" applies to image decoding from the first moment.
  const reloadTo = async (gate) => {
    if (gate) await p.evaluate((g) => sessionStorage.setItem("gate", g), gate);
    await p.reload();
    await p.evaluate(() => sessionStorage.removeItem("gate"));
    await click("Collection");
  };

  for (const [n, id] of ["race", "other"].entries())
    await plant("items", {
      ...plainItem,
      id,
      name: "Racer " + id,
      created: Date.now() + 5000 + n,
    });
  await reloadTo();

  // An untouched photo list is not rewritten, even with a row missing.
  await openItem("Racer race");
  await picker.setInputFiles([CARD, CARD, CARD]);
  await photosShown(3);
  await saveButton.click();
  await gone();
  const three = (await item("race")).photoIds;
  assert.equal(three.length, 3);
  await dropRow("photos", three[1]);
  await openItem("Racer race");
  await photosShown(2);
  await notes.fill("fields only");
  await saveButton.click();
  await gone();
  assert.deepEqual((await item("race")).photoIds, three);
  assert.equal((await item("race")).notes, "fields only");

  // A copy says how many photos it could not include: one row is missing and
  // one has no image yet.
  await plant("photos", { id: three[0], blob: null });
  await openItem("Racer race");
  await photosShown(1);
  await notes.fill("mine");
  await plant("items", { id: "race", v: 20 });
  await saveButton.click();
  await button("Save mine as a copy").click();
  await said("Saved as a copy to review · 2 photos not on this phone left out");
  await gone();
  const [short] = await named("Racer race (copy)");
  assert.equal(short.photoIds.length, 1);

  // Inline 0.2 photos. If they cannot be moved they are shown read-only.
  const inlinePhotos = await p.evaluate(() =>
    ["#a33", "#3a3"].map((colour) => {
      const c = document.createElement("canvas");
      c.width = c.height = 40;
      const g = c.getContext("2d");
      g.fillStyle = colour;
      g.fillRect(0, 0, 40, 40);
      return c.toDataURL("image/jpeg");
    }),
  );
  const { photoIds: _none, ...oldLayout } = plainItem;
  await plant("items", {
    ...oldLayout,
    id: "inline",
    name: "Racer inline",
    created: Date.now() + 9000,
    photos: inlinePhotos,
  });
  await reloadTo("fail");
  await openItem("Racer inline");
  await p.getByText("Photos cannot be changed for this item at the moment").waitFor();
  assert.equal(await strip.count(), 2);
  assert(await picker.isDisabled());
  assert(await p.locator(".sheet .strip button").first().isDisabled());
  await notes.fill("locked edit");
  await saveButton.click();
  await gone();
  const locked = await item("inline");
  assert.deepEqual([locked.photos, locked.notes], [inlinePhotos, "locked edit"]);
  assert(!("photoIds" in locked));
  // While the move runs the fields work and the photos wait.
  await reloadTo("wait");
  await openItem("Racer inline");
  await p.getByText("Preparing photos", { exact: true }).waitFor();
  assert(await picker.isDisabled());
  assert.equal(await strip.count(), 0);
  await notes.fill("typed meanwhile");
  await p.evaluate(() => window.openGate());
  await photosShown(2);
  assert.equal(await p.getByText("Preparing photos", { exact: true }).count(), 0);
  assert.equal(await notes.inputValue(), "typed meanwhile");
  const removal = await asked(true, () =>
    p.locator(".sheet .strip button").first().click(),
  );
  assert.deepEqual(removal.seen, ["Remove this photo?"]);
  await saveButton.click();
  await gone();
  const moved = await item("inline");
  assert(!("photos" in moved));
  assert.deepEqual([moved.photoIds.length, moved.notes], [1, "typed meanwhile"]);

  // A delete is refused if the item is no longer the version on screen.
  const deleteIt = () => asked(true, () => button("Delete").click());
  await openItem("Racer other");
  await notes.fill("my edit");
  await plant("items", { id: "other", name: "Racer other B", v: 5 });
  await deleteIt();
  await alertBox.filter({ hasText: "changed while it was open" }).waitFor();
  assert.equal((await item("other")).name, "Racer other B");
  await button("Cancel").click();
  await saveButton.waitFor();
  assert.equal(await notes.inputValue(), "my edit");
  await deleteIt();
  await button("Show the current version").click();
  await until(
    async () => (await field("Name").inputValue()) === "Racer other B",
    "the current version",
  );
  assert.equal(await notes.inputValue(), "");
  assert.equal(await alertBox.count(), 0);
  // Gone altogether: said plainly, and the editor closes.
  const other = await item("other");
  await dropRow("items", "other");
  await deleteIt();
  await alertBox.filter({ hasText: "already deleted" }).waitFor();
  await button("Show the current version").click();
  await said("no longer in your vault");
  await gone();
  await plant("items", other);
  await reloadTo();
  // The version on screen can be deleted.
  await openItem("Racer other B");
  await deleteIt();
  await gone();
  assert.equal(await item("other"), undefined);

  // Overlapping selections both land, a removal stays, six is the limit.
  await openItem("Racer inline");
  await photosShown(1);
  const [first] = (await item("inline")).photoIds;
  await p.evaluate(() => window.gate("wait"));
  await picker.setInputFiles([CARD, CARD, CARD]);
  await picker.setInputFiles([CARD, CARD]);
  await asked(true, () => p.locator(".sheet .strip button").first().click());
  assert.equal(await strip.count(), 0);
  assert(await button("Adding photos").isDisabled());
  assert.deepEqual((await asked(false, androidBack)).seen, ASK);
  await p.evaluate(() => window.openGate());
  await saveButton.waitFor();
  assert.equal(await strip.count(), 5);
  await p.evaluate(() => window.gate("wait"));
  await picker.setInputFiles([CARD, CARD]);
  await picker.setInputFiles([CARD, CARD]);
  await p.evaluate(() => window.openGate());
  await saveButton.waitFor();
  assert.equal(await strip.count(), 6);
  await saveButton.click();
  await gone();
  const six = (await item("inline")).photoIds;
  assert.equal(new Set(six).size, 6);
  assert(!six.includes(first), "a removed photo came back");

  // Frozen while saving. The write waits on a lock held by the test.
  await openItem("Racer inline");
  await photosShown(6);
  await notes.fill("slow save");
  await p.evaluate(() => window.lock("outbox"));
  await saveButton.click();
  assert(await button("Saving").isDisabled());
  for (const control of [field("Name"), notes, picker, button("Delete")])
    assert(await control.isDisabled());
  // Closed meanwhile, and another editor opened and edited.
  await asked(true, closeSheet);
  await openItem(/^Racer race(?! \(copy\))/);
  await notes.fill("second sheet");
  await p.evaluate(() => window.unlock());
  await said("Saved to vault");
  await p.waitForTimeout(300);
  assert.equal(await notes.inputValue(), "second sheet");
  assert.equal(await p.locator(".shade.closing").count(), 0);
  assert.equal((await item("inline")).notes, "slow save");
  assert.deepEqual((await asked(false, androidBack)).seen, ASK);
  // A failed save gives everything back.
  await p.evaluate(() => (window.failPut = "items"));
  await saveButton.click();
  await said("Save failed");
  assert.equal(await notes.inputValue(), "second sheet");
  assert(await notes.isEnabled());
  assert.notEqual((await item("race")).notes, "second sheet");

  // A sale typed but not added: refused if invalid, saved if valid.
  const amount = p.getByPlaceholder("AUD including postage");
  const saleDate = p.locator(".sheet input[type=date]");
  const day = await saleDate.inputValue();
  await p.locator(".sheet summary").click();
  const blocked = async () => {
    await toast.waitFor({ state: "detached" });
    await saveButton.click();
    await said("Finish or clear the sale");
    assert.equal(await p.locator(".sheet").count(), 1);
    assert.notEqual((await item("race")).notes, "second sheet");
  };
  await amount.fill("-5");
  await blocked();
  await amount.fill("");
  await amount.pressSequentially("-");
  await blocked();
  await amount.fill("12.5");
  await saleDate.fill("2999-01-01");
  await blocked();
  await saleDate.fill(day);
  await saveButton.click();
  await gone();
  const sold = await item("race");
  assert.deepEqual(sold.sales, [{ date: day, amount: 12.5 }]);
  assert.equal(sold.notes, "second sheet");
  await openItem(/^Racer race(?! \(copy\))/);
  await p.locator(".sheet summary").click();
  await amount.fill("99");
  await amount.fill("");
  await saveButton.click();
  await gone();
  assert.equal((await item("race")).sales.length, 1);

  // Results that arrive late do not replace what the owner opened since.
  const pending = new Map();
  const reply = (r, body) =>
    r.fulfill({ json: body, headers: { "access-control-allow-origin": "*" } });
  const late = (id) => ({ id, localId: "1", name: "Late " + id, set: { name: "Late set" } });
  await p.route("https://api.tcgdex.net/**", (r) => {
    const id = new URL(r.request().url()).pathname.split("/cards/")[1];
    if (!id)
      return reply(r, ["zz-1", "zz-2", "zz-3"].map((x) => ({ ...late(x), set: undefined })));
    if (!id.startsWith("zz-")) return r.abort();
    pending.set(id, () => reply(r, late(id)));
  });
  const cardStored = (id) =>
    p.evaluate(
      (id) =>
        new Promise((ok) => {
          indexedDB.open("HoloVault").onsuccess = (e) => {
            const db = e.target.result;
            db.transaction("cards").objectStore("cards").get(id).onsuccess = (g) => {
              db.close();
              ok(!!g.target.result);
            };
          };
        }),
      id,
    );
  const openLate = async (id) => {
    await click("Market");
    await field("Search").fill("Late");
    await button("Find").click();
    await click("Late " + id);
    await until(() => pending.has(id), "the card request");
  };
  const arrive = async (id) => {
    await pending.get(id)();
    await until(() => cardStored(id), "the card");
    await p.waitForTimeout(250);
  };
  await openLate("zz-1");
  await click("Scan");
  await click("Enter manually");
  await field("Name").fill("Precious");
  await arrive("zz-1");
  assert.equal(await field("Name").inputValue(), "Precious");
  await asked(true, closeSheet);
  await openLate("zz-2");
  await click("Home");
  await arrive("zz-2");
  assert.equal(await p.locator(".sheet").count(), 0);
  // Nothing opened since: the guide still appears.
  await openLate("zz-3");
  await arrive("zz-3");
  await p.getByRole("heading", { name: "Late zz-3" }).waitFor();
  await closeSheet();
  // Photos still being processed in Scan when the owner starts typing.
  await p.evaluate(() => window.gate("wait"));
  await click("Scan");
  await picker.setInputFiles(CARD);
  await p.getByText("Processing…").waitFor();
  await click("Enter manually");
  await field("Name").fill("Typed first");
  await p.evaluate(() => window.openGate());
  await p.waitForTimeout(600);
  assert.equal(await field("Name").inputValue(), "Typed first");
  assert.equal(await strip.count(), 0);
  await asked(true, closeSheet);

  // What an export error says about the file. A stand-in for Android.
  await p.evaluate(() => {
    const { port1 } = new MessageChannel();
    port1.postMessage = (text) => {
      const [, head] = /^(export:[0-9a-f]+:)begin/.exec(text) || [];
      if (window.unsure && text.startsWith("export:"))
        throw Object.assign(new Error("no answer"), { code: "unconfirmed", left: true });
      if (head) setTimeout(() => port1.onmessage({ data: head + "error:io:left" }));
    };
    window.dispatchEvent(new MessageEvent("message", { data: "vault", ports: [port1] }));
  });
  await field("Settings").click();
  await button("Export encrypted backup").click();
  await field("Passphrase").fill(PASS);
  await field("Repeat passphrase").fill(PASS);
  await button("Create backup").click();
  await alertBox
    .filter({ hasText: "No backup was saved. An incomplete file may remain" })
    .waitFor();
  assert.match(await alertBox.innerText(), /Delete it/);
  await p.evaluate(() => (window.unsure = true));
  await button("Create backup").click();
  await alertBox.filter({ hasText: "could not be confirmed" }).waitFor();
  const unsure = await alertBox.innerText();
  assert.match(unsure, /do not rely on it\. Export again/);
  assert.doesNotMatch(unsure, /delete|No backup was saved/i);
  await closeSheet();
  console.log("editor tests passed");

  // ---- First start after the update from 0.2: 150 items, full-size photos ----
  const heavy = await chromium.launch({
    channel: "chrome",
    headless: true,
    args: ["--enable-precise-memory-info"],
  });
  try {
    const ctx = await heavy.newContext({ viewport: { width: 390, height: 844 } });
    const u = await ctx.newPage();
    u.setDefaultTimeout(20000);
    u.on("pageerror", console.error);
    await u.route("https://**", (r) => r.abort());
    const root = server.resolvedUrls.local[0];
    await u.route("**/blank.html", (r) =>
      r.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await u.route("**/synth.js", async (r) =>
      r.fulfill({ contentType: "text/javascript", body: await readFile("test/synth.js", "utf8") }),
    );
    // Vault as 0.2 left it, and what each item must hold afterwards.
    const makeOld = (items) =>
      u.evaluate(async (items) => {
        await new Promise((ok, no) => {
          const req = indexedDB.open("HoloVault", 10);
          req.onupgradeneeded = () => {
            for (const t of ["items", "cards", "watch", "alerts", "meta", "history"])
              req.result.createObjectStore(t, { keyPath: "id" });
          };
          req.onsuccess = () => (req.result.close(), ok());
          req.onerror = () => no(req.error);
        });
        const synth = await import("/synth.js");
        await synth.writeV1(synth.planVault({ items, seed: 11 }), { seed: 11 });
      }, items);
    // Photo hashes per item in order, one row at a time, whichever layout.
    const survey = () =>
      u.evaluate(async () => {
        const done = (req) =>
          new Promise((ok, no) => {
            req.onsuccess = () => ok(req.result);
            req.onerror = () => no(req.error);
          });
        const db = await done(indexedDB.open("HoloVault"));
        const get = (t, k) => done(db.transaction(t).objectStore(t).get(k));
        const hash = async (b) =>
          [...new Uint8Array(await crypto.subtle.digest("SHA-256", b))].join();
        const out = { inline: 0, photos: 0, chars: 0, items: {} };
        for (const id of await done(db.transaction("items").objectStore("items").getAllKeys())) {
          const it = await get("items", id);
          const list = [];
          if (it.photos) out.inline++;
          for (const u of it.photos || []) {
            out.chars += u.length;
            const raw = atob(u.slice(u.indexOf(",") + 1));
            list.push(await hash(Uint8Array.from(raw, (c) => c.charCodeAt(0))));
          }
          if (!it.photos)
            for (const k of it.photoIds)
              list.push(await hash(await (await get("photos", k)).blob.arrayBuffer()));
          out.photos += list.length;
          out.items[id] = list;
        }
        db.close();
        return out;
      });
    await u.goto(root + "blank.html");
    await makeOld(150);
    const before = await survey();
    assert.equal(before.inline, 150);

    // Records what each start shows, reads and uses, from its first moment.
    await u.addInitScript(() => {
      const seen = (window.start = { peak: 0, texts: [], nav: 0, scans: 0 });
      const sample = () => {
        seen.peak = Math.max(seen.peak, performance.memory.usedJSHeapSize);
      };
      setInterval(sample, 20);
      new MutationObserver(() => {
        sample();
        const nav = document.querySelector("nav");
        if (nav && !seen.nav) seen.nav = performance.now();
        const text = document.querySelector("[role=status]")?.textContent;
        if (!text || seen.texts.at(-1)?.text === text) return;
        seen.texts.push({ text, nav: !!nav });
      }).observe(document, { subtree: true, childList: true, characterData: true });
      const open = IDBObjectStore.prototype.openCursor;
      IDBObjectStore.prototype.openCursor = function (...args) {
        if (this.name === "items" && !document.querySelector("nav")) seen.scans++;
        return open.apply(this, args);
      };
    });
    const at = (n) =>
      u.waitForFunction(
        (n) => +/^Moving photos: (\d+) of 150 items$/.exec(
          document.querySelector("[role=status]")?.textContent,
        )?.[1] >= n,
        n,
      );
    await u.goto(root);
    await u.getByText("Preparing your collection").waitFor();
    await at(5);
    assert.equal(await u.locator("nav").count(), 0);
    await u.screenshot({ path: "/private/tmp/holo-preparing.png" });
    await at(20);
    let peak = await u.evaluate(() => window.start.peak);
    // Interrupted: the next start carries on from there.
    await u.reload();
    await at(20);
    assert.equal(await u.locator("nav").count(), 0);
    await u.locator("nav").waitFor({ timeout: 120000 });
    // Past the mount, so the interface's own first queries are counted too.
    await u.locator(".strip img").first().waitFor();
    await u.waitForTimeout(1500);
    const first = await u.evaluate(() => window.start);
    peak = Math.max(peak, first.peak) / 1048576;
    const moving = first.texts.filter((t) => /^Moving photos/.test(t.text));
    assert(moving.length > 20, "progress was not shown: " + moving.length);
    assert(moving.every((t) => !t.nav), "the app was behind the preparing state");
    const from = +/\d+/.exec(moving[0].text)[0];
    assert(from >= 20, "started over at " + from);
    assert(first.scans > 0, "the scan probe saw nothing");
    const after = await survey();
    assert.equal(after.inline, 0);
    assert.deepEqual(after.items, before.items);
    console.log(
      "upgrade: " + before.photos + " photos, " +
        Math.round(before.chars / 1048576) + " MB inline, peak JS heap " +
        peak.toFixed(1) + " MB",
    );
    assert(peak < 250, "peak heap " + peak);

    // The next start neither shows the state nor looks through the items.
    await u.reload();
    await u.locator("nav").waitFor();
    const second = await u.evaluate(() => window.start);
    assert.equal(second.scans, 0);
    assert(!second.texts.some((t) => /photos/i.test(t.text)));
    assert.equal(await u.getByText("Preparing your collection").count(), 0);
    await ctx.close();

    // An item that cannot be moved does not keep the owner out, ever.
    const ctx2 = await heavy.newContext();
    const s = await ctx2.newPage();
    await s.route("https://**", (r) => r.abort());
    await s.goto(root);
    await s.locator("nav").waitFor();
    await s.evaluate(
      () =>
        new Promise((ok) => {
          indexedDB.open("HoloVault").onsuccess = (e) => {
            const tx = e.target.result.transaction(["items", "syncstate"], "readwrite");
            tx.objectStore("syncstate").clear();
            tx.objectStore("items").put({
              id: "broken", name: "Broken photo", category: "Other", ref: "", detail: "",
              auth: "Unchecked", condition: "Unknown", sales: [], notes: "", created: 1,
              photos: ["data:image/jpeg;base64,AAAA"],
            });
            tx.oncomplete = () => (e.target.result.close(), ok());
          };
        }),
    );
    for (let n = 0; n < 2; n++) {
      await s.reload();
      await s.locator("nav").waitFor();
      await s.locator(".strip").getByText("Broken photo").waitFor();
    }
    await ctx2.close();
  } finally {
    await heavy.close();
  }
  console.log("upgrade tests passed");
  await click("Home");
  await p.setViewportSize({ width: 360, height: 780 });
  await p.getByLabel("Settings").click();
  const sync = p.locator("h2", { hasText: "Cloud sync" });
  if (cloudBuild) await p.getByRole("button", { name: "Set up cloud sync" }).waitFor();
  else
    // One sentence, then straight on to the next heading.
    assert.deepEqual(
      await sync.evaluate((h) => [
        h.nextElementSibling.textContent,
        h.nextElementSibling.nextElementSibling.tagName,
      ]),
      ["Cloud sync is not set up in this build.", "H2"],
    );
  await click("Reduce motion");
  await p.reload();
  await click("Alerts");
  assert.equal(await p.evaluate(() => document.getAnimations().length), 0);
  assert.deepEqual(cloudCalls, []);
  console.log("UI tests passed" + (cloudBuild ? " (cloud configured in this build)" : ""));
} finally {
  await browser.close();
  await server.close();
  await rm(temp, { recursive: true, force: true });
}
