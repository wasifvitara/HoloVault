// Storage layer tests: revisions, stale saves, the photo move and the outbox.
// Runs the source modules through the Vite dev server in headless Chrome.
import { chromium } from "playwright";
import { createServer } from "vite";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToString } from "react-dom/server";

const PORT = 4187;
const server = await createServer({
  server: { host: "127.0.0.1", port: PORT, strictPort: true },
  logLevel: "error",
});
await server.listen();
const browser = await chromium.launch({ channel: "chrome", headless: true });
let passed = 0;

// Runs `run` in a fresh browser profile. It receives the page module.
async function check(name, run, verify) {
  const ctx = await browser.newContext();
  try {
    const p = await ctx.newPage();
    p.on("pageerror", (e) => console.log("  page error:", String(e).slice(0, 300)));
    await p.goto("http://127.0.0.1:" + PORT + "/test/harness.html");
    const got = await p.evaluate(
      "import('/test/storage-page.js').then(" + run.toString() + ")",
    );
    await verify(got);
  } finally {
    await ctx.close();
  }
  if (name) {
    passed++;
    console.log("  ok", name);
  }
}

try {
  // The first import may make the dev server rebundle dependencies and reload.
  for (let i = 0; ; i++)
    try {
      await check("", (t) => t.dump(), () => {});
      break;
    } catch (e) {
      if (i > 4) throw e;
      await new Promise((r) => setTimeout(r, 800));
    }

  console.log("revisions and stale saves");
  await check(
    "a save raises v by one, creation and upkeep do not",
    async (t) => {
      const { saveItem, photosOf, tend } = t.media;
      const v = async (id) => (await t.db.items.get(id)).v;
      const out = [];
      await t.add("a", 1);
      out.push(await v("a"));
      for (let n = 0; n < 2; n++) {
        const it = await t.db.items.get("a");
        await saveItem({ ...it, notes: "n" + n }, n ? null : await photosOf(it));
        out.push(await v("a"));
      }
      await t.db.thumbs.clear();
      await tend();
      out.push(await v("a"), await t.db.thumbs.count());
      // An 0.2 item keeps whatever revision it had through the whole move.
      await t.addOld("old", 2, { v: 7 });
      await t.addOld("older", 1);
      await tend();
      out.push((await t.shots("old")).inline, await v("old"), await v("older"));
      return out;
    },
    (got) => assert.deepEqual(got, [undefined, 1, 2, 2, 1, false, 7, undefined]),
  );
  await check(
    "changed, deleted and already-exists are refused and write nothing",
    async (t) => {
      const { saveItem, photosOf } = t.media;
      await t.sync(true);
      const out = [];
      const attempt = async (...args) => {
        const before = JSON.stringify(await t.dump());
        const said = await t.outcome(saveItem(...args));
        out.push(said, JSON.stringify(await t.dump()) === before);
      };
      for (const id of ["a", "b"]) await t.add(id, 2);
      const a = await t.db.items.get("a"),
        b = await t.db.items.get("b");
      const pa = await photosOf(a),
        pb = await photosOf(b);
      await saveItem({ ...a, name: "Newer" }, pa.slice(1));
      await t.data.removeItem("b");
      await attempt({ ...a, name: "Stale" }, pa);
      await attempt({ ...a, name: "Stale" }, null);
      await attempt({ ...b, name: "Ghost" }, pb);
      await attempt({ ...b, name: "Ghost" }, null);
      await attempt(t.base("a"), await t.pics(1), { from: "new" });
      // writeItem and a batch give the same answer; a batch is all or nothing.
      const before = JSON.stringify(await t.dump());
      out.push(
        await t.outcome(t.data.writeItem(a, null, undefined, { from: 0 })),
        await t.outcome(
          t.data.writeItems([
            { row: t.base("fresh"), rows: [], from: "new" },
            { row: t.base("a"), rows: [], from: "new" },
          ]),
        ),
        JSON.stringify(await t.dump()) === before,
      );
      return out;
    },
    (got) =>
      assert.deepEqual(got, [
        "StaleItemError changed a", true,
        "StaleItemError changed a", true,
        "StaleItemError deleted b", true,
        "StaleItemError deleted b", true,
        "StaleItemError exists a", true,
        "StaleItemError changed a",
        "StaleItemError exists a",
        true,
      ]),
  );
  await check(
    "a fields-only save keeps the photo list and layout stored now",
    async (t) => {
      const { saveItem, moveInline, confirmMove } = t.media;
      const want = await t.add("a", 3);
      const seen = await t.db.items.get("a");
      // The stored list changes without a revision, so only the layout differs.
      await t.db.items.update("a", { photoIds: [...seen.photoIds].reverse() });
      await saveItem({ ...seen, notes: "edited" }, null);
      const a = await t.shots("a");
      // The same across the photo move: opened inline, saved after it.
      const old = await t.addOld("old", 2);
      const inline = await t.db.items.get("old");
      await moveInline("old");
      await confirmMove("old");
      await saveItem({ ...inline, notes: "edited" }, null);
      const b = await t.shots("old");
      const notes = (await t.db.items.toArray()).map((i) => i.notes);
      return { want, a, old, b, notes };
    },
    ({ want, a, old, b, notes }) => {
      assert.deepEqual(a, { inline: false, v: 1, listed: want.reverse(), owned: 3 });
      assert.deepEqual(b, { inline: false, v: 1, listed: old, owned: 2 });
      assert.deepEqual(notes, ["edited", "edited"]);
    },
  );
  await check(
    "a copy has its own photo rows, the same images, and never counts",
    async (t) => {
      const want = await t.add("a", 2, { manual: 10 });
      const it = await t.db.items.get("a");
      const pics = await t.media.photosOf(it);
      await t.data.removeItem("a");
      const { id } = await t.media.saveCopy({ ...it, name: "Mine" }, pics);
      const copy = await t.db.items.get(id);
      const reused = copy.photoIds.some((x) => it.photoIds.includes(x));
      return { want, copy, reused, shots: await t.shots(id), value: t.data.value(copy) };
    },
    ({ want, copy, reused, shots, value }) => {
      assert.deepEqual([copy.name, copy.auth, value], ["Mine (copy)", "Needs review", null]);
      assert.equal(reused, false);
      assert.deepEqual([shots.listed, shots.owned], [want, 2]);
    },
  );

  await check(
    "a copy leaves out photos this phone does not hold and counts them",
    async (t) => {
      const want = await t.add("a", 3);
      const it = await t.db.items.get("a");
      await t.db.photos.update(it.photoIds[0], { blob: null });
      const out = [];
      const given = await t.media.saveCopy(it, await t.media.photosOf(it));
      out.push(given.left, await t.shots(given.id));
      // Not loaded by the caller, and one row missing altogether.
      await t.db.photos.delete(it.photoIds[1]);
      const read = await t.media.saveCopy(it, null);
      out.push(read.left, await t.shots(read.id));
      // An inline item's copy keeps the inline originals until upkeep.
      await t.addMoving("old", 2);
      const old = await t.db.items.get("old");
      await t.data.removeItem("old");
      const copy = await t.media.saveCopy(old, null);
      const row = await t.db.items.get(copy.id);
      out.push(copy.left, "photoIds" in row, row.photos.join() === old.photos.join());
      out.push((await t.media.photosOf(await t.media.finishMove(copy.id))).length);
      return { want, out };
    },
    ({ want, out }) =>
      assert.deepEqual(out, [
        1, { inline: false, v: undefined, listed: want.slice(1), owned: 2 },
        2, { inline: false, v: undefined, listed: want.slice(2), owned: 1 },
        0, false, true, 2,
      ]),
  );
  await check(
    "a fields-only save keeps references without a row or an image",
    async (t) => {
      await t.add("a", 3);
      const it = await t.db.items.get("a");
      await t.db.photos.delete(it.photoIds[0]);
      await t.db.photos.update(it.photoIds[1], { blob: null });
      await t.media.saveItem({ ...it, notes: "x" }, null);
      const now = await t.db.items.get("a");
      // Between steps A and B both layouts and the rows stay as they are.
      await t.addMoving("old", 2);
      const before = await t.dump();
      const old = await t.db.items.get("old");
      await t.media.saveItem({ ...old, notes: "x" }, null);
      const after = await t.dump();
      const kept = await t.db.items.get("old");
      return [
        now.photoIds.join() === it.photoIds.join(),
        kept.photoIds.join() === old.photoIds.join() && kept.photos.join() === old.photos.join(),
        JSON.stringify(before.photos) === JSON.stringify(after.photos),
      ];
    },
    (got) => assert.deepEqual(got, [true, true, true]),
  );
  await check(
    "a photo list for an item with inline photos is refused",
    async (t) => {
      const { saveItem, photosOf } = t.media;
      await t.sync(true);
      await t.addOld("old", 2);
      await t.addMoving("mid", 2);
      const out = [];
      for (const id of ["old", "mid"]) {
        const it = await t.db.items.get(id);
        const list = await photosOf(it);
        const { photos, ...stripped } = it;
        const before = JSON.stringify(await t.dump());
        for (const row of [it, stripped])
          out.push(await t.outcome(saveItem({ ...row, notes: "x" }, list)));
        out.push(JSON.stringify(await t.dump()) === before);
      }
      return out;
    },
    (got) =>
      assert.deepEqual(got, [
        "PhotoListError inline old", "PhotoListError inline old", true,
        "PhotoListError inline mid", "PhotoListError inline mid", true,
      ]),
  );
  await check(
    "a delete states its revision and is refused when that has moved on",
    async (t) => {
      await t.sync(true);
      await t.add("a", 2);
      const it = await t.db.items.get("a");
      await t.media.saveItem({ ...it, notes: "newer" }, null);
      const out = [];
      const attempt = async (id, from) => {
        const before = JSON.stringify(await t.dump());
        const said = await t.outcome(t.data.removeItem(id, { from }));
        out.push(said, JSON.stringify(await t.dump()) === before);
      };
      await attempt("a", 0);
      await attempt("never", 0);
      await attempt("a", 1);
      const d = await t.dump();
      out.push(d.items.length, d.photos.length);
      return out;
    },
    (got) =>
      assert.deepEqual(got, [
        "StaleItemError changed a", true,
        "StaleItemError deleted never", true,
        "ok", false, 0, 0,
      ]),
  );
  await check(
    "a repeated photo, or one of another item, rolls the whole write back",
    async (t) => {
      const { photoRow, photosOf } = t.media;
      await t.sync(true);
      await t.add("a", 2);
      await t.add("b", 1);
      const a = await t.db.items.get("a"),
        b = await t.db.items.get("b");
      const mine = (await photosOf(a)).map((p) => p.row),
        [theirs] = (await photosOf(b)).map((p) => p.row);
      const taken = await photoRow("a", theirs.id, theirs.blob);
      const [p] = await t.pics(1);
      const fresh = await photoRow("a", p.id, p.blob);
      const out = [];
      const before = JSON.stringify(await t.dump());
      for (const rows of [
        [...mine, mine[0]],
        [fresh, fresh],
        [...mine, taken],
        [...mine, theirs],
        [...mine, { ...fresh, item: "b" }],
      ])
        out.push(
          await t.outcome(
            t.data.writeItems([
              { row: { ...b, notes: "x" }, rows: null },
              { row: a, rows },
            ]),
          ),
        );
      out.push(JSON.stringify(await t.dump()) === before);
      return out;
    },
    (got) =>
      assert.deepEqual(got, [
        "PhotoListError repeated a",
        "PhotoListError repeated a",
        "PhotoListError owned a",
        "PhotoListError owned a",
        "PhotoListError owned a",
        true,
      ]),
  );

  console.log("the photo move");
  await check(
    "only the item's own rows, exactly as listed, confirm a move",
    async (t) => {
      const { confirmMove } = t.media;
      const out = [];
      const run = async (id, spoil, during) => {
        await t.addMoving(id, 2);
        const it = await t.db.items.get(id);
        await spoil?.(it);
        const p = during ? pausedConfirm(t, id, () => during(it)) : confirmMove(id);
        const good = await p;
        const now = await t.db.items.get(id);
        out.push([
          id,
          good,
          now.photos?.join() === it.photos.join() && !("photoIds" in now),
        ]);
      };
      const twin = (id) => async (it) => {
        // Same image under a row that belongs to somebody else.
        await t.db.photos.update(it.photoIds[1], { item: id });
      };
      await run("foreign", twin("someone"));
      await run("extra", async (it) => {
        const r = await t.db.photos.get(it.photoIds[0]);
        await t.db.photos.put({ ...r, id: "extra-row" });
      });
      // The same three faults arriving after the hashes were checked.
      await run("late-foreign", null, twin("someone"));
      await run("late-gone", null, (it) => t.db.photos.delete(it.photoIds[0]));
      await run("late-empty", null, (it) =>
        t.db.photos.update(it.photoIds[0], { blob: null }),
      );
      await t.addMoving("fine", 2);
      out.push(await confirmMove("fine"), (await t.shots("fine")).inline);
      return out;

      // Lands `act` between the hash check and confirmMove's own transaction.
      async function pausedConfirm(t, id, act) {
        const real = t.db.transaction;
        t.db.transaction = async function (...args) {
          t.db.transaction = real;
          await act();
          return real.apply(t.db, args);
        };
        return confirmMove(id);
      }
    },
    (got) =>
      assert.deepEqual(got, [
        ["foreign", false, true],
        ["extra", false, true],
        ["late-foreign", false, true],
        ["late-gone", false, true],
        ["late-empty", false, true],
        true,
        false,
      ]),
  );
  await check(
    "a fields-only save during the check neither blocks nor undoes the move",
    async (t) => {
      const want = await t.addMoving("a", 3);
      const it = await t.db.items.get("a");
      const move = t.media.confirmMove("a");
      await t.media.saveItem({ ...it, notes: "edited" }, null);
      await move;
      return { want, s: await t.shots("a"), notes: (await t.db.items.get("a")).notes };
    },
    ({ want, s, notes }) => {
      assert.deepEqual(s, { inline: false, v: 1, listed: want, owned: 3 });
      assert.equal(notes, "edited");
    },
  );
  await check(
    "between the steps the inline originals win, even with a stored row gone",
    async (t) => {
      const { moveInline, confirmMove, photosOf, saveItem } = t.media;
      const want = await t.addOld("a", 4);
      await moveInline("a");
      const it = await t.db.items.get("a");
      const both = Array.isArray(it.photos) && it.photoIds.length === 4;
      await t.db.photos.delete(it.photoIds[1]);
      // photosOf reads the originals, but a save may not turn them into rows.
      const all = (await t.hashes(await photosOf(it))).join();
      const said = await t.outcome(saveItem({ ...it, notes: "edited" }, await photosOf(it)));
      await saveItem({ ...it, notes: "edited" }, null);
      const back = await confirmMove("a");
      const kept = (await t.db.photos.bulkGet(it.photoIds)).filter(Boolean).length;
      await moveInline("a");
      await confirmMove("a");
      if (back || said !== "PhotoListError inline a" || all !== want.join())
        throw Error([back, said, all].join(" "));
      return { both, want, kept, shots: await t.shots("a") };
    },
    ({ both, want, kept, shots }) => {
      assert(both, "expected both layouts between the steps");
      assert.equal(kept, 0, "step-A rows should be gone");
      assert.deepEqual(shots, { inline: false, v: 1, listed: want, owned: 4 });
    },
  );
  await check(
    "a failed read-back returns the item to its inline originals",
    async (t) => {
      const { moveInline, confirmMove } = t.media;
      const out = [];
      for (const [id, how] of [
        ["swapped", async () => (await t.pics(1))[0].blob],
        ["unreadable", async () => null],
      ]) {
        await t.addOld(id, 2);
        const before = await t.db.items.get(id);
        await moveInline(id);
        const it = await t.db.items.get(id);
        await t.db.photos.update(it.photoIds[1], { blob: await how() });
        const good = await confirmMove(id);
        const same =
          JSON.stringify(await t.db.items.get(id)) === JSON.stringify(before);
        out.push(good, same, (await t.shots(id)).owned);
      }
      out.push(await t.db.thumbs.count());
      // The next pass moves them properly.
      out.push((await t.media.tend()).failed, (await t.shots("swapped")).owned);
      return out;
    },
    (got) => assert.deepEqual(got, [false, true, 0, false, true, 0, 0, 0, 2]),
  );
  await check(
    "deleting or editing items at any moment of a pass loses nothing",
    async (t) => {
      const { tend, saveItem, photosOf, finishMove } = t.media;
      const want = {};
      // Different delays land in different places of the per-item work.
      const N = 24;
      for (let n = 0; n < N; n++) want["i" + n] = await t.addOld("i" + n, 2, { created: N - n });
      let active = true,
        during = 0;
      const pass = tend().then((r) => ((active = false), r));
      const wrong = [];
      for (let n = 1; n < N; n++) {
        const id = "i" + n;
        await new Promise((r) => setTimeout(r, n % 5));
        if (active) during++;
        if (n % 3 === 0) {
          await t.data.removeItem(id);
          delete want[id];
          continue;
        }
        if (n % 3 === 1) {
          // As the editor does: finish the move, then load the photos.
          const it = await finishMove(id);
          const list = await photosOf(it);
          // Removes the first photo.
          await saveItem({ ...it, notes: "edited" }, list.slice(1));
          want[id] = want[id].slice(1);
        } else await saveItem({ ...(await t.db.items.get(id)), notes: "edited" }, null);
      }
      const result = await pass;
      await tend();
      let photos = 0;
      for (const id of Object.keys(want)) {
        const s = await t.shots(id);
        photos += want[id].length;
        const it = await t.db.items.get(id);
        if (
          s.inline ||
          s.owned !== want[id].length ||
          s.listed.join() !== want[id].join() ||
          (id !== "i0" && (it.notes !== "edited" || it.v !== 1))
        )
          wrong.push([id, s, it.notes]);
      }
      const left = (await t.db.items.toCollection().primaryKeys()).sort().join();
      return {
        wrong,
        during,
        failed: result.failed,
        items: left === Object.keys(want).sort().join(),
        orphans: (await t.db.photos.count()) - photos,
        thumbs: (await t.db.thumbs.count()) - Object.keys(want).length,
      };
    },
    (got) => {
      assert(got.during > 5, "too few changes landed during the pass: " + got.during);
      delete got.during;
      assert.deepEqual(got, { wrong: [], failed: 0, items: true, orphans: 0, thumbs: 0 });
    },
  );
  await check(
    "edits and deletes exactly between the two steps are respected",
    async (t) => {
      const { moveInline, confirmMove, saveItem, photosOf } = t.media;
      const want = await t.addOld("edit", 3);
      await t.addOld("gone", 2);
      for (const id of ["edit", "gone"]) await moveInline(id);
      // confirmMove has read the item when the delete lands. A photo edit has to
      // wait for its own item's check.
      const edit = async () => {
        await confirmMove("edit");
        const it = await t.db.items.get("edit");
        await saveItem(it, (await photosOf(it)).slice(1));
      };
      const checks = [edit(), confirmMove("gone")];
      await t.data.removeItem("gone");
      await Promise.all(checks);
      return { want, s: await t.shots("edit"), all: await t.db.photos.count(), n: await t.db.items.count() };
    },
    ({ want, s, all, n }) => {
      assert.deepEqual(s, { inline: false, v: 1, listed: want.slice(1), owned: 2 });
      assert.deepEqual([all, n], [2, 1]);
    },
  );
  await check(
    "tend during a pass runs exactly one more, covering later items",
    async (t) => {
      const { tend } = t.media;
      for (let n = 0; n < 4; n++) await t.addOld("i" + n, 1);
      const totals = [],
        early = [];
      let later;
      const first = await tend(({ done, total }) => {
        if (done !== 1) return;
        totals.push(total);
        later = t.addOld("late", 1).then(() => {
          const track = (p) => done === 1 && p.done === 1 && totals.push(p.total);
          const calls = [tend(track), tend()];
          early.push(calls[0] === calls[1]);
          return Promise.all(calls);
        });
      });
      const [second] = await later;
      const s = await t.shots("late");
      const thumbs = await t.db.thumbs.count();
      const third = await tend();
      return [totals, early, first.items, second.items, s.inline, s.owned, thumbs, third.items];
    },
    (got) => assert.deepEqual(got, [[4, 5], [true], 4, 5, false, 1, 5, 5]),
  );

  console.log("sync outbox");
  await check(
    "nothing is queued unless sync is enabled",
    async (t) => {
      const out = [];
      for (const enabled of [null, false]) {
        if (enabled !== null) await t.sync(enabled);
        const id = "a" + enabled;
        await t.add(id, 2);
        const it = await t.db.items.get(id);
        await t.media.saveItem({ ...it, notes: "x" }, null);
        await t.data.removeItem(id);
        out.push(await t.db.outbox.count());
      }
      return out;
    },
    (got) => assert.deepEqual(got, [0, 0]),
  );
  await check(
    "one entry per changed item and photo",
    async (t) => {
      const { saveItem, photosOf } = t.media;
      const out = [];
      const queued = async (names) => {
        const list = (await t.dump()).outbox.map((s) =>
          s.replace(/^photo (\S+)/, (_, id) => "photo " + (names[id] || "?")),
        );
        await t.db.outbox.clear();
        out.push(list.sort());
      };
      await t.sync(true);
      await t.add("a", 2);
      const it = await t.db.items.get("a");
      const names = { [it.photoIds[0]]: "one", [it.photoIds[1]]: "two" };
      await queued(names);
      await saveItem({ ...it, notes: "x" }, null);
      await queued(names);
      const [three] = await t.pics(1);
      names[three.id] = "three";
      const now = await t.db.items.get("a");
      await saveItem(now, [...(await photosOf(now)).slice(1), three]);
      await queued(names);
      await t.data.removeItem("a");
      await queued(names);
      return out;
    },
    (got) =>
      assert.deepEqual(got, [
        ["item a put", "photo one put", "photo two put"],
        ["item a put"],
        ["item a put", "photo one del", "photo three put"],
        ["item a del", "photo three del", "photo two del"],
      ]),
  );
  await check(
    "a failed transaction rolls back data and outbox together",
    async (t) => {
      const { photoRow } = t.media;
      await t.sync(true);
      await t.add("a", 2);
      await t.db.outbox.clear();
      const before = JSON.stringify(await t.dump());
      const [p] = await t.pics(1);
      const rows = [await photoRow("a", p.id, p.blob)];
      const said = [];
      // The second entry cannot be stored: functions are not cloneable.
      said.push(
        await t.outcome(
          t.data.writeItems([
            { row: t.base("a", { notes: "x" }), rows },
            { row: t.base("b", { notes: () => {} }), rows: [] },
          ]),
        ),
      );
      // The very last step fails: the item's own outbox entry.
      const fail = (_, row) => {
        if (row.kind === "item") throw Error("simulated");
      };
      t.db.outbox.hook("creating", fail);
      said.push(
        await t.outcome(t.data.writeItem(t.base("a", { notes: "x" }), rows)),
        await t.outcome(t.data.removeItem("a")),
      );
      t.db.outbox.hook("creating").unsubscribe(fail);
      return { said, same: JSON.stringify(await t.dump()) === before };
    },
    ({ said, same }) => {
      assert(said.every((s) => s !== "ok"), "a write should have failed: " + said);
      assert(same, "vault or outbox changed");
    },
  );

  console.log("chart");
  const { Chart } = await server.ssrLoadModule("/src/Motion.jsx");
  const html = renderToString(
    createElement(Chart, {
      history: Array.from({ length: 200000 }, (_, n) => ({
        id: "d" + n,
        time: Date.now() - 1000 * (200000 - n),
        total: n % 977,
      })),
      money: String,
    }),
  );
  assert(html.includes('aria-valuemax="199999"') && !html.includes("NaN"));
  passed++;
  console.log("  ok a 200,000-point history renders");

  console.log("storage tests passed:", passed);
} finally {
  await browser.close();
  await server.close();
}
