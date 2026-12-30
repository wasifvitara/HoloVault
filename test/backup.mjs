// Backup and restore tests against a real browser database.
// Runs the source modules through the Vite dev server in headless Chrome.
//   node test/backup.mjs            run everything
//   WRITE_GOLDEN=1 node test/...    also (re)write the format-2 golden fixture
import { chromium } from "playwright";
import { createServer } from "vite";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const PORT = 4189;
const base = "http://127.0.0.1:" + PORT;
const PASS = "four unrelated words here";
const FAST = { iterations: 100000 };
const GOLDEN = "test/fixtures/v2-golden.hvault";
const GOLDEN_PASS = "golden fixture passphrase";

const server = await createServer({
  server: { host: "127.0.0.1", port: PORT, strictPort: true },
  logLevel: "error",
});
await server.listen();
const browser = await chromium.launch({ channel: "chrome", headless: true });
let passed = 0;
const ok = (name) => {
  passed++;
  console.log("  ok", name);
};

// A fresh browser profile, so every case starts with an empty database.
async function vault(run) {
  const ctx = await browser.newContext();
  const p = await ctx.newPage();
  p.on("pageerror", (e) => console.log("  page error:", String(e).slice(0, 300)));
  await p.goto(base + "/test/harness.html");
  const call = (name, ...args) =>
    p.evaluate(
      async ({ name, args }) => (await import("/test/vault.js"))[name](...args),
      { name, args },
    );
  try {
    await run({ p, ctx, call });
  } finally {
    await ctx.close();
  }
}
async function unchanged(call, before, label) {
  const now = await call("snapshot", "now");
  if (now.digest !== before.digest)
    assert.fail(label + ": vault changed · " + (await call("diff", "before", "now")).join(" | "));
  assert.equal(now.side, before.side, label + ": thumbnails or sync tables changed");
  assert.equal(now.staged, 0, label + ": staged rows left behind");
}

