// Photo handling: capture crops, thumbnails, and the move of 0.2 inline photos
// into the photos table. Browser only (canvas).
import {
  db,
  uid,
  revision,
  writeItem,
  writeItems,
  PhotoListError,
} from "./data";
import { sha256hex } from "./hvb.js";

// Not canvas.toBlob: Chrome runs that encoder in the page's idle time, and in Android's
// WebView the idle time may not come. Measured on Android 17 (WebView 149): never on a
// still screen, and not on a busy one either even with frames asked for, so every photo
// waited out the encoder's own four-second limit and a binder page took over a minute
// to save. toDataURL encodes at once, to the very same bytes (20 to 50 ms a photo).
// The pause lets the screen be drawn between two photos.
async function encode(canvas, quality) {
  await new Promise((ok) => setTimeout(ok));
  const url = canvas.toDataURL("image/jpeg", quality);
  if (!url.startsWith("data:image/jpeg;base64,") || url.length < 40)
    throw Error("Could not encode photo");
  return dataBlob(url);
}
const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());

// Re-encoding through a canvas also strips camera metadata.
export async function crops(file, n = 1, gutter = 0) {
  const img = await createImageBitmap(file),
    result = [];
  try {
    if (img.width * img.height > 65000000)
      throw Error("Please use a smaller photo");
    for (let y = 0; y < n; y++)
      for (let x = 0; x < n; x++) {
        const w = img.width / n,
          h = img.height / n,
          k = Math.min(1, 1500 / Math.max(w, h));
        const canvas = document.createElement("canvas");
        canvas.width = w * k;
        canvas.height = h * k;
        canvas
          .getContext("2d")
          .drawImage(
            img,
            (x + gutter) * w,
            (y + gutter) * h,
            w * (1 - 2 * gutter),
            h * (1 - 2 * gutter),
            0,
            0,
            canvas.width,
            canvas.height,
          );
        result.push(await encode(canvas, 0.84));
      }
  } finally {
    img.close();
  }
  return result;
}

// The whole picture as a new JPEG, its long edge at most `edge` pixels.
export async function smaller(blob, edge, quality) {
  const img = await createImageBitmap(blob);
  try {
    const k = Math.min(1, edge / Math.max(img.width, img.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * k));
    canvas.height = Math.max(1, Math.round(img.height * k));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    return await encode(canvas, quality);
  } finally {
    img.close();
  }
}
// Sized for the two-column grid on a high-density phone.
export const thumbOf = (blob) => smaller(blob, 640, 0.78);

export function dataBlob(url) {
  const raw = atob(url.slice(url.indexOf(",") + 1));
  const b = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) b[i] = raw.charCodeAt(i);
  return new Blob([b], { type: "image/jpeg" });
}

export const photoRow = async (item, id, blob) => ({
  id,
  item,
  blob,
  bytes: blob.size,
  sha256: await sha256hex(await bytesOf(blob)),
});

// An item's photos in order, whichever layout it is stored in. A stored photo
// carries its row; an inline 0.2 photo becomes a new unsaved Blob. While inline
// originals exist they are the truth, even if photoIds is already set.
export async function photosOf(item) {
  if (item.photoIds && !Array.isArray(item.photos)) {
    const rows = await db.photos.bulkGet(item.photoIds);
    return rows
      .filter(Boolean)
      .map((row) => ({ id: row.id, blob: row.blob, row }));
  }
  return (item.photos || []).map((u) => ({ id: uid(), blob: dataBlob(u) }));
}

async function prepare(item, pics) {
  const { photos: inline, ...row } = item;
  const rows = [];
  for (const p of pics)
    rows.push(p.row || (await photoRow(row.id, p.id, p.blob)));
  row.photoIds = rows.map((r) => r.id);
  let thumb = null;
  if (rows[0]) {
    const have = await db.thumbs.get(row.id);
    thumb =
      have?.photo === rows[0].id
        ? undefined
        : rows[0].blob
          ? { photo: rows[0].id, blob: await thumbOf(rows[0].blob) }
          : // No image for the new first photo yet: show none until it arrives.
            null;
  }
  return { row, rows, thumb };
}

// pics: the item's complete ordered photo list, [{ id, blob, row? }], or null
// to save the fields only and leave its photos exactly as stored.
// from: the revision the edit started from (by default the one the item
// carries), or "new". Throws StaleItemError if the stored item has moved on,
// and PhotoListError for a photo list while the item still has inline photos.
export async function saveItem(item, pics, { from = revision(item) } = {}) {
  if (!pics) return writeItem(item, null, undefined, { from });
  if (Array.isArray(item.photos)) throw new PhotoListError("inline", item.id);
  const { row, rows, thumb } = await prepare(item, pics);
  await writeItem(row, rows, thumb, { from });
}

