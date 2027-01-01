import Dexie from "dexie";
import seed from "./seed.json";
import fx from "./fx.json";
import { checkRow, isCardId } from "./schema.js";
import { BANDS } from "./bands.js";
export const db = new Dexie("HoloVault");
db.version(1).stores({
  items: "id",
  cards: "id",
  watch: "id",
  alerts: "id",
  meta: "id",
  history: "id",
});
// Additive only: every 0.1 and 0.2 store is left exactly as it was.
// photos   full-size JPEG Blobs, one row per photo, listed in order by item.photoIds
// thumbs   one small JPEG Blob per item, derived, never backed up or synced
// staged   a verified backup waiting to replace the vault in one transaction
// outbox, syncrow, syncstate, synclog   optional cloud sync bookkeeping
db.version(2).stores({
  photos: "id, item",
  thumbs: "id",
  staged: "++n",
  outbox: "[kind+key]",
  syncrow: "[kind+key]",
  syncstate: "id",
  synclog: "++n",
});
// Additive again. Both stores are local to this phone: never backed up, never
// synced, and safe to lose.
// checks   what was measured or read from one photo, by photo id and method
//          version, so the work is not repeated: { id, v, ... }
// pages    binder pages being scanned and not saved yet: { id, created, ... }
db.version(3).stores({
  checks: "id",
  pages: "id",
});
// Additive, and local to this phone like the two above.
// captures   photos from the live scanner not saved as items yet: see tray.js
db.version(4).stores({
  captures: "id",
});
export const starter = seed,
  rates = fx;
export const DAY = 86400000;
// The owner's calendar day. The UTC date is still yesterday's until
// mid-morning in Australia, which made a sale dated today look like tomorrow's.
export const today = () => {
  const d = new Date();
  return (
    d.getFullYear() +
    "-" +
    String(d.getMonth() + 1).padStart(2, "0") +
    "-" +
    String(d.getDate()).padStart(2, "0")
  );
};
export const uid = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
export const art = (c) =>
  seed.find((x) => x.id === c?.id)
    ? "/cards/" + c.id + ".webp"
    : c?.image?.startsWith("https://assets.tcgdex.net/")
      ? c.image + "/low.webp"
      : "";
// True for both layouts: photos table (photoIds) and 0.2 inline data URLs.
export const hasPhoto = (i) => !!(i?.photoIds?.length || i?.photos?.length);
export const cm = (c) => c?.pricing?.cardmarket;
export const change = (c) =>
  cm(c)?.avg30 > 0 && cm(c).avg7 > 0
    ? 100 * (cm(c).avg7 / cm(c).avg30 - 1)
    : null;
export const price = (c, r) =>
  cm(c)?.avg7 > 0 ? cm(c).avg7 / r.rates.EUR : null;
export const fresh = (c, r) =>
  Date.now() - Date.parse(cm(c)?.updated) < DAY * 3 &&
  Date.now() - Date.parse(r.date) < 7 * DAY;
export function median(i) {
  const sales = i.sales
    .filter(
      (x) =>
        Date.now() - Date.parse(x.date) < 90 * DAY && x.date <= today(),
    )
    .map((x) => x.amount)
    .sort((a, b) => a - b);
  return sales.length >= 3
    ? (sales[Math.floor(sales.length / 2)] +
        sales[Math.floor((sales.length - 1) / 2)]) /
        2
    : null;
}
export function value(i) {
  if (i.auth !== "Accepted" || i.sold) return null;
  return median(i) ?? i.manual ?? null;
}

// ---- Vault writes -------------------------------------------------------
// Every item and photo change goes through these, so the change and its
// outbox entry commit together or not at all. With sync off nothing is queued,
// unless it was only paused: then the queue is what lets it pick up again.
const VAULT = () => [db.items, db.photos, db.thumbs, db.outbox, db.syncstate];
async function syncing() {
  const c = await db.syncstate.get("config");
  return c?.enabled === true || c?.paused === true;
}
// One entry per row: a later change replaces the earlier mark. The stamp lets
// the sync loop clear an entry only if the row has not changed again since.
// `at` orders the queue; `item` lets a photo wait for the item that owns it.
let marked = null;
export const onMark = (fn) => {
  marked = fn;
};
// Stops a sync run, if the sync code is loaded and one is going. Resolves once
// nothing more will be sent.
let halted = null;
export const onHalt = (fn) => {
  halted = fn;
};
export const haltSync = async () => halted?.();
export const mark = async (kind, key, op, item) => {
  marked?.();
  // `unsent`: this phone deleted a photo it had not finished sending, so the
  // cloud may never have had it.
  const was = op === "del" && kind === "photo" && (await db.outbox.get([kind, key]));
  return db.outbox.put({
    kind,
    key,
    op,
    stamp: uid(),
    at: Date.now(),
    ...(item && { item }),
    ...((was?.op === "put" || was?.unsent) && { unsent: true }),
  });
};

