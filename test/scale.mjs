// Memory, time and scrolling with a large vault. Takes a while, so it is not
// part of npm test.   npm run test:scale   (ITEMS=200 for a quick look)
import { chromium } from "playwright";
import { createServer } from "vite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PORT = 4189;
const base = "http://127.0.0.1:" + PORT;
const PASS = "four unrelated words here";
const ITEMS = +process.env.ITEMS || 1000;
const mb = (n) => (n / 1048576).toFixed(1) + " MB";
const sec = (ms) => (ms / 1000).toFixed(1) + " s";
const step = (text) => console.log("  " + text);

const server = await createServer({
  server: { host: "127.0.0.1", port: PORT, strictPort: true },
  logLevel: "error",
});
let ctx, profile;
try {
  await server.listen();
  // A real on-disk profile. Incognito contexts keep IndexedDB in memory.
  profile = await mkdtemp(join(tmpdir(), "holovault-scale-"));
  ctx = await chromium.launchPersistentContext(profile, {
    channel: "chrome",
    headless: true,
    viewport: { width: 390, height: 844 },
    args: ["--enable-precise-memory-info", "--js-flags=--expose-gc"],
  });
  await ctx.route("https://**", (r) => r.abort());
  const p = ctx.pages()[0] || (await ctx.newPage());
  p.on("pageerror", (e) =>
    console.log("  page error:", String(e).slice(0, 300)),
  );
  const call = (name, ...args) =>
    p.evaluate(
      async ({ name, args }) => (await import("/test/vault.js"))[name](...args),
      { name, args },
    );
  await p.goto(base + "/test/harness.html");
  // The dev server may reload the page once while it caches dependencies.
  for (let i = 0; ; i++)
    try {
      await call("snapshot", "warm");
      break;
    } catch (e) {
      if (i > 4) throw e;
      await new Promise((r) => setTimeout(r, 800));
    }

  let t = Date.now();
  const made = await call("seedVault", { items: ITEMS, seed: 1 });
  const seeded = Date.now() - t;
  step(
    "seeded " +
      made.items +
      " items, " +
      made.photos +
      " photos in " +
      sec(seeded),
  );
  const digest = await call("stableDigest");

  const exp = await call("measured", "exportTo", "full", PASS);
  if (!exp.result.ok)
    throw Error("export failed: " + exp.result.code + " " + exp.result.message);
  step("exported " + mb(exp.result.bytes) + " in " + sec(exp.ms));

  await call("wipe");
  const res = await call("measured", "restoreFrom", "full", PASS);
  if (!res.result.ok)
    throw Error(
      "restore failed at " +
        res.result.at +
        ": " +
        res.result.code +
        " " +
        res.result.message,
    );
  step("restored in " + sec(res.ms));
  const equal = (await call("stableDigest")) === digest;

  // The real app on the restored vault. It rebuilds thumbnails on first start.
  t = Date.now();
  await p.goto(base + "/");
  await p
    .locator("h1")
    .filter({ hasText: /[1-9]/ })
    .waitFor({ timeout: 60000 });
  const loaded = Date.now() - t;
  await p.evaluate(async () => (await import("/test/vault.js")).tend());
  const upkeep = Date.now() - t;
  await p.waitForTimeout(1500);
  const heap = await call("settledHeap");
  step(
    "app open in " + sec(loaded) + ", thumbnails rebuilt after " + sec(upkeep),
  );

  const grid = await p.evaluate(async () => {
    const { db } = await import("/test/vault.js");
    const want = (await db.items.toArray()).filter((i) => !i.sold).length;
    const frame = () => new Promise(requestAnimationFrame);
    const start = performance.now();
    [...document.querySelectorAll("nav button")]
      .find((b) => b.textContent.trim() === "Collection")
      .click();
    while (document.querySelectorAll(".grid > button").length < want) {
      if (performance.now() - start > 60000) throw Error("grid never rendered");
      await frame();
    }
    // The next frame starts only after the one holding the grid was painted.
    await frame();
    await frame();
    return { tiles: want, ms: performance.now() - start };
  });
  await p.waitForTimeout(500);

  const scroll = await p.evaluate(async () => {
    const frame = () => new Promise(requestAnimationFrame);
    const gaps = [];
    const start = await frame();
    let last = start;
    for (;;) {
      const now = await frame();
      gaps.push(now - last);
      last = now;
      const k = Math.min(1, (now - start) / 3000);
      window.scrollTo(
        0,
        k * (document.documentElement.scrollHeight - innerHeight),
      );
      if (k === 1) break;
    }
    gaps.push((await frame()) - last);
    gaps.sort((a, b) => a - b);
    const at = (q) =>
      gaps[Math.min(gaps.length - 1, Math.floor(q * gaps.length))];
    return {
      frames: gaps.length,
      median: at(0.5),
      p95: at(0.95),
      worst: gaps.at(-1),
      slow: gaps.filter((g) => g > 50).length,
      bottom:
        Math.round(scrollY + innerHeight) >=
        document.documentElement.scrollHeight - 2,
      height: document.documentElement.scrollHeight,
    };
  });

  const M = 1048576;
  const checks = {
    export: exp.growth < 200 * M,
    restore: res.growth < 250 * M,
    app: heap < 150 * M,
    digest: equal,
    scroll: scroll.bottom,
  };
  const verdict = (ok) => (ok ? "pass" : "FAIL");
  const ms = (n) => n.toFixed(1) + " ms";
  // 0.2 figures: same machine and generator, 1,000 items and 1,258 photos.
  const rows = [
    ["", "this build", "0.2", "limit", ""],
    ["items / photos", made.items + " / " + made.photos, "1000 / 1258", "", ""],
    ["seed time", sec(seeded), "", "", ""],
    ["export file", mb(exp.result.bytes), "432 MB plaintext", "", ""],
    ["export time", sec(exp.ms), "", "", ""],
    [
      "export heap growth",
      mb(exp.growth),
      "1.73 GB peak heap",
      "< 200 MB",
      verdict(checks.export),
    ],
    ["restore time", sec(res.ms), "", "", ""],
    [
      "restore heap growth",
      mb(res.growth),
      "",
      "< 250 MB",
      verdict(checks.restore),
    ],
    [
      "restored digest",
      equal ? "equal" : "DIFFERENT",
      "",
      "equal",
      verdict(checks.digest),
    ],
    [
      "app heap after load",
      mb(heap),
      "437 MB idle",
      "< 150 MB",
      verdict(checks.app),
    ],
    ["thumbnail rebuild", sec(upkeep), "", "", ""],
    ["grid render", ms(grid.ms) + " (" + grid.tiles + ")", "", "", ""],
    [
      "scroll median / p95",
      ms(scroll.median) + " / " + ms(scroll.p95),
      "",
      "",
      "",
    ],
    ["scroll frames > 50 ms", scroll.slow + " of " + scroll.frames, "", "", ""],
    ["scroll worst frame", ms(scroll.worst), "", "", ""],
    [
      "scroll reached end",
      scroll.height + " px",
      "",
      "yes",
      verdict(checks.scroll),
    ],
    ["heap sampling", exp.samples + " / " + res.samples, "", "", ""],
    ["longest sample gap", ms(exp.gap) + " / " + ms(res.gap), "", "", ""],
  ];
  const wide = rows[0].map((_, c) => Math.max(...rows.map((r) => r[c].length)));
  console.log();
  for (const r of rows)
    console.log(
      r
        .map((v, c) => v.padEnd(wide[c]))
        .join("  ")
        .trimEnd(),
    );
  const failed = Object.keys(checks).filter((k) => !checks[k]);
  console.log(
    failed.length
      ? "\nscale test FAILED: " + failed.join(", ")
      : "\nscale test passed",
  );
  if (failed.length) process.exitCode = 1;
} finally {
  await ctx?.close();
  await server.close();
  if (profile) await rm(profile, { recursive: true, force: true });
}