// The owner's version of an item that changed or was deleted underneath them,
// stored beside it. "Needs review" keeps the copy out of portfolio totals.
// Resolves with the copy's id and `left`, how many photos it could not include
// because this phone does not hold their image: under a new id none would come.
export async function saveCopy(item, pics) {
  const id = uid();
  const copy = {
    ...item,
    id,
    // Backups accept names up to 500 characters.
    name: item.name.slice(0, 493) + " (copy)",
    auth: "Needs review",
  };
  if (!pics && Array.isArray(item.photos)) {
    // The copy keeps the inline originals; upkeep moves and verifies them.
    delete copy.photoIds;
    await saveItem(copy, null, { from: "new" });
    return { id, left: 0 };
  }
  let total = pics?.length;
  if (!pics) {
    const source = (await db.items.get(item.id)) || item;
    pics = await photosOf(source);
    total = (source.photos || source.photoIds || []).length;
  }
  const held = pics.filter((p) => p.blob);
  const copies = held.map((p) => {
    const photo = uid();
    return {
      id: photo,
      blob: p.blob,
      row: p.row && { ...p.row, id: photo, item: id },
    };
  });
  await saveItem(copy, copies, { from: "new" });
  return { id, left: total - held.length };
}

export async function addItems(list) {
  const ready = [];
  for (const { item, pics } of list)
    ready.push({ ...(await prepare(item, pics)), from: "new" });
  await writeItems(ready);
}

// addItems with something else in the same transaction. also() runs first; if
// it resolves with anything, nothing is written and that is the result. It must
// only use the database, and `stores` lists the tables it needs.
export async function addItemsWith(list, stores, also) {
  const ready = [];
  for (const { item, pics } of list)
    ready.push({ ...(await prepare(item, pics)), from: "new" });
  return db.transaction(
    "rw",
    [db.items, db.photos, db.thumbs, db.outbox, db.syncstate, ...stores],
    async () => {
      const stop = await also();
      if (!stop) await writeItems(ready);
      return stop;
    },
  );
}
export { encode };

// Object URLs for the thumbs table, reused while the source photo is the same.
const urls = new Map();
export function thumbUrls(rows) {
  const seen = new Set();
  for (const r of rows) {
    seen.add(r.id);
    const c = urls.get(r.id);
    if (c?.photo === r.photo) continue;
    if (c) URL.revokeObjectURL(c.url);
    urls.set(r.id, { photo: r.photo, url: URL.createObjectURL(r.blob) });
  }
  for (const [id, c] of urls)
    if (!seen.has(id)) {
      URL.revokeObjectURL(c.url);
      urls.delete(id);
    }
  return urls;
}

// ---- Upkeep --------------------------------------------------------------
// Moves 0.2 inline photos into the photos table and builds missing thumbnails.
// One item at a time, newest first, safe to interrupt at any point:
//   A  write photo rows, thumbnail and photoIds; the inline copy stays
//   B  read the stored photos back, compare hashes, then drop the inline copy
// If the read-back does not match, the new rows are removed and the inline
// copy stays the truth.
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

export async function moveInline(id) {
  const it = await db.items.get(id);
  if (!it || !Array.isArray(it.photos) || it.photoIds) return;
  const rows = [];
  for (const u of it.photos) rows.push(await photoRow(id, uid(), dataBlob(u)));
  const thumb = rows[0]
    ? { photo: rows[0].id, blob: await thumbOf(rows[0].blob) }
    : null;
  await db.transaction("rw", [db.items, db.photos, db.thumbs, db.outbox, db.syncstate], async () => {
    const cur = await db.items.get(id);
    // Edited meanwhile: leave it for the next pass.
    if (!cur || cur.photoIds || !Array.isArray(cur.photos) || !same(cur.photos, it.photos))
      return;
    await writeItem({ ...cur, photoIds: rows.map((r) => r.id) }, rows, thumb, {
      upkeep: true,
    });
  });
}

// The item's own photo rows in photoIds order, or null unless the rows it owns
// are exactly the ones it lists, each once.
async function ownRows(it) {
  const rows = await db.photos.where("item").equals(it.id).toArray();
  const byId = new Map(rows.map((r) => [r.id, r]));
  const listed = it.photoIds.map((k) => byId.get(k));
  return listed.every(Boolean) &&
    new Set(it.photoIds).size === listed.length &&
    rows.length === listed.length
    ? listed
    : null;
}