// Every stored item has a local revision `v`, raised by each write the owner
// would notice. No `v` means 0: a new item, or one from 0.2 or a restore. It
// is bookkeeping for this device only and never leaves it.
export const revision = (row) => (Number.isInteger(row?.v) ? row.v : 0);

// Thrown inside the transaction, so a refused write changes nothing.
// reason   "changed" | "deleted" | "exists"
export class StaleItemError extends Error {
  constructor(reason, id) {
    super("Item not written: " + reason);
    this.name = "StaleItemError";
    this.reason = reason;
    this.id = id;
  }
}

// A photo list that must not be stored. Also thrown inside the transaction.
// reason   "inline"    the item's photos have not left the 0.2 layout yet
//          "repeated"  the same photo is listed twice
//          "owned"     a photo belongs to a different item
export class PhotoListError extends Error {
  constructor(reason, id) {
    super("Photos not written: " + reason);
    this.name = "PhotoListError";
    this.reason = reason;
    this.id = id;
  }
}

async function put({ row, rows = null, thumb, from, upkeep = false }, sync) {
  const cur = await db.items.get(row.id);
  if (from === "new") {
    if (cur) throw new StaleItemError("exists", row.id);
  } else if (from !== undefined || upkeep) {
    if (!cur) throw new StaleItemError("deleted", row.id);
    if (from !== undefined && revision(cur) !== from)
      throw new StaleItemError("changed", row.id);
  }
  // Inline originals leave only through the verified move, which is upkeep.
  if (rows && !upkeep && Array.isArray(cur?.photos))
    throw new PhotoListError("inline", row.id);
  const { v, ...next } = row;
  if (!upkeep) {
    if (rows) {
      delete next.photos;
      next.photoIds = rows.map((r) => r.id);
    } else if (cur)
      // Fields only: photos stay as stored now, not as the caller last saw them.
      for (const k of ["photos", "photoIds"])
        if (k in cur) next[k] = cur[k];
        else delete next[k];
  }
  const rev = cur ? revision(cur) + (upkeep ? 0 : 1) : 0;
  if (rev) next.v = rev;
  if (rows) {
    const before = await db.photos.where("item").equals(row.id).primaryKeys();
    const keep = new Set(rows.map((r) => r.id)),
      had = new Set(before);
    const gone = before.filter((k) => !keep.has(k)),
      added = rows.filter((r) => !had.has(r.id));
    if (keep.size !== rows.length) throw new PhotoListError("repeated", row.id);
    // Everything this item owns is in `had`, so a new id must be unused.
    if (
      rows.some((r) => r.item !== row.id) ||
      (await db.photos.where("id").anyOf(added.map((r) => r.id)).count())
    )
      throw new PhotoListError("owned", row.id);
    await db.photos.bulkDelete(gone);
    await db.photos.bulkPut(added);
    if (sync) {
      for (const k of gone) await mark("photo", k, "del", row.id);
      for (const r of added) await mark("photo", r.id, "put", row.id);
    }
  }
  if (thumb === null) await db.thumbs.delete(row.id);
  else if (thumb) await db.thumbs.put({ id: row.id, ...thumb });
  await db.items.put(next);
  if (sync) await mark("item", row.id, "put");
}

// row    the item's fields
// rows   the item's complete ordered photo rows, or null to leave photos alone
// thumb  { photo, blob } to set, null to remove, undefined to leave
// from   the revision the caller started from, or "new" for an item that must
//        not exist yet; a mismatch throws StaleItemError. Left out: no check.
// upkeep true for housekeeping the owner does not see: `v` stays, and the row's
//        own photo layout is written exactly as given
export const writeItem = (row, rows = null, thumb, { from, upkeep } = {}) =>
  writeItems([{ row, rows, thumb, from, upkeep }]);

export const writeItems = (list) =>
  db.transaction("rw", VAULT(), async () => {
    const sync = await syncing();
    for (const entry of list) await put(entry, sync);
  });

