// Page-side helpers for the backup tests. Served by the Vite dev server so the
// real source modules run in a real browser with real IndexedDB and WebCrypto.
import { db, value, median, writeItems } from "/src/data.js";
import { photoRow, thumbOf, tend, dataBlob } from "/src/media.js";
import { sha256hex, encryptor, MAX_BIN } from "/src/hvb.js";
import * as backup from "/src/backup.js";
import * as synth from "/test/synth.js";

export { db, backup, synth, tend };

const SMALL = ["cards", "watch", "alerts", "meta", "history"];
const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
const canon = (v) =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, canon(v[k])]),
        )
      : v;

// A synthetic vault in the current layout.
export async function seedVault({ items = 150, seed = 1, size = "full" } = {}) {
  const plan = synth.planVault({ items, seed });
  let photos = 0,
    batch = [];
  for (let n = 0; n < plan.items.length; n++) {
    const { photoCount, ...item } = plan.items[n];
    const rows = [];
    const blobs = await synth.photosFor(plan, n, { seed, size });
    for (let k = 0; k < blobs.length; k++)
      rows.push(await photoRow(item.id, "p-" + seed + "-" + n + "-" + k, blobs[k]));
    photos += rows.length;
    batch.push({
      row: { ...item, photoIds: rows.map((r) => r.id) },
      rows,
      thumb: rows[0]
        ? { photo: rows[0].id, blob: await thumbOf(rows[0].blob) }
        : null,
    });
    if (batch.length >= 20) {
      await writeItems(batch);
      batch = [];
    }
  }
  if (batch.length) await writeItems(batch);
  for (const t of SMALL) await db[t].bulkPut(plan[t]);
  return { items: plan.items.length, photos };
}

// Everything that must survive a backup round trip, in a comparable form:
// item rows, photo bytes (hashed) and order, valuations, and the small tables.
const kept = {};
export async function snapshot(name) {
  const s = { items: {}, photos: {}, values: {} };
  let total = 0;
  for (const id of await db.items.toCollection().primaryKeys()) {
    const it = await db.items.get(id);
    s.items[id] = canon(it);
    const v = value(it);
    s.values[id] = [v, median(it)];
    if (v != null) total += v;
    for (const pid of it.photoIds || []) {
      const row = await db.photos.get(pid);
      s.photos[pid] = row
        ? {
            item: row.item,
            bytes: row.bytes,
            recorded: row.sha256,
            actual: await sha256hex(await bytesOf(row.blob)),
            type: row.blob.type,
          }
        : null;
    }
  }
  s.total = Math.round(total * 100) / 100;
  s.photoRows = await db.photos.count();
  for (const t of SMALL) s[t] = canon(await db[t].orderBy("id").toArray());
  s.staged = await db.staged.count();
  const text = JSON.stringify(canon(s));
  kept[name] = s;
  return {
    digest: await sha256hex(new TextEncoder().encode(text)),
    items: Object.keys(s.items).length,
    photos: Object.keys(s.photos).length,
    total: s.total,
    staged: s.staged,
    thumbs: await db.thumbs.count(),
    side: await sideDigest(),
  };
}

// Tables outside the backup. A failed restore must leave these alone too, but a
// successful one rebuilds or clears them, so they stay out of `digest`.
async function sideDigest() {
  const out = {};
  for (const t of ["outbox", "syncrow", "syncstate", "synclog"])
    out[t] = canon(await db[t].toArray());
  out.thumbs = [];
  for (const row of await db.thumbs.orderBy("id").toArray())
    out.thumbs.push([row.id, row.photo, await sha256hex(await bytesOf(row.blob))]);
  return sha256hex(new TextEncoder().encode(JSON.stringify(out)));
}
// Something in every sync table, so "unchanged" has something to protect.
export async function seedSide() {
  await db.outbox.put({ kind: "item", key: "1-1-1-1", op: "put", stamp: "s1" });
  await db.syncrow.put({ kind: "item", key: "1-1-1-1", rev: 3 });
  await db.syncstate.bulkPut([
    { id: "config", enabled: true },
    { id: "cursor", at: 42 },
  ]);
  await db.synclog.add({ time: 1, text: "synced" });
}

