// Photo handling: capture crops, thumbnails, and the move of 0.2 inline photos
// into the photos table. Browser only (canvas).
import { db, uid, revision, writeItem, writeItems } from "./data";
import { sha256hex } from "./hvb.js";

const encode = (canvas, quality) =>
  new Promise((ok, no) =>
    canvas.toBlob(
      (b) => (b ? ok(b) : no(Error("Could not encode photo"))),
      "image/jpeg",
      quality,
    ),
  );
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

// Sized for the two-column grid on a high-density phone.
export async function thumbOf(blob) {
  const img = await createImageBitmap(blob);
  try {
    const k = Math.min(1, 640 / Math.max(img.width, img.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * k));
    canvas.height = Math.max(1, Math.round(img.height * k));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    return await encode(canvas, 0.78);
  } finally {
    img.close();
  }
}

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
          : undefined;
  }
  return { row, rows, thumb };
}

// pics: the item's complete ordered photo list, [{ id, blob, row? }], or null
// to save the fields only and leave its photos exactly as stored.
// from: the revision the edit started from (by default the one the item
// carries), or "new". Throws StaleItemError if the stored item has moved on.
export async function saveItem(item, pics, { from = revision(item) } = {}) {
  if (!pics) return writeItem(item, null, undefined, { from });
  const { row, rows, thumb } = await prepare(item, pics);
  await writeItem(row, rows, thumb, { from });
}

// The owner's version of an item that changed or was deleted underneath them,
// stored beside it. "Needs review" keeps the copy out of portfolio totals.
export async function saveCopy(item, pics) {
  if (!pics) pics = await photosOf((await db.items.get(item.id)) || item);
  const id = uid();
  const copies = pics.map((p) => {
    const photo = uid();
    return {
      id: photo,
      blob: p.blob,
      row: p.row && { ...p.row, id: photo, item: id },
    };
  });
  await saveItem(
    {
      ...item,
      id,
      // Backups accept names up to 500 characters.
      name: item.name.slice(0, 493) + " (copy)",
      auth: "Needs review",
    },
    copies,
    { from: "new" },
  );
  return id;
}

export async function addItems(list) {
  const ready = [];
  for (const { item, pics } of list)
    ready.push({ ...(await prepare(item, pics)), from: "new" });
  await writeItems(ready);
}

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

export async function confirmMove(id) {
  const it = await db.items.get(id);
  if (!it || !Array.isArray(it.photos) || !it.photoIds) return true;
  const stored = await db.photos.bulkGet(it.photoIds);
  let good = stored.length === it.photos.length && stored.every(Boolean);
  for (let k = 0; good && k < stored.length; k++) {
    const original = await sha256hex(await bytesOf(dataBlob(it.photos[k])));
    // A blob that cannot be read at all counts as a mismatch.
    const kept = await bytesOf(stored[k].blob).then(sha256hex).catch(() => "");
    good = kept === original && kept === stored[k].sha256;
  }
  await db.transaction("rw", [db.items, db.photos, db.thumbs, db.outbox, db.syncstate], async () => {
    const cur = await db.items.get(id);
    if (!cur || !Array.isArray(cur.photos) || !cur.photoIds) return;
    if (!same(cur.photoIds, it.photoIds) || !same(cur.photos, it.photos)) return;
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
      await moveInline(id);
      if (!(await confirmMove(id))) failed++;
      const it = await db.items.get(id);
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
