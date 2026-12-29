import { chromium } from "playwright";
import { preview } from "vite";
import assert from "node:assert/strict";
const server = await preview({ preview: { host: "127.0.0.1", port: 4188 } });
const browser = await chromium.launch({ channel: "chrome", headless: true });
try {
  const p = await browser.newPage({ viewport: { width: 390, height: 844 } });
  p.setDefaultTimeout(5500);
  p.on("pageerror", console.error);
  p.on("console", (m) => {
    if (m.type() === "error") console.log(m.text().slice(0, 150));
  });
  await p.route("https://**", (r) => r.abort());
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
  await p.getByLabel("Settings").click();
  await click("Reduce motion");
  await p.reload();
  await click("Alerts");
  assert.equal(await p.evaluate(() => document.getAnimations().length), 0);
  console.log("UI tests passed");
} finally {
  await browser.close();
  await server.close();
}