// First few places two kept snapshots differ, for a readable failure.
export function diff(a, b) {
  const out = [];
  const walk = (x, y, path) => {
    if (out.length >= 8) return;
    if (x && y && typeof x === "object" && typeof y === "object") {
      for (const k of new Set([...Object.keys(x), ...Object.keys(y)]))
        walk(x[k], y[k], path + "." + k);
    } else if (x !== y)
      out.push(path + ": " + JSON.stringify(x) + " vs " + JSON.stringify(y));
  };
  walk(kept[a], kept[b], "");
  return out;
}

// A digest of stored content that does not depend on today's date (no
// valuations) or on the order fields happen to be stored in.
export async function stableDigest() {
  const parts = [];
  for (const t of [...SMALL, "items"])
    parts.push(JSON.stringify(canon(await db[t].orderBy("id").toArray())));
  for (const row of await db.photos.orderBy("id").toArray())
    parts.push(row.id + ":" + row.item + ":" + (await sha256hex(await bytesOf(row.blob))));
  return sha256hex(new TextEncoder().encode(parts.join("\n")));
}

export async function wipe() {
  await db.transaction("rw", db.tables, async () => {
    for (const t of db.tables) await t.clear();
  });
}

// Export to an in-memory file. Returns its size; the Blob stays in the page.
const files = {};
export async function exportTo(name, passphrase, options = {}) {
  const sink = backup.blobSink();
  const calls = { abort: 0 };
  const abort = sink.abort;
  sink.abort = async () => {
    calls.abort++;
    return abort();
  };
  const ac = new AbortController();
  let seen = 0;
  try {
    const r = await backup.exportBackup(passphrase, sink, {
      iterations: options.iterations,
      signal: ac.signal,
      onProgress: () => {
        if (options.cancelAfter && ++seen === options.cancelAfter) ac.abort();
      },
    });
    files[name] = r.blob;
    return { ok: true, bytes: r.bytes, counts: r.counts, missing: r.missing, damaged: r.damaged, repaired: r.repaired, left: r.left };
  } catch (e) {
    return { ok: false, code: e.code, message: e.message, aborted: calls.abort };
  }
}
export const fileBytes = async (name) => Array.from(await bytesOf(files[name]));
// Base64 in and out, for moving a larger file between browser profiles.
export async function fileBase64(name) {
  const b = await bytesOf(files[name]);
  let s = "";
  for (let o = 0; o < b.length; o += 32768)
    s += String.fromCharCode.apply(null, b.subarray(o, o + 32768));
  return btoa(s);
}
export function setFileBase64(name, text) {
  files[name] = new Blob([Uint8Array.from(atob(text), (c) => c.charCodeAt(0))]);
  return files[name].size;
}
export const fileSize = (name) => files[name].size;
export function setFile(name, bytes, type = "application/octet-stream") {
  files[name] = new Blob([bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)], { type });
}
export async function containsText(name, needles) {
  const text = new TextDecoder("latin1").decode(await bytesOf(files[name]));
  return needles.filter((n) => text.includes(n));
}
// A damaged copy of a stored file: flip one byte, cut it short, or pad it.
export async function damage(from, to, { flip, keep, pad } = {}) {
  let b = await bytesOf(files[from]);
  if (flip !== undefined) {
    b = b.slice();
    b[flip < 0 ? b.length + flip : flip] ^= 0x20;
  }
  if (keep !== undefined) b = b.slice(0, keep < 0 ? b.length + keep : keep);
  if (pad) {
    const longer = new Uint8Array(b.length + pad);
    longer.set(b);
    b = longer;
  }
  files[to] = new Blob([b]);
  return b.length;
}

// Stage a stored file and optionally swap it in. Never throws: returns codes.
export async function restoreFrom(name, passphrase, options = {}) {
  const ac = new AbortController();
  let seen = 0;
  let summary;
  if (options.cancelFirst) ac.abort();
  try {
    summary = await backup.stageBackup(files[name], passphrase, {
      signal: ac.signal,
      onProgress: ({ done, total }) => {
        if (options.cancelAfter && ++seen === options.cancelAfter) ac.abort();
        if (options.cancelAtEnd && done === total) ac.abort();
      },
    });
  } catch (e) {
    return { ok: false, at: "stage", code: e.code, message: e.message, aborted: ac.signal.aborted };
  }
  if (options.stageOnly) return { ok: true, summary };
  try {
    let batches = 0;
    await backup.commitRestore({
      session: summary.session,
      onProgress: () => {
        if (options.failSwapAt && ++batches === options.failSwapAt)
          throw new Error("simulated failure during the swap");
      },
    });
  } catch (e) {
    return { ok: false, at: "swap", code: e.code, message: e.message };
  }
  return { ok: true, summary };
}

