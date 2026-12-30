// Page-side helpers for the backup tests. Served by the Vite dev server so the
// real source modules run in a real browser with real IndexedDB and WebCrypto.
import { db, value, median, writeItems } from "/src/data.js";
import { photoRow, thumbOf, tend, dataBlob } from "/src/media.js";
import { sha256hex } from "/src/hvb.js";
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
  };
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
    return { ok: true, bytes: r.bytes, counts: r.counts, missing: r.missing, damaged: r.damaged };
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
  try {
    summary = await backup.stageBackup(files[name], passphrase, {
      signal: ac.signal,
      onProgress: () => {
        if (options.cancelAfter && ++seen === options.cancelAfter) ac.abort();
      },
    });
  } catch (e) {
    return { ok: false, at: "stage", code: e.code, message: e.message };
  }
  if (options.stageOnly) return { ok: true, summary };
  try {
    let batches = 0;
    await backup.commitRestore({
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