// Changes some fields of several items at once: [{ id, from, change }], `from` as for
// writeItem. All in one transaction, but an item that has changed or gone since is
// left out rather than refusing the rest. Resolves with what is needed to take it
// back: [{ before, v }] for those written, `v` being their revision afterwards.
export const changeItems = (list) =>
  db.transaction("rw", VAULT(), async () => {
    const sync = await syncing(),
      done = [];
    for (const { id, from, change } of list) {
      const before = await db.items.get(id);
      if (!before || revision(before) !== from) continue;
      await put({ row: { ...before, ...change }, from }, sync);
      done.push({ before, v: revision(await db.items.get(id)) });
    }
    return done;
  });
// Takes that back: each row is again exactly as it was, its revision included, so an
// editor that was open on it before is not told of a change that is no longer there.
// An item that has changed since keeps what it has. Resolves with how many were put
// back.
export const unchangeItems = (done) =>
  db.transaction("rw", VAULT(), async () => {
    const sync = await syncing();
    let n = 0;
    for (const { before, v } of done) {
      const now = await db.items.get(before.id);
      if (!now || revision(now) !== v) continue;
      await db.items.put(before);
      if (sync) await mark("item", before.id, "put");
      n++;
    }
    return n;
  });

// from   as for writeItem: the revision the owner was looking at. If the item
//        has changed or gone since, StaleItemError and nothing is deleted.
export const removeItem = (id, { from } = {}) =>
  db.transaction("rw", VAULT(), async () => {
    if (from !== undefined) {
      const cur = await db.items.get(id);
      if (!cur) throw new StaleItemError("deleted", id);
      if (revision(cur) !== from) throw new StaleItemError("changed", id);
    }
    const sync = await syncing();
    const keys = await db.photos.where("item").equals(id).primaryKeys();
    await db.photos.bulkDelete(keys);
    await db.thumbs.delete(id);
    await db.items.delete(id);
    if (sync) {
      await mark("item", id, "del");
      for (const k of keys) await mark("photo", k, "del", id);
    }
  });

// ---- Writes on behalf of the cloud copy ----------------------------------
// Both run inside the sync engine's transaction and queue nothing. The local
// revision still rises, so an editor open on the item is told it changed.
// row     a clean item listing photoIds
// shas    photo id -> SHA-256 of its JPEG
// floor   the last revision this device used for the id, if it has gone since
// Photos not held here become rows without a blob, returned as `wanted`.
export async function cloudPut(row, shas, floor = 0) {
  const cur = await db.items.get(row.id);
  const v = Math.max(revision(cur), floor) + 1;
  const have = new Map();
  for (const r of await db.photos.where("item").equals(row.id).toArray())
    have.set(r.id, r);
  const gone = [...have.keys()].filter((k) => !row.photoIds.includes(k)),
    wanted = [];
  for (const id of row.photoIds) {
    const r = have.get(id);
    if (r?.sha256 !== shas[id]) {
      if (!r && (await db.photos.get(id)))
        throw new PhotoListError("owned", row.id);
      await db.photos.put({ id, item: row.id, bytes: 0, sha256: shas[id] });
    } else if (r.blob) continue;
    wanted.push(id);
  }
  await db.photos.bulkDelete(gone);
  const thumb = await db.thumbs.get(row.id);
  if (thumb && thumb.photo !== row.photoIds[0]) await db.thumbs.delete(row.id);
  await db.items.put({ ...row, v });
  return { v, gone, wanted };
}
export async function cloudDrop(id) {
  const v = revision(await db.items.get(id));
  const gone = await db.photos.where("item").equals(id).primaryKeys();
  await db.photos.bulkDelete(gone);
  await db.thumbs.delete(id);
  await db.items.delete(id);
  return { v, gone };
}

// ---- Public catalogue and prices ----------------------------------------
// encodeURIComponent throws on half of a surrogate pair, which a cut-off emoji
// in a name can leave behind.
export const urlText = (s) =>
  encodeURIComponent(String(s ?? "").replace(/\p{Surrogate}/gu, "\uFFFD"));
