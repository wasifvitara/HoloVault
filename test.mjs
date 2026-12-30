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
  await click("Pocket 1");
  await click("Read text");
  await p.locator("textarea").waitFor({ timeout: 30000 });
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
          await r.blob.arrayBuffer(),
        );
        photos.push([
          r.id,
          r.item,
          r.blob.size,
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
  // Records every progress bar that appears, however briefly.
  await p.evaluate(() => {
    window.progressSeen = [];
    new MutationObserver(() => {
      const el = document.querySelector('.meter[role="progressbar"]');
      if (el)
        window.progressSeen.push([
          el.getAttribute("aria-label"),
          el.getAttribute("aria-valuemin"),
          el.getAttribute("aria-valuenow"),
          el.getAttribute("aria-valuemax"),
        ]);
    }).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
    });
  });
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
  await button("Replace my vault").click();
  await toast.filter({ hasText: "Restored" }).waitFor();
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
  console.log("editor tests passed");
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
