// Page-side helpers for the storage tests. Served by the Vite dev server so the
// real source modules run against real IndexedDB.
import * as data from "/src/data.js";
import * as media from "/src/media.js";
import { sha256hex } from "/src/hvb.js";
import { photo, dataURL } from "/test/synth.js";

const { db } = data;
export { data, media, db };

export const hash = async (blob) =>
  sha256hex(new Uint8Array(await blob.arrayBuffer()));
export const base = (id, more = {}) => ({
  id,
  name: "Item " + id,
  category: "Other",
  ref: "",
  detail: "",
  auth: "Accepted",
  condition: "Unknown",
  sales: [],
  notes: "",
  created: 1,
  ...more,
});
let shade = 0;
export const pics = async (n) => {
  const out = [];
  for (let k = 0; k < n; k++)
    out.push({ id: data.uid(), blob: await photo(5, ++shade, k, "small") });
  return out;
};
export const hashes = (list) => Promise.all(list.map((p) => hash(p.blob)));

// A new item in the current layout. Returns the photo hashes in order.
export async function add(id, n = 0, more) {
  const list = await pics(n);
  await media.addItems([{ item: base(id, more), pics: list }]);
  return hashes(list);
}
// An item exactly as 0.2 stored it: photos inline, no photoIds, no `v`.
export async function addOld(id, n, more) {
  const list = await pics(n);
  const photos = [];
  for (const p of list) photos.push(await dataURL(p.blob));
  await db.items.put({ ...base(id, more), photos });
  return hashes(list);
}

// Every row a vault write can touch, comparable, photo bytes hashed.
export async function dump() {
  const photos = [];
  for (const r of await db.photos.orderBy("id").toArray())
    photos.push([r.id, r.item, r.blob && (await hash(r.blob))]);
  return {
    items: await db.items.orderBy("id").toArray(),
    photos,
    thumbs: (await db.thumbs.toArray()).map((t) => [t.id, t.photo]),
    outbox: (await db.outbox.toArray())
      .map((o) => [o.kind, o.key, o.op].join(" "))
      .sort(),
  };
}
// One item's photos as stored: row order from photoIds, and all rows it owns.
export async function shots(id) {
  const it = await db.items.get(id);
  const rows = await db.photos.bulkGet(it?.photoIds || []);
  return {
    inline: Array.isArray(it?.photos),
    v: it?.v,
    listed: await Promise.all(rows.map((r) => (r ? hash(r.blob) : null))),
    owned: await db.photos.where("item").equals(id).count(),
  };
}
// 0.2 item between steps A and B of the photo move.
export async function addMoving(id, n, more) {
  const want = await addOld(id, n, more);
  await media.moveInline(id);
  return want;
}
export async function outcome(promise) {
  try {
    await promise;
    return "ok";
  } catch (e) {
    return [e.name, e.reason, e.id].filter(Boolean).join(" ") || String(e);
  }
}
export const sync = (enabled) =>
  db.syncstate.put({ id: "config", enabled });