export async function confirmMove(id) {
  const it = await db.items.get(id);
  if (!it || !Array.isArray(it.photos) || !it.photoIds) return true;
  const stored = await ownRows(it);
  let good = stored?.length === it.photos.length;
  for (let k = 0; good && k < stored.length; k++) {
    const original = await sha256hex(await bytesOf(dataBlob(it.photos[k])));
    // A blob that cannot be read at all counts as a mismatch.
    const kept = await bytesOf(stored[k].blob).then(sha256hex).catch(() => "");
    good = kept === original && kept === stored[k].sha256;
  }
  await db.transaction("rw", [db.items, db.photos, db.thumbs, db.outbox, db.syncstate], async () => {
    const cur = await db.items.get(id);
    if (!cur || !Array.isArray(cur.photos) || !cur.photoIds) return;
    // What was verified must still be what is stored.
    const now = good && (await ownRows(cur));
    good =
      !!now &&
      same(cur.photoIds, it.photoIds) &&
      same(cur.photos, it.photos) &&
      now.every(
        (r, k) => r.sha256 === stored[k].sha256 && r.blob?.size === stored[k].blob.size,
      );
    if (good) {
      const { photos, ...row } = cur;
      await writeItem(row, null, undefined, { upkeep: true });
    } else {
      const { photoIds, ...row } = cur;
      await writeItem(row, [], null, { upkeep: true });
    }
  });
  return good;
}

// Finishes one item's move now, for an editor about to show its photos.
// Resolves with the item as stored: still inline if that was not possible.
export async function finishMove(id) {
  try {
    await moveInline(id);
    await confirmMove(id);
  } catch (e) {
    console.error("Photos could not be moved", e?.name || e);
  }
  return db.items.get(id);
}

// The first-time move, run before the interface is mounted: its live queries
// would reload every inline photo in the vault after each item written.
// MOVED is stored once no inline photos are left, and later starts stop there.
// It sits in syncstate, which backups leave out and a restore clears.
const MOVED = "photos-moved";
// Items this start could not move: later passes leave them for the next start.
const stuck = new Set();
// onProgress({ done, total }) is called only if there is something to move;
// total is 0 until the vault has been counted. Safe to interrupt anywhere.
export async function movePhotos(onProgress) {
  if (await db.syncstate.get(MOVED)) return;
  const todo = [];
  let total = 0;
  // A cursor: one row in memory at a time.
  await db.items.each((r) => {
    total++;
    if (!Array.isArray(r.photos)) return;
    if (!todo.length) onProgress?.({ done: 0, total: 0 });
    todo.push(r.id);
  });
  let done = total - todo.length;
  for (const id of todo) {
    onProgress?.({ done, total });
    if (Array.isArray((await finishMove(id))?.photos)) stuck.add(id);
    onProgress?.({ done: ++done, total });
  }
  if (!stuck.size) await db.syncstate.put({ id: MOVED, at: Date.now() });
}

async function refreshThumb(it) {
  const first = it.photoIds?.[0];
  const have = await db.thumbs.get(it.id);
  if (!first) return have ? { id: it.id, drop: true } : null;
  if (have?.photo === first) return null;
  const row = await db.photos.get(first);
  if (!row?.blob) return null;
  return { id: it.id, photo: first, blob: await thumbOf(row.blob) };
}

async function pass(onProgress) {
  // A cursor, so a vault still holding inline photos is never loaded whole.
  const all = [];
  await db.items.each((r) => {
    all.push({ id: r.id, created: r.created || 0 });
  });
  all.sort((a, b) => b.created - a.created);
  let done = 0,
    failed = 0,
    batch = [];
  const flush = async () => {
    const work = batch;
    batch = [];
    if (!work.length) return;
    await db.transaction("rw", db.thumbs, db.items, async () => {
      for (const t of work) {
        // Skip anything that changed while the thumbnail was being drawn.
        const cur = await db.items.get(t.id);
        if (t.drop) {
          if (!cur?.photoIds?.length) await db.thumbs.delete(t.id);
        } else if (cur?.photoIds?.[0] === t.photo)
          await db.thumbs.put({ id: t.id, photo: t.photo, blob: t.blob });
      }
    });
  };
  for (const { id } of all) {
    try {
      if (!stuck.has(id)) {
        await moveInline(id);
        await confirmMove(id);
      }
      const it = await db.items.get(id);
      // Failed means still in the old layout. A check that was refused because
      // an editor finished the same move first has not failed.
      if (it && Array.isArray(it.photos)) failed++;
      const t = it && !Array.isArray(it.photos) && (await refreshThumb(it));
      if (t) batch.push(t);
      if (batch.length >= 16) await flush();
    } catch (e) {
      failed++;
      console.error("Photo upkeep failed for one item", e?.name || e);
    }
    onProgress?.({ done: ++done, total: all.length });
  }
  await flush();
  return { items: all.length, failed };
}

let running = null,
  queued = null,
  waiting = [];
// Called during a pass, this queues exactly one more: the running pass may have
// listed the vault before the caller's items were in it. The promise resolves
// when the pass that covers this call has finished.
export function tend(onProgress) {
  if (!running && !queued) {
    running = pass(onProgress).finally(() => {
      running = null;
    });
    return running;
  }
  if (onProgress) waiting.push(onProgress);
  queued ||= running
    .catch(() => {})
    .then(() => {
      const told = waiting;
      waiting = [];
      queued = null;
      return tend((p) => told.forEach((fn) => fn(p)));
    });
  return queued;
}