// What a legacy (0.1 / 0.2) JSON export should restore to.
export async function expectLegacy(json) {
  const b = JSON.parse(json);
  const out = { items: {}, photos: {} };
  for (const it of b.items) {
    const { photos, ...rest } = it;
    out.items[it.id] = canon(rest);
    out.photos[it.id] = [];
    for (const u of photos)
      out.photos[it.id].push(await sha256hex(await bytesOf(dataBlob(u))));
  }
  for (const t of SMALL) out[t] = canon([...b[t]].sort((x, y) => (x.id < y.id ? -1 : 1)));
  return out;
}
export async function actualLegacy() {
  const out = { items: {}, photos: {} };
  for (const it of await db.items.toArray()) {
    const { photoIds, ...rest } = it;
    out.items[it.id] = canon(rest);
    out.photos[it.id] = [];
    for (const pid of photoIds) {
      const row = await db.photos.get(pid);
      out.photos[it.id].push(await sha256hex(await bytesOf(row.blob)));
    }
  }
  for (const t of SMALL) out[t] = canon(await db[t].orderBy("id").toArray());
  return out;
}

// Runs one helper while sampling the JS heap every 10 ms, starting from a
// collected heap. Needs --js-flags=--expose-gc and --enable-precise-memory-info.
export async function settledHeap() {
  for (let i = 0; i < 3; i++) {
    globalThis.gc();
    await new Promise((r) => setTimeout(r, 50));
  }
  return performance.memory.usedJSHeapSize;
}
const helpers = { exportTo, restoreFrom };
export async function measured(name, ...args) {
  const before = await settledHeap();
  let peak = before,
    samples = 0,
    gap = 0,
    last = performance.now();
  const look = () => {
    const now = performance.now();
    gap = Math.max(gap, now - last);
    last = now;
    samples++;
    peak = Math.max(peak, performance.memory.usedJSHeapSize);
  };
  const timer = setInterval(look, 10);
  const start = performance.now();
  try {
    const result = await helpers[name](...args);
    const ms = performance.now() - start;
    look();
    return { result, ms, before, growth: peak - before, samples, gap };
  } finally {
    clearInterval(timer);
  }
}

// Swap in whatever is staged, naming a session. Never throws.
export async function commit(session) {
  try {
    return { ok: true, ...(await backup.commitRestore({ session })) };
  } catch (e) {
    return { ok: false, code: e.code, message: e.message };
  }
}

// An AUTHENTIC encrypted file holding arbitrary records: the only way to test
// what happens when the content, not the encryption, is wrong.
export async function writeRecords(name, passphrase, list) {
  const sink = backup.blobSink();
  const w = await encryptor(passphrase, sink.write, { iterations: 100000 });
  for (const r of list) await (r instanceof Uint8Array ? w.bin(r) : w.json(r));
  await w.finish();
  files[name] = (await sink.close()).blob;
}

