import Dexie from "dexie";
import seed from "./seed.json";
import fx from "./fx.json";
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
export const starter = seed,
  rates = fx;
export const DAY = 86400000;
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
        Date.now() - Date.parse(x.date) < 90 * DAY &&
        Date.parse(x.date) <= Date.now(),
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
// outbox entry commit together or not at all. With sync off nothing is queued.
const VAULT = () => [db.items, db.photos, db.thumbs, db.outbox, db.syncstate];
const syncing = async () => (await db.syncstate.get("config"))?.enabled === true;
// One entry per row: a later change replaces the earlier mark. The stamp lets
// the sync loop clear an entry only if the row has not changed again since.
export const mark = (kind, key, op) =>
  db.outbox.put({ kind, key, op, stamp: uid() });

async function put(row, rows, thumb, sync) {
  if (rows) {
    const before = await db.photos.where("item").equals(row.id).primaryKeys();
    const keep = new Set(rows.map((r) => r.id)),
      had = new Set(before);
    const gone = before.filter((k) => !keep.has(k)),
      added = rows.filter((r) => !had.has(r.id));
    await db.photos.bulkDelete(gone);
    await db.photos.bulkPut(added);
    if (sync) {
      for (const k of gone) await mark("photo", k, "del");
      for (const r of added) await mark("photo", r.id, "put");
    }
  }
  if (thumb === null) await db.thumbs.delete(row.id);
  else if (thumb) await db.thumbs.put({ id: row.id, ...thumb });
  await db.items.put(row);
  if (sync) await mark("item", row.id, "put");
}

// row    the item, in the current layout (photoIds, no inline photos)
// rows   the item's complete ordered photo rows, or null to leave photos alone
// thumb  { photo, blob } to set, null to remove, undefined to leave
export const writeItem = (row, rows = null, thumb) =>
  db.transaction("rw", VAULT(), async () =>
    put(row, rows, thumb, await syncing()),
  );

export const writeItems = (list) =>
  db.transaction("rw", VAULT(), async () => {
    const sync = await syncing();
    for (const { row, rows, thumb } of list) await put(row, rows, thumb, sync);
  });

export const removeItem = (id) =>
  db.transaction("rw", VAULT(), async () => {
    const sync = await syncing();
    const keys = await db.photos.where("item").equals(id).primaryKeys();
    await db.photos.bulkDelete(keys);
    await db.thumbs.delete(id);
    await db.items.delete(id);
    if (sync) {
      await mark("item", id, "del");
      for (const k of keys) await mark("photo", k, "del");
    }
  });

// ---- Public catalogue and prices ----------------------------------------
export async function json(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw Error("No results available");
  return res.json();
}
const api = "https://api.tcgdex.net/v2/en/cards";
export async function card(id) {
  const c = await json(api + "/" + encodeURIComponent(id));
  return { ...c, set: c.set.name };
}
export async function search(q) {
  const [name, num] = q.trim().split(/\s*#/);
  const a = await json(
    api +
      "?name=" +
      encodeURIComponent(name) +
      (num ? "&localId=" + encodeURIComponent(num) : ""),
  );
  return a.slice(-80).reverse();
}
export async function refresh(ids) {
  const r = await json(
    "https://api.frankfurter.dev/v1/latest?base=AUD&symbols=USD,EUR",
  );
  if (!r.rates.EUR || !r.rates.USD) throw Error();
  await db.meta.put({ ...r, id: "rates" });
  let count = 0;
  const queue = [...new Set(ids)];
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
  if (count === new Set(ids).size)
    await db.meta.put({ id: "checked", time: Date.now() });
  return count;
}
export async function readPhoto(photo) {
  const { createWorker } = await import("tesseract.js");
  const root = location.origin + "/ocr/";
  const worker = await createWorker("eng", 1, {
    workerPath: root + "worker.min.js",
    corePath: root + "tesseract-core-lstm.wasm.js",
    langPath: root.slice(0, -1),
    workerBlobURL: false,
  });
  try {
    await worker.setParameters({ tessedit_pageseg_mode: "11" });
    return (await worker.recognize(photo)).data.text;
  } finally {
    await worker.terminate();
  }
}
