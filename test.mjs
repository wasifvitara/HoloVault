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
  await p.screenshot({ path: "/private/tmp/holo-home.png" });
  await click("Scan");
  await click("Enter manually");
  await p.getByLabel("Name", { exact: true }).fill("Pixel test");
  await p.getByLabel("Authenticity").selectOption("Accepted");
  await p.getByLabel("My value (AUD)").fill("45");
  await click("Save item");
  await p.locator("h1").filter({ hasText: "45.00" }).waitFor();
  await p.reload();
  await p.locator("h1").filter({ hasText: "45.00" }).waitFor();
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
  console.log("UI tests passed");
} finally {
  await browser.close();
  await server.close();
}