try {
  // Warm the dev server's dependency cache before timing-sensitive cases.
  await vault(async ({ call }) => {
    for (let i = 0; ; i++)
      try {
        await call("snapshot", "warm");
        break;
      } catch (e) {
        if (i > 4) throw e;
        await new Promise((r) => setTimeout(r, 800));
      }
  });

  console.log("round trip");
  await vault(async ({ call }) => {
    const made = await call("seedVault", { items: 150, seed: 1 });
    assert.equal(made.items, 150);
    assert(made.photos >= 100, "need 100+ photos, got " + made.photos);
    const before = await call("snapshot", "before");
    assert.equal(before.items, 150);
    assert.equal(before.photos, made.photos);
    const exp = await call("exportTo", "full", PASS);
    assert(exp.ok, "export failed: " + exp.code + " " + exp.message);
    assert.equal(exp.counts.items, 150);
    assert.equal(exp.counts.photos, made.photos);
    assert.equal(exp.missing + exp.damaged, 0);
    ok("export " + made.items + " items, " + made.photos + " photos, " + (exp.bytes / 1048576).toFixed(1) + " MB");
    assert.deepEqual(
      await call("containsText", "full", ["Voltmouse", "Synthetic Set", "Light whitening", "photoIds", "manifest", "JFIF\u0000\u0001"]),
      [],
    );
    ok("exported file has no readable names, notes, field names or JPEG markers");

    // Restore over a different, non-empty vault: it must be replaced, not merged.
    await call("wipe");
    await call("seedVault", { items: 20, seed: 7, size: "small" });
    const other = await call("snapshot", "other");
    assert.notEqual(other.digest, before.digest);
    const res = await call("restoreFrom", "full", PASS);
    assert(res.ok, "restore failed at " + res.at + ": " + res.code + " " + res.message);
    assert.equal(res.summary.kind, "hvb");
    assert.equal(res.summary.counts.items, 150);
    const after = await call("snapshot", "after");
    if (after.digest !== before.digest)
      assert.fail("round trip differs · " + (await call("diff", "before", "after")).join(" | "));
    assert.equal(after.staged, 0);
    ok("restored vault identical: item ids, fields, photo bytes and order, valuations, watch rules, alerts, history");
    assert.equal(after.total, before.total);
    ok("portfolio total unchanged: A$" + after.total);

    assert.equal(after.thumbs, 0, "thumbnails are derived and not in the backup");
    await call("tend");
    const tended = await call("snapshot", "tended");
    assert.equal(tended.digest, before.digest, "upkeep must not change vault content");
    assert(tended.thumbs > 0 && tended.thumbs <= 150);
    ok("thumbnails rebuilt after restore for " + tended.thumbs + " items with photos");
  });

  console.log("damaged, wrong and foreign files leave the vault alone");
  await vault(async ({ call }) => {
    await call("seedVault", { items: 30, seed: 3 });
    const exp = await call("exportTo", "good", PASS, FAST);
    assert(exp.ok);
    const size = exp.bytes;
    assert(size > 8 * 262160, "need several frames, got " + size + " bytes");
    // The vault that must survive is a different one from the backup's.
    await call("wipe");
    await call("seedVault", { items: 12, seed: 9, size: "small" });
    await call("seedSide");
    const before = await call("snapshot", "before");

    const wrong = await call("restoreFrom", "good", "not the passphrase");
    assert.deepEqual([wrong.ok, wrong.at, wrong.code], [false, "stage", "passphrase"]);
    await unchanged(call, before, "wrong passphrase");
    ok("wrong passphrase");

    const cases = [
      ["flip in header salt", { flip: 14 }, ["passphrase"]],
      ["flip in first frame", { flip: 100 }, ["passphrase"]],
      ["flip mid-file", { flip: Math.floor(size / 2) }, ["corrupt"]],
      ["flip in last byte", { flip: -1 }, ["corrupt"]],
      ["cut in half", { keep: Math.floor(size / 2) }, ["corrupt"]],
      ["cut at a frame boundary", { keep: 40 + 3 * 262160 }, ["corrupt"]],
      ["one byte short", { keep: -1 }, ["corrupt"]],
      ["header only", { keep: 40 }, ["corrupt"]],
      ["extra bytes appended", { pad: 32 }, ["corrupt"]],
      ["empty file", { keep: 0 }, ["not-backup"]],
      ["newer format marker", { flip: 4 }, ["newer", "not-backup"]],
    ];
    for (const [label, how, codes] of cases) {
      await call("damage", "good", "bad", how);
      const r = await call("restoreFrom", "bad", PASS);
      assert.equal(r.ok, false, label + " was accepted");
      assert(codes.includes(r.code), label + ": got " + r.code);
      await unchanged(call, before, label);
    }
    ok(cases.length + " damaged variants rejected");

    const text = (s) => Array.from(new TextEncoder().encode(s));
    const foreign = [
      ["random bytes", Array.from({ length: 5000 }, (_, i) => (i * 73 + 11) & 255), "not-backup"],
      ["plain text", text("this is not a backup"), "not-backup"],
      ["empty JSON object", text("{}"), "invalid"],
      ["JSON with no items", text('{"version":1}'), "invalid"],
      ["JSON from a newer version", text('{"version":2,"items":[]}'), "newer"],
      ["cut-off JSON", text('{"version":1,"items":[{"id":"a"'), "corrupt"],
      ["item with a negative cost", text('{"version":1,"items":[{"id":"a","name":"x","cost":-5,"photos":[]}]}'), "invalid"],
      ["item with a non-JPEG photo", text('{"version":1,"items":[{"id":"a","name":"x","photos":["data:image/png;base64,iVBORw0KGgo="]}]}'), "invalid"],
      ["item with a script-like id", text('{"version":1,"items":[{"id":"<img onerror=x>","name":"x","photos":[]}]}'), "invalid"],
      ["item id with a dot", text('{"version":1,"items":[{"id":"a.1","name":"x","photos":[]}]}'), "invalid"],
      ["item id with a colon", text('{"version":1,"items":[{"id":"a:1","name":"x","photos":[]}]}'), "invalid"],
      ["conflict copy of an id with a dot", text('{"version":1,"items":[{"id":"a","name":"x","photos":[],"conflictOf":"a.1"}]}'), "invalid"],
      ["two items sharing an id", text('{"version":1,"items":[{"id":"a","name":"x","photos":[]},{"id":"a","name":"y","photos":[]}]}'), "invalid"],
      ["older item that also lists stored photo ids", text('{"version":1,"items":[{"id":"a","name":"x","photos":[],"photoIds":["p1"]}]}'), "invalid"],
      ["exchange rates with an impossible date", text('{"version":1,"items":[],"meta":[{"id":"rates","date":"2026-02-29","rates":{"EUR":0.6,"USD":0.7}}]}'), "invalid"],
      ["unknown settings row", text('{"version":1,"items":[],"meta":[{"id":"surprise","x":1}]}'), "invalid"],
    ];
    for (const [label, bytes, code] of foreign) {
      await call("setFile", "bad", bytes);
      const r = await call("restoreFrom", "bad", PASS);
      assert.deepEqual([r.ok, r.code], [false, code], label + ": got " + r.code);
      await unchanged(call, before, label);
    }
    ok(foreign.length + " foreign or invalid files rejected");

    console.log("cancellation");
    const cancelled = await call("restoreFrom", "good", PASS, { cancelAfter: 3 });
    assert.deepEqual([cancelled.ok, cancelled.at, cancelled.code], [false, "stage", "cancelled"]);
    await unchanged(call, before, "cancelled restore");
    ok("restore cancelled part-way through checking");
    const stopped = await call("exportTo", "partial", PASS, { ...FAST, cancelAfter: 4 });
    assert.deepEqual([stopped.ok, stopped.code, stopped.aborted], [false, "cancelled", 1]);
    await unchanged(call, before, "cancelled export");
    ok("export cancelled part-way and its destination told to discard");

    console.log("failure during the swap");
    const broke = await call("restoreFrom", "good", PASS, { failSwapAt: 3 });
    assert.deepEqual([broke.ok, broke.at], [false, "swap"]);
    await unchanged(call, before, "failed swap");
    ok("swap that fails on its third batch rolls back completely");

    // The same backup still restores afterwards.
    const fine = await call("restoreFrom", "good", PASS);
    assert(fine.ok, "restore after failures: " + fine.code);
    const restored = await call("snapshot", "restored");
    assert.equal(restored.items, 30);
    ok("the untouched backup then restores normally");
  });

  console.log("authentic files with bad content");
  await vault(async ({ p, call }) => {
    await call("seedVault", { items: 10, seed: 13, size: "small" });
    await call("seedSide");
    const before = await call("snapshot", "before");
    const cases = [
      ["endCounts", "row counts differ"],
      [["schema", -1.5], "manifest"],
      [["schema", -1], "manifest"],
      [["schema", 1], "manifest"],
      [["schema", 2.5], "manifest"],
      [["schema", 3.5], "manifest"],
      [["schema", "2"], "manifest"],
      [["schema", 3], "", "newer"],
      ["inlinePhotos", "items.photos"],
      ["sharedPhotoId", "photos repeats an id"],
      ["missingPhoto", "item photos missing"],
      ["photoOrder", "photo out of order"],
      ["afterEnd", "data after the end marker"],
      ["photoLength", "photo does not match"],
      ["photoHash", "photo does not match"],
      ["notJpeg", "photo does not match"],
      ["zeroSale", "items.sales.0.amount"],
      ["saleDate", "items.sales.0.date"],
      ["historyDate", "history.id"],
      ["manyHistory", "too many rows in history"],
      ...["x.1", "x:1"].flatMap((v) => [
        [["itemId", v], "items.id"],
        [["photoId", v], "items.photoIds.0"],
        [["photoRecordId", v], "photo.id"],
        [["photoRecordItem", v], "photo.item"],
        [["conflictOf", v], "items.conflictOf"],
      ]),
    ];
    for (const [change, reason, code = "invalid"] of cases) {
      const label = String(change);
      await call("forge", "forged", PASS, change);
      const r = await call("restoreFrom", "forged", PASS);
      assert.deepEqual([r.ok, r.at, r.code], [false, "stage", code], label + ": " + JSON.stringify(r));
      assert(r.message.includes(reason), label + " refused for another reason: " + r.message);
      await unchanged(call, before, label);
    }
    ok(cases.length + " correctly encrypted files with bad content rejected, each for its own reason");

    await call("forge", "forged", PASS, "none");
    const good = await call("restoreFrom", "forged", PASS);
    assert(good.ok, "control file: " + JSON.stringify(good));
    assert.deepEqual([good.summary.counts.items, good.summary.counts.photos], [2, 3]);
    ok("the same file without the fault restores");

    const catalogue = () =>
      p.evaluate(async () => {
        const { db } = await import("/test/vault.js");
        return [await db.cards.toCollection().primaryKeys(), await db.watch.toCollection().primaryKeys()];
      });
    const dotted = "sv03.5-173";
    await call("forge", "forged", PASS, ["cardId", dotted]);
    const encrypted = await call("restoreFrom", "forged", PASS);
    assert(encrypted.ok, JSON.stringify(encrypted));
    assert.deepEqual(await catalogue(), [[dotted], [dotted]]);
    await call("wipe");
    const old = { version: 1, items: [], cards: [{ id: dotted, name: "Card", set: "Set" }], watch: [{ id: dotted, target: 1, base: 1 }] };
    await call("setFile", "old", Array.from(Buffer.from(JSON.stringify(old))));
    const legacy = await call("restoreFrom", "old", "");
    assert(legacy.ok, JSON.stringify(legacy));
    assert.deepEqual(await catalogue(), [[dotted], [dotted]]);
    ok("card and watch ids with a dot still restore from both formats");

    // A saved guide whose id is outside the rules, and the watch on it, can be
    // made again and must never block a restore: they are left out and counted.
    const odd = "exu-!";
    await call("wipe");
    await call("forge", "forged", PASS, ["cardId", odd]);
    const spared = await call("restoreFrom", "forged", PASS);
    assert(spared.ok, JSON.stringify(spared));
    assert.equal(spared.summary.left, 2);
    assert.deepEqual(await catalogue(), [[], []]);
    await call("wipe");
    const oldOdd = { version: 1, items: [], cards: [{ id: odd, name: "Card", set: "Set" }], watch: [{ id: odd, target: 1, base: 1 }] };
    await call("setFile", "oldOdd", Array.from(Buffer.from(JSON.stringify(oldOdd))));
    const sparedOld = await call("restoreFrom", "oldOdd", "");
    assert(sparedOld.ok && sparedOld.summary.left === 2, JSON.stringify(sparedOld));
    assert.deepEqual(await catalogue(), [[], []]);
    // And on the way out: a vault holding such rows still exports, without them.
    await p.evaluate(async (id) => {
      const { db } = await import("/test/vault.js");
      await db.cards.put({ id, name: "Card", set: "Set" });
      await db.watch.put({ id, target: 1, base: 1 });
    }, odd);
    const out = await call("exportTo", "spared", PASS, FAST);
    assert(out.ok && out.left === 2 && out.counts.cards === 0 && out.counts.watch === 0, JSON.stringify(out));
    const again = await call("restoreFrom", "spared", PASS);
    assert(again.ok && again.summary.left === 0, JSON.stringify(again));
    ok("an unusable saved guide and its watch are left out of an export and a restore, and counted");

    await call("forge", "forged", PASS, "loneSurrogate");
    assert((await call("restoreFrom", "forged", PASS)).ok);
    const name = await p.evaluate(async () => {
      const { db } = await import("/test/vault.js");
      return encodeURIComponent((await db.items.get("a")).name);
    });
    assert.equal(name, encodeURIComponent("Pika\ufffd chu"));
    ok("a malformed name is restored as valid text");
  });

  console.log("restore sessions");
  await vault(async ({ p, call }) => {
    const empty = await call("exportTo", "empty", PASS, FAST);
    assert(empty.ok && empty.counts.items === 0);
    await call("forge", "good", PASS, "none");
    await call("forge", "bad", PASS, "endCounts");
    await call("seedVault", { items: 10, seed: 14, size: "small" });
    await call("seedSide");
    const before = await call("snapshot", "before");
    const stage = async () => {
      const r = await call("restoreFrom", "good", PASS, { stageOnly: true });
      assert(r.ok && typeof r.summary.session === "string" && r.summary.session);
      return r.summary.session;
    };
    const refused = async (session, label) => {
      const r = await call("commit", session);
      assert.deepEqual([r.ok, r.code], [false, "invalid"], label + ": " + JSON.stringify(r));
      await unchanged(call, before, label);
    };
    const meddle = (how) =>
      p.evaluate(async (how) => {
        const { db } = await import("/test/vault.js");
        const all = await db.staged.toArray();
        const { n, ...row } = all.find((s) => s.t === "history");
        const { n: m, ...marker } = all.find((s) => s.done);
        if (how === "foreign row") await db.staged.add({ ...row, s: "someone-else" });
        if (how === "unlabelled row") await db.staged.add({ t: row.t, row: row.row });
        if (how === "unknown table") await db.staged.add({ ...row, t: "syncstate" });
        if (how === "extra row") await db.staged.add(row);
        if (how === "lost row") await db.staged.delete(n);
        if (how === "lost marker") await db.staged.delete(m);
        if (how === "second marker") await db.staged.add(marker);
      }, how);

    const first = await stage();
    const second = await call("restoreFrom", "bad", PASS);
    assert.deepEqual([second.ok, second.at], [false, "stage"]);
    await refused(first, "session replaced by a failed one");
    ok("a later failed check voids the earlier session");

    const older = await stage();
    assert.notEqual(await stage(), older);
    await refused(older, "superseded session");
    await stage();
    await refused("not-the-session", "wrong session id");
    await stage();
    await refused(undefined, "no session id");
    ok("superseded, wrong and missing session ids refused");

    const ways = ["foreign row", "unlabelled row", "unknown table", "extra row", "lost row", "lost marker", "second marker"];
    for (const how of ways) {
      const session = await stage();
      await meddle(how);
      await refused(session, how);
    }
    ok(ways.length + " kinds of tampered staging refused before anything is cleared");

    const r = await call("restoreFrom", "empty", PASS);
    assert(r.ok, "empty vault: " + JSON.stringify(r));
    const counts = await p.evaluate(async () => {
      const { db } = await import("/test/vault.js");
      const out = {};
      for (const t of ["items", "photos", "thumbs", "cards", "watch", "alerts", "meta", "history", "staged"])
        out[t] = await db[t].count();
      return out;
    });
    assert(Object.values(counts).every((n) => n === 0), JSON.stringify(counts));
    ok("a backup of an empty vault restores to an empty vault");
  });

  console.log("cancelling at the last moment, and size limits");
  await vault(async ({ call }) => {
    await call("seedVault", { items: 30, seed: 3 });
    assert((await call("exportTo", "good", PASS, FAST)).ok);
    await call("wipe");
    await call("seedVault", { items: 8, seed: 15, size: "small" });
    await call("seedSide");
    const before = await call("snapshot", "before");
    await call("setFile", "legacy", Array.from(await readFile("test/fixtures/v1-export.json")));
    await call("setFile", "small", Array.from(Buffer.from('{"version":1,"items":[],"history":[{"id":"2026-12-01","time":1,"total":1}]}')));
    for (const [name, how] of [
      ["good", { cancelAtEnd: true }],
      ["legacy", { cancelAtEnd: true }],
      ["small", { cancelFirst: true }],
    ]) {
      const r = await call("restoreFrom", name, PASS, how);
      assert.deepEqual([r.ok, r.at, r.code, r.aborted], [false, "stage", "cancelled", true], name + ": " + JSON.stringify(r));
      await unchanged(call, before, "late cancel of " + name);
    }
    ok("cancel on the final progress step is honoured for encrypted and older backups");

    await call("forgeLegacyPhoto", "big", 1);
    const over = await call("restoreCountingDecodes", "big");
    assert.deepEqual([over.ok, over.at, over.code], [false, "stage", "invalid"], JSON.stringify(over));
    assert(over.message.includes("items.0.photos.0"), over.message);
    assert.equal(over.decodes, 0, "an oversized photo was decoded before being refused");
    await unchanged(call, before, "oversized legacy photo");
    await call("forgeLegacyPhoto", "big", 0);
    const at = await call("restoreCountingDecodes", "big", { stageOnly: true });
    assert(at.ok, "photo exactly at the limit: " + JSON.stringify(at));
    assert.equal(at.decodes, 1);
    ok("an older photo one byte over the limit is refused without being decoded, one at the limit is read");

    const limit = 400 * 1048576;
    const huge = await call("restoreHugeLegacy", limit + 1);
    assert.deepEqual([huge.ok, huge.code, huge.read], [false, "too-large", false]);
    await unchanged(call, before, "oversized legacy document");
    ok("an older backup over 400 MiB is refused without being read");
  });

  console.log("not enough space");
  let roomy = "";
  await vault(async ({ call }) => {
    await call("seedVault", { items: 14, seed: 3 });
    const exp = await call("exportTo", "good", PASS, FAST);
    assert(exp.ok && exp.bytes > 3 * 1048576, "backup should be several MB");
    roomy = await call("fileBase64", "good");
  });
  await vault(async ({ p, ctx, call }) => {
    // Chrome caches an origin's free space once its database is in use, so the
    // cap has to be in place before this profile touches IndexedDB at all.
    const cdp = await ctx.newCDPSession(p);
    await cdp.send("Storage.overrideQuotaForOrigin", { origin: base, quotaSize: 3 * 1048576 });
    await call("seedVault", { items: 12, seed: 9, size: "small" });
    const before = await call("snapshot", "before");
    const bytes = await call("setFileBase64", "good", roomy);

    // 1. The preflight sees too little room and refuses before reading the file.
    await p.evaluate(() => {
      navigator.storage.estimate = async () => ({ quota: 3145728, usage: 1048576 });
    });
    const refused = await call("restoreFrom", "good", PASS);
    assert.deepEqual([refused.ok, refused.at, refused.code], [false, "stage", "space"]);
    await unchanged(call, before, "preflight");
    ok("refused up front when the estimate shows too little room");

    // 2. The estimate is wrong (reports plenty) and storage really runs out.
    await p.evaluate(() => {
      navigator.storage.estimate = async () => ({ quota: 1e12, usage: 0 });
    });
    const full = await call("restoreFrom", "good", PASS);
    assert.deepEqual([full.ok, full.code], [false, "space"], "got " + full.at + " " + full.code + " " + full.message);
    await unchanged(call, before, "quota exceeded");
    ok("a " + (bytes / 1048576).toFixed(1) + " MB restore into a 3 MB allowance fails at the " + full.at + " step and leaves the vault intact");
  });

  console.log("export refuses what it could not restore");
  await vault(async ({ p, call }) => {
    await call("seedVault", { items: 6, seed: 4, size: "small" });
    await p.evaluate(async () => {
      const { db } = await import("/test/vault.js");
      await db.items.put({ id: "9-9-9-9", name: "Broken Charizard", category: "Pokémon", ref: "", detail: "", auth: "Accepted", condition: "Unknown", sales: [], notes: "", created: 1, manual: Infinity, photoIds: [] });
    });
    const r = await call("exportTo", "x", PASS, FAST);
    assert.deepEqual([r.ok, r.code, r.aborted], [false, "invalid", 1]);
    assert(r.message.includes("Broken Charizard") && r.message.includes("manual"), r.message);
    ok("an unreadable value stops the export and names the item and field");

    await p.evaluate(async () => {
      const { db } = await import("/test/vault.js");
      await db.items.delete("9-9-9-9");
      const it = (await db.items.toArray()).find((x) => x.photoIds.length);
      await db.photos.update(it.photoIds[0], { blob: null });
    });
    const partial = await call("exportTo", "y", PASS, FAST);
    assert(partial.ok && partial.missing === 1, JSON.stringify(partial));
    ok("a photo that is not on this device is left out and counted");
  });

  console.log("export repairs photo links");
  await vault(async ({ p, call }) => {
    await call("seedVault", { items: 12, seed: 4, size: "small" });
    const [a, b, mixed] = await p.evaluate(async () => {
      const { db } = await import("/test/vault.js");
      const [a, b, mixed] = (await db.items.toArray()).filter((x) => x.photoIds.length);
      await db.items.update(b.id, { photoIds: [a.photoIds[0]] });
      // Half-way through the photo move: the inline copy is the one to keep.
      const url = "data:image/jpeg;base64," + btoa("\xff\xd8\xff\xe0inline copy");
      await db.items.update(mixed.id, { photos: [url] });
      return [a.id, b.id, mixed.id];
    });
    const read = () =>
      p.evaluate(async () => {
        const { db } = await import("/test/vault.js");
        const { sha256hex } = await import("/src/hvb.js");
        const out = {};
        for (const it of await db.items.toArray()) {
          const rows = await db.photos.bulkGet(it.photoIds);
          out[it.id] = { ids: it.photoIds, inline: "photos" in it, owners: rows.map((r) => r?.item), hashes: [] };
          for (const r of rows)
            out[it.id].hashes.push(r && (await sha256hex(new Uint8Array(await r.blob.arrayBuffer()))));
        }
        return out;
      });
    const was = await read();
    const exp = await call("exportTo", "x", PASS, FAST);
    assert(exp.ok, JSON.stringify(exp));
    assert.deepEqual([exp.repaired, exp.missing, exp.damaged], [1, 0, 0]);
    const r = await call("restoreFrom", "x", PASS);
    assert(r.ok, JSON.stringify(r));
    const now = await read();
    assert.equal(now[b].ids.length, 1);
    assert.notEqual(now[a].ids[0], now[b].ids[0]);
    assert.deepEqual([now[a].owners[0], now[b].owners[0]], [a, b]);
    assert.deepEqual([now[a].hashes, now[b].hashes], [was[a].hashes, [was[a].hashes[0]]]);
    ok("a photo shared by two items is exported once for each and both restore");
    assert.equal(now[mixed].inline, false);
    const inline = createHash("sha256").update(Buffer.from("\xff\xd8\xff\xe0inline copy", "latin1")).digest("hex");
    assert.deepEqual(now[mixed].hashes, [inline]);
    ok("an item part-way through the photo move is exported from its inline copy");
  });

  console.log("0.2 JSON export");
  await vault(async ({ call }) => {
    const json = await readFile("test/fixtures/v1-export.json");
    await call("seedVault", { items: 5, seed: 5, size: "small" });
    await call("setFile", "legacy", Array.from(json));
    const expected = await call("expectLegacy", json.toString("utf8"));
    const r = await call("restoreFrom", "legacy", "");
    assert(r.ok, "legacy restore: " + r.at + " " + r.code + " " + r.message);
    assert.equal(r.summary.kind, "json");
    assert.deepEqual(await call("actualLegacy"), expected);
    const n = Object.keys(expected.items).length;
    ok("real 0.2 export restores: " + n + " items, " + r.summary.counts.photos + " photos, all tables equal");
    await call("tend");
    assert((await call("snapshot", "after")).thumbs > 0);
    ok("thumbnails built for restored 0.2 items");
  });

  console.log("upgrade from the 0.2 database");
  // Build the 0.2 layout by hand (six stores, photos inline), then let the
  // current code open it.
  const makeV1 = (p, items) =>
    p.evaluate(async (items) => {
      await new Promise((ok, no) => {
        const req = indexedDB.open("HoloVault", 10);
        req.onupgradeneeded = () => {
          for (const t of ["items", "cards", "watch", "alerts", "meta", "history"])
            req.result.createObjectStore(t, { keyPath: "id" });
        };
        req.onsuccess = () => (req.result.close(), ok());
        req.onerror = () => no(req.error);
      });
      const synth = await import("/test/synth.js");
      const { sha256hex } = await import("/src/hvb.js");
      const plan = synth.planVault({ items, seed: 11 });
      await synth.writeV1(plan, { seed: 11 });
      // What every item must still hold afterwards.
      const db = await new Promise((ok) => {
        const r = indexedDB.open("HoloVault");
        r.onsuccess = () => ok(r.result);
      });
      const rows = await new Promise((ok) => {
        const r = db.transaction("items").objectStore("items").getAll();
        r.onsuccess = () => ok(r.result);
      });
      db.close();
      const expected = {};
      for (const it of rows) {
        const { photos, ...fields } = it;
        const hashes = [];
        for (const u of photos) {
          const raw = atob(u.slice(u.indexOf(",") + 1));
          hashes.push(await sha256hex(Uint8Array.from(raw, (c) => c.charCodeAt(0))));
        }
        expected[it.id] = { fields, hashes };
      }
      return expected;
    }, items);
  const readMoved = (p) =>
    p.evaluate(async () => {
      const { db } = await import("/test/vault.js");
      const { sha256hex } = await import("/src/hvb.js");
      const out = { items: {}, inline: 0, version: db.verno };
      for (const it of await db.items.toArray()) {
        const { photoIds, photos, ...fields } = it;
        if (photos) out.inline++;
        const hashes = [];
        for (const row of await db.photos.bulkGet(photoIds || []))
          hashes.push(row ? await sha256hex(new Uint8Array(await row.blob.arrayBuffer())) : null);
        out.items[it.id] = { fields, hashes, moved: Array.isArray(photoIds) };
      }
      out.thumbs = await db.thumbs.count();
      out.photos = await db.photos.count();
      out.small = {};
      for (const t of ["cards", "watch", "alerts", "meta", "history"]) out.small[t] = await db[t].count();
      return out;
    });
  const checkMoved = (got, expected) => {
    assert.equal(got.version, 4);
    assert.equal(got.inline, 0, "inline photos left behind");
    assert.deepEqual(Object.keys(got.items).sort(), Object.keys(expected).sort());
    let photos = 0,
      withPhotos = 0;
    for (const id of Object.keys(expected)) {
      assert(got.items[id].moved, id + " not moved");
      assert.deepEqual(got.items[id].fields, expected[id].fields, id + " fields changed");
      assert.deepEqual(got.items[id].hashes, expected[id].hashes, id + " photos changed");
      photos += expected[id].hashes.length;
      if (expected[id].hashes.length) withPhotos++;
    }
    assert.equal(got.photos, photos);
    assert.equal(got.thumbs, withPhotos);
    assert.deepEqual(got.small, { cards: 40, watch: 12, alerts: 20, meta: 2, history: 400 });
    return { photos, withPhotos };
  };
  await vault(async ({ p, call }) => {
    const expected = await makeV1(p, 40);
    const first = await readMoved(p);
    // The schema version: 2 added photo storage and sync, 3 the local scan stores, 4 live scans.
    assert.equal(first.version, 4);
    assert.equal(first.inline, Object.keys(expected).length, "opening the database must not move anything by itself");
    assert.equal(first.photos, 0);
    ok("0.2 database opens under the new schema with every row in place");
    const done = await call("tend");
    assert.equal(done.failed, 0);
    const { photos, withPhotos } = checkMoved(await readMoved(p), expected);
    ok("photo move: " + photos + " photos byte-identical and in order, " + withPhotos + " thumbnails, fields untouched");
    const again = await call("tend");
    assert.equal(again.failed, 0);
    checkMoved(await readMoved(p), expected);
    ok("running upkeep again changes nothing");
  });
  await vault(async ({ p, call }) => {
    const expected = await makeV1(p, 40);
    // Start the move, then kill the page part-way, twice.
    for (const stopAt of [5, 17]) {
      await p.evaluate(
        (stopAt) =>
          new Promise(async (ok) => {
            const { tend } = await import("/test/vault.js");
            tend(({ done }) => done >= stopAt && ok());
          }),
        stopAt,
      );
      await p.reload();
    }
    const mid = await readMoved(p);
    assert(mid.inline > 0 && mid.inline < 40, "expected a partly moved vault, inline=" + mid.inline);
    for (const id of Object.keys(expected))
      assert.deepEqual(mid.items[id].fields, expected[id].fields, id + " fields changed mid-move");
    const done = await call("tend");
    assert.equal(done.failed, 0);
    checkMoved(await readMoved(p), expected);
    ok("photo move interrupted twice (" + (40 - mid.inline) + " of 40 done at the second kill) and completed with nothing lost");
  });

  console.log("leftovers from an interrupted restore");
  await vault(async ({ p, call }) => {
    await call("seedVault", { items: 8, seed: 6, size: "small" });
    assert((await call("exportTo", "good", PASS, FAST)).ok);
    const staged = await call("restoreFrom", "good", PASS, { stageOnly: true });
    assert(staged.ok);
    const before = await call("snapshot", "before");
    assert(before.staged > 0);
    // Opening the app clears anything a killed restore left staged.
    await p.goto(base + "/");
    await p.locator("h1").waitFor();
    await p.waitForFunction(async () => {
      const { db } = await import("/test/vault.js");
      return (await db.staged.count()) === 0;
    });
    const after = await call("snapshot", "after");
    assert.deepEqual([after.items, after.photos, after.staged], [8, before.photos, 0]);
    ok("app start clears staged rows and keeps the vault");
  });

  console.log("format 2 golden file");
  await vault(async ({ call }) => {
    const stable = () => call("stableDigest");
    if (process.env.WRITE_GOLDEN) {
      await call("seedVault", { items: 8, seed: 42, size: "small" });
      const exp = await call("exportTo", "golden", GOLDEN_PASS);
      assert(exp.ok);
      await writeFile(GOLDEN, Buffer.from(await call("fileBytes", "golden")));
      await writeFile(
        GOLDEN + ".json",
        JSON.stringify({ digest: await stable(), counts: exp.counts, passphrase: GOLDEN_PASS, note: "Synthetic data. Regenerate only when adding a new format." }, null, 2) + "\n",
      );
      console.log("  wrote", GOLDEN);
      await call("wipe");
    }
    const want = JSON.parse(await readFile(GOLDEN + ".json", "utf8"));
    await call("setFile", "golden", Array.from(await readFile(GOLDEN)));
    const r = await call("restoreFrom", "golden", want.passphrase);
    assert(r.ok, "golden restore: " + r.at + " " + r.code + " " + r.message);
    assert.deepEqual(r.summary.counts, want.counts);
    assert.equal(await stable(), want.digest);
    ok("committed format-2 backup still restores to the recorded content");
  });

  console.log("backup tests passed:", passed);
} finally {
  await browser.close();
  await server.close();
}