// max: refuse a longer answer, in bytes, without holding all of it.
export async function json(url, max = 0) {
  const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw Error("No results available");
  if (!max) return res.json();
  const reader = res.body.getReader(),
    text = new TextDecoder();
  let out = "",
    size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return JSON.parse(out + text.decode());
    size += value.length;
    if (size > max) {
      reader.cancel().catch(() => {});
      throw Error("Answer too large");
    }
    out += text.decode(value, { stream: true });
  }
}
const api = "https://api.tcgdex.net/v2/en/cards";
// A card as the backup accepts it, or an error: whatever is shown or cached can
// then always be backed up and restored. Only values shaped like a catalogue id
// are looked up. A reference that arrived with a restored or synced item and is
// anything else stays here.
export async function card(id) {
  if (!isCardId(id)) throw Error("Card unavailable");
  const c = await json(api + "/" + encodeURIComponent(id), 262144);
  try {
    if (c.id !== id || !c.name || !c.localId) throw Error();
    if (c.image != null && typeof c.image !== "string") throw Error();
    return checkRow("cards", { ...c, set: c.set.name });
  } catch {
    throw Error("Card unavailable");
  }
}
const short = (v, max) => typeof v === "string" && !!v && v.length <= max;
export async function search(q) {
  const [name, num = ""] = String(q).slice(0, 200).split("#");
  const a = await json(
    api +
      "?name=" +
      urlText(name.trim()) +
      (num.trim() ? "&localId=" + urlText(num.trim()) : ""),
  );
  if (!Array.isArray(a)) throw Error("No results available");
  return a
    .filter((c) => isCardId(c?.id) && short(c.name, 200) && short(c.localId, 32))
    .slice(-80)
    .reverse()
    .map(({ id, name, localId, image }) => ({
      id,
      name,
      localId,
      ...(short(image, 300) && { image }),
    }));
}
export async function refresh(ids) {
  const r = await json(
    "https://api.frankfurter.dev/v1/latest?base=AUD&symbols=USD,EUR",
  );
  if (!r.rates.EUR || !r.rates.USD) throw Error();
  await db.meta.put({ ...r, id: "rates" });
  let count = 0;
  const wanted = [...new Set(ids)].filter(isCardId);
  const queue = [...wanted];
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      while (queue.length) {
        const id = queue.shift();
        try {
          const c = await card(id);
          await db.cards.put(c);
          count++;
          const w = await db.watch.get(id);
          if (!w || !fresh(c, r) || !price(c, r)) continue;
          const hit = w.target && price(c, r) <= w.target;
          const rise = cm(c).avg7 >= w.base * 1.1 && w.base > 0;
          const kind = hit
            ? "Below target"
            : rise
              ? "Up 10% since watching"
              : null;
          if (kind && kind !== w.kind) {
            await db.alerts.put({
              id: id + kind + cm(c).updated,
              card: id,
              time: Date.now(),
              text: c.name + " · " + kind + " · A$" + price(c, r).toFixed(2),
            });
          }
          await db.watch.update(id, { kind });
        } catch {}
      }
    }),
  );
  if (!count) throw Error();
  if (count === wanted.length)
    await db.meta.put({ id: "checked", time: Date.now() });
  return count;
}
// Runs `work(worker)` with one OCR worker and always ends that worker. After a
// minute it is stopped, wherever it has got to, and `slow` is set on the error.
// wanted: asked once more just before the worker starts.
// reuse: starting a worker takes about as long as reading a card does, so after a
// success it is kept for a moment if this says so, for whoever reads next.
const LIMIT = 60000;
const SPARE = 5000,
  // Its memory only ever grows, so none is used for ever.
  USES = 25;