const tinyJpeg = (n, size = 64) => {
  const b = new Uint8Array(size).fill(n);
  b.set([0xff, 0xd8, 0xff, 0xe0]);
  return b;
};
// A small valid backup with one thing changed. "none" must restore.
export async function forge(name, passphrase, change) {
  const row = (table, row) => ({ t: "row", table, row });
  const item = (id, photoIds) => ({
    id, name: "Item " + id, category: "Other", ref: "", detail: "",
    auth: "Accepted", condition: "Unknown", notes: "", created: 1,
    sales: [{ date: "2026-11-30", amount: 5 }], photoIds,
  });
  const pic = async (id, owner, bytes) => ({
    t: "photo", id, item: owner, bytes: bytes.length, sha256: await sha256hex(bytes),
  });
  const manifest = { t: "manifest", format: 2, schema: 2, app: "test", created: "2026-12-01T00:00:00.000Z" };
  const a = item("a", ["p1", "p2"]),
    b = item("b", ["p3"]);
  const j = [tinyJpeg(1), tinyJpeg(2), tinyJpeg(3)];
  const p = [await pic("p1", "a", j[0]), await pic("p2", "a", j[1]), await pic("p3", "b", j[2])];
  const history = [{ id: "2026-12-01", time: 1, total: 5 }];
  const cards = [],
    watch = [];
  const counts = { cards: 0, watch: 0, alerts: 0, meta: 0, history: 1, items: 2, photos: 3 };
  let first = [p[0], j[0], p[1], j[1]];
  const tail = [];
  const changes = {
    none() {},
    endCounts: () => counts.items++,
    schema: (v) => (manifest.schema = v),
    inlinePhotos: () => (a.photos = []),
    sharedPhotoId() {
      b.photoIds = ["p1"];
      p[2].id = "p1";
    },
    missingPhoto: () => (first = [p[0], j[0]]),
    photoOrder: () => (first = [p[1], j[1], p[0], j[0]]),
    afterEnd: () => tail.push(row("history", { id: "2026-12-02", time: 1, total: 5 })),
    photoLength: () => p[0].bytes++,
    photoHash: () => (p[0].sha256 = "0".repeat(64)),
    async notJpeg() {
      j[0] = new Uint8Array(64).fill(7);
      p[0] = await pic("p1", "a", j[0]);
      first = [p[0], j[0], p[1], j[1]];
    },
    zeroSale: () => (a.sales[0].amount = 0),
    saleDate: () => (a.sales[0].date = "2026-11-31"),
    historyDate: () => (history[0].id = "2026-02-30"),
    manyHistory() {
      history.length = 0;
      for (let n = 0; n < 40001; n++)
        history.push({ id: new Date(Date.UTC(1900, 0, 1 + n)).toISOString().slice(0, 10), time: 1, total: 1 });
      counts.history = history.length;
    },
    itemId: (v) => (a.id = p[0].item = p[1].item = v),
    photoId: (v) => (a.photoIds[0] = p[0].id = v),
    photoRecordId: (v) => (p[0].id = v),
    photoRecordItem: (v) => (p[0].item = v),
    conflictOf: (v) => (a.conflictOf = v),
    cardId(v) {
      cards.push({ id: v, name: "Card", set: "Set" });
      watch.push({ id: v, target: 1, base: 1 });
      counts.cards = counts.watch = 1;
    },
    loneSurrogate: () => (a.name = "Pika\ud83d chu"),
  };
  const [kind, value] = [].concat(change);
  await changes[kind](value);
  await writeRecords(name, passphrase, [
    manifest,
    ...cards.map((c) => row("cards", c)),
    ...watch.map((w) => row("watch", w)),
    ...history.map((h) => row("history", h)),
    row("items", a),
    ...first,
    row("items", b),
    p[2],
    j[2],
    { t: "end", counts },
    ...tail,
  ]);
}

// A 0.2 JSON export whose single photo decodes to MAX_BIN + extra bytes.
export function forgeLegacyPhoto(name, extra) {
  const bytes = tinyJpeg(1, MAX_BIN + extra);
  let s = "";
  for (let o = 0; o < bytes.length; o += 30000)
    s += btoa(String.fromCharCode.apply(null, bytes.subarray(o, o + 30000)));
  const item = { id: "a", name: "x", photos: ["data:image/jpeg;base64," + s] };
  setFile(name, new TextEncoder().encode(JSON.stringify({ version: 1, items: [item] })));
}
// Restores a stored file and counts how often base64 was decoded on the way.
export async function restoreCountingDecodes(name, options) {
  const real = globalThis.atob;
  let decodes = 0;
  globalThis.atob = (s) => (decodes++, real(s));
  try {
    return { ...(await restoreFrom(name, "", options)), decodes };
  } finally {
    globalThis.atob = real;
  }
}
// A JSON file that claims a size without occupying it, and records being read.
export async function restoreHugeLegacy(size) {
  const f = new Blob(['{"version":1,"items":[]}']);
  let read = false;
  Object.defineProperty(f, "size", { value: size });
  f.text = async () => ((read = true), '{"version":1,"items":[]}');
  files.huge = f;
  return { ...(await restoreFrom("huge", "", { stageOnly: true })), read };
}