let spare = null;
export function endReader() {
  clearTimeout(spare?.timer);
  spare?.thread.terminate();
  spare = null;
}
async function ocr(work, wanted = () => true, reuse = () => false) {
  let thread, timer, kit;
  const stopped = new Promise((_, no) => {
    timer = setTimeout(
      () => no(Object.assign(Error("Reading took too long"), { slow: true })),
      LIMIT,
    );
  });
  let over = false;
  const run = async () => {
    const { createWorker } = await import("tesseract.js");
    if (over || !wanted())
      throw Object.assign(Error("No longer wanted"), { closed: true });
    if (spare) {
      kit = spare;
      spare = null;
      clearTimeout(kit.timer);
      thread = kit.thread;
      return Promise.race([work(kit.worker), kit.broken]);
    }
    const root = location.origin + "/ocr/";
    // The library hands its worker over only once everything is loaded, so one
    // stuck while loading could not be ended. It is created before the call
    // returns, which is when it is noted here.
    const Real = globalThis.Worker;
    globalThis.Worker = class extends Real {
      constructor(...args) {
        super(...args);
        thread = this;
      }
    };
    let ready, failed;
    const broken = new Promise((_, no) => (failed = no));
    try {
      ready = createWorker("eng", 1, {
        workerPath: root + "worker.min.js",
        corePath: root + "tesseract-core-lstm.wasm.js",
        langPath: root.slice(0, -1),
        workerBlobURL: false,
        errorHandler: (e) => failed(Error(String(e))),
      });
    } finally {
      globalThis.Worker = Real;
    }
    return Promise.race([
      ready.then((worker) => {
        kit = { worker, thread, broken, uses: 0 };
        return work(worker);
      }),
      broken,
    ]);
  };
  let good = false;
  try {
    const out = await Promise.race([run(), stopped]);
    good = true;
    return out;
  } finally {
    over = true;
    clearTimeout(timer);
    if (good && !spare && ++kit.uses < USES && reuse()) {
      spare = kit;
      kit.broken.catch(() => spare === kit && endReader());
      kit.timer = setTimeout(endReader, SPARE);
    } else thread?.terminate();
  }
}
// A band of a card as the PNG the reader is given. Not the canvas itself: tesseract.js
// turns one into bytes with canvas.toBlob, which Chrome runs in the page's idle time,
// and in Android's WebView that may not come (see encode in media.js): four seconds a
// band, so half a minute a card. toDataURL encodes at once, to the same bytes.
function bandBytes(canvas) {
  const url = canvas.toDataURL("image/png");
  // What a canvas too large to draw gives.
  if (!url.startsWith("data:image/png;base64,") || url.length < 40)
    throw Error("Could not draw this part of the photo");
  const raw = atob(url.slice(url.indexOf(",") + 1)),
    bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return new Blob([bytes], { type: "image/png" });
}
// One photo is decoded and read at a time, whoever asks: the next waits its turn, but
// not for ever. A reading ends itself within LIMIT. One that never settles at all, such
// as a decode that hangs, gives up its place a little after that.
let line = Promise.resolve();
export const inTurn = (run) => {
  const mine = line.then(run);
  line = line.then(
    () =>
      new Promise((next) => {
        const late = setTimeout(next, LIMIT + 30000);
        mine
          .catch(() => {})
          .then(() => {
            clearTimeout(late);
            next();
          });
      }),
  );
  return mine;
};
export const readPhoto = (photo) =>
  inTurn(() =>
    ocr(async (worker) => {
      await worker.setParameters({ tessedit_pageseg_mode: "11" });
      return (await worker.recognize(photo)).data.text;
    }),
  );
// ---- Reading a card -----------------------------------------------------
// Resolves with { name: [text], number: [text], whole, width, height }, one text
// per band. `enough(result)` says whether the bands gave something; if not, the
// whole photo is read too, since the card may not fill the frame.
// going: asked between the steps. Once it says no, the error has `closed` set.
// reuse: see above.
export const readCard = (...args) => inTurn(() => readNow(...args));
async function readNow(
  photo,
  enough,
  wanted,
  { going = () => true, reuse } = {},
) {
  const check = () => {
    if (!going()) throw Object.assign(Error("No longer wanted"), { closed: true });
  };
  // It may have waited a while for its turn.
  if (!wanted()) throw Object.assign(Error("No longer wanted"), { closed: true });
  const img = await createImageBitmap(photo);
  try {
    return await ocr(async (worker) => {
      const out = {
        name: [],
        number: [],
        whole: "",
        width: img.width,
        height: img.height,
      };
      const canvas = document.createElement("canvas");
      for (const { of, box, tall, contrast, mode } of BANDS) {
        check();
        const [x, y, w, h] = box,
          k = Math.min(8, Math.max(1, tall / img.height));
        canvas.width = Math.max(1, Math.round(img.width * w * k));
        canvas.height = Math.max(1, Math.round(img.height * h * k));
        const g = canvas.getContext("2d");
        g.imageSmoothingQuality = "high";
        g.filter = "grayscale(1) contrast(" + contrast + ")";
        g.drawImage(
          img,
          img.width * x,
          img.height * y,
          img.width * w,
          img.height * h,
          0,
          0,
          canvas.width,
          canvas.height,
        );
        await worker.setParameters({ tessedit_pageseg_mode: mode });
        out[of].push((await worker.recognize(bandBytes(canvas))).data.text);
      }
      if (!enough(out)) {
        check();
        await worker.setParameters({ tessedit_pageseg_mode: "11" });
        out.whole = (await worker.recognize(photo)).data.text;
      }
      return out;
    }, wanted, reuse);
  } finally {
    img.close();
  }
}
