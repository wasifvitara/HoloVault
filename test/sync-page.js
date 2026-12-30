// Page-side helpers for the cloud sync tests: one browser profile is one phone.
import { db, uid, value, removeItem, writeItem } from "/src/data.js";
import { addItems, saveItem, photosOf, tend, photoRow } from "/src/media.js";
import { sha256hex } from "/src/hvb.js";
import * as backup from "/src/backup.js";
import * as sync from "/src/sync.js";
import * as cloud from "/src/cloud.js";
import { sealRow } from "/src/synccrypto.js";
import { photo } from "/test/synth.js";

// Runs happen when a test asks, unless it asks for the automatic behaviour.
sync.tuning.settle = 1e8;
export const tune = (t) => void Object.assign(sync.tuning, t);

const hash = async (blob) => sha256hex(new Uint8Array(await blob.arrayBuffer()));
const attempt = async (fn) => {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, code: e.code || e.name, message: e.message };
  }
};

export const connect = (email, password) => attempt(() => sync.connect(email, password));
export const adoptSession = (s) => db.syncstate.put({ id: "auth:session", origin: cloud.origin, ...s });
export const session = async () => !!(await cloud.currentSession());
export const expire = () => db.syncstate.update("auth:session", { expires_at: 0 });
export const join = (passphrase, create) =>
  attempt(async () => {
    const r = await sync.resume();
    if (!r) throw Error("no session");
    if (r.vault === "bound") return r;
    await (r.vault === "new" ? sync.createVault : sync.openVault)(passphrase);
    return { vault: r.vault, preview: await sync.preview() };
  });
export async function enable() {
  await sync.enable();
  return syncNow();
}
export async function syncNow() {
  await sync.syncNow();
  return status();
}
export const start = () => void sync.start();
// A run nobody asked for, as the timer and the app coming into view cause.
export async function auto() {
  await sync.start();
  return status();
}
export const turnOff = () => sync.turnOff();
export const disconnect = () => sync.disconnect();
export const retryAfter = (list, now) => list.map((t) => cloud.retryAfter(t, now));
// As the panel does: the epoch is fixed when the owner asks, and kept for retries.
export async function shown() {
  const config = await db.syncstate.get("config");
  return config?.enabled ? config.epoch : sync.shownEpoch();
}
export const look = () => attempt(() => sync.resume());
export const reset = (epoch) => attempt(async () => sync.resetCloud(epoch ?? (await shown())));
export const unlock = (p) => attempt(() => sync.unlock(p));
export const forgetKeys = () => db.syncstate.delete("keys");
export const generated = () => sync.generatePassphrase();
export const setEgress = (bytes) =>
  db.syncstate.put({ id: "egress", month: new Date().toISOString().slice(0, 7), bytes });

export async function status() {
  const s = (await db.syncstate.get("status")) || {};
  // Photo deletions wait for weeks, and are not changes waiting to be sent.
  const held = await db.outbox.filter((e) => e.kind === "photo" && e.op === "del").count();
  return { state: s.state, reason: s.reason, limits: s.limits, tries: s.tries, next: s.next, queued: (await db.outbox.count()) - held, held };
}

// ---- Vault edits, through the app's own write helpers
let shade = Date.now() % 1000;
const pics = async (n) =>
  Promise.all(
    Array.from({ length: n }, async () => ({ id: uid(), blob: await photo(5, ++shade, 0, "small") })),
  );
export async function add(name, n = 0, more = {}) {
  const id = uid();
  const item = {
    id, name, category: "Other", ref: "", detail: "", auth: "Accepted",
    condition: "Unknown", sales: [], notes: "NOTE-MARKER " + name, created: Date.now(), manual: 10, ...more,
  };
  await addItems([{ item, pics: await pics(n) }]);
  return id;
}
export const edit = async (id, change) =>
  saveItem({ ...(await db.items.get(id)), ...change }, null);
export const drop = (id) => removeItem(id);
// order: indexes of the photos to keep, in order; extra: how many to append.
export async function rephoto(id, order, extra = 0) {
  const it = await db.items.get(id);
  const have = await photosOf(it);
  await saveItem(it, [...order.map((k) => have[k]), ...(await pics(extra))]);
}
export async function addHuge(id) {
  const it = await db.items.get(id);
  const b = new Uint8Array(3145701).fill(1);
  b.set([0xff, 0xd8, 0xff, 0xe0]);
  const pid = uid();
  const have = (await photosOf(it)).map((p) => p.row);
  const row = await photoRow(id, pid, new Blob([b], { type: "image/jpeg" }));
  await writeItem(it, [...have, row], undefined, { from: it.v || 0 });
}
export const staleSave = (item, change) =>
  attempt(() => saveItem({ ...item, ...change }, null));
export const get = (id) => db.items.get(id);

// Everything two phones must agree on, photo bytes hashed from what is stored.
export async function vault() {
  const items = {};
  let total = 0;
  for (const it of await db.items.toArray()) {
    const { v, ...rest } = it;
    total += value(it) || 0;
    const rows = await db.photos.bulkGet(rest.photoIds);
    rest.shots = await Promise.all(rows.map((r) => (r?.blob ? hash(r.blob) : null)));
    items[it.id] = rest;
  }
  return { items, photos: await db.photos.count(), total };
}
export const queue = async () =>
  (await db.outbox.toArray()).map((o) => [o.kind, o.key, o.op, o.stamp, o.aside || ""].join(" ")).sort();
export const log = async () => (await db.synclog.toArray()).map((l) => ({ code: l.code, text: l.text, key: l.key }));
export const clearLog = () => db.synclog.clear();
// The queue entries for photos are gone, but not the photos.
export const forgetPhotoQueue = () => db.outbox.where("[kind+key]").between(["photo", ""], ["photo", "\uffff"]).delete();
export const row = (id) => db.syncrow.get(["item", id]);
export const config = () => db.syncstate.get("config");
export const tended = () => tend();
export const thumbs = () => db.thumbs.count();

export async function backupRoundTrip(passphrase) {
  const sink = backup.blobSink();
  const { blob } = await backup.exportBackup(passphrase, sink, { iterations: 100000 });
  const s = await backup.stageBackup(blob, passphrase);
  await backup.commitRestore({ session: s.session });
}

// A row sealed with the real keys, as another phone or app version might write
// it: `change` to the item's fields, `more` to the payload around them.
export async function sealAs(id, change = {}, more = {}) {
  const { enc, mac } = await db.syncstate.get("keys");
  const sr = await db.syncrow.get(["item", id]);
  const { v, ...d } = await db.items.get(id);
  const payload = { v: 1, r: sr.r + 1, t: Date.now(), d: { ...d, ...change }, p: sr.p, ...more };
  // A number that JSON can hold and a reader turns into Infinity.
  if (payload.t === "huge") payload.t = JSON.rawJSON("1e999");
  return sealRow({ enc, mac }, "item", id, payload);
}
export async function forge(id, change) {
  const { epoch } = await db.syncstate.get("config");
  const sr = await db.syncrow.get(["item", id]);
  const p_data = await sealAs(id, change);
  return cloud.rpc("push_item", { p_id: id, p_base_rev: sr.rev, p_data, p_deleted: false, p_epoch: epoch });
}
export const updated = () => db.syncstate.update("cursor", { app: "an older version" });
// Notes of every item with an unsent change: none of these may be lost.
export async function unsent() {
  const out = [];
  for (const o of await db.outbox.toArray())
    if (o.kind === "item" && o.op === "put") out.push((await db.items.get(o.key)).notes);
  return out;
}
export const fire = () => void sync.syncNow();
// Rows that disappear behind the app's back.
export const vanish = (id) => db.items.delete(id);
export const losePhoto = (id) => db.photos.delete(id);
export const photoRows = async () =>
  (await db.photos.toArray()).map((r) => ({ id: r.id, item: r.item, size: r.blob?.size || 0, sha256: r.sha256 }));
export const needs = async () =>
  (await db.syncrow.toArray()).filter((r) => r.kind === "photo").map(({ key, why, tries, next }) => ({ key, why, tries, next }));
// Everything sync keeps about this phone's place in the cloud.
export const kept = async () => ({
  outbox: await db.outbox.count(),
  syncrow: await db.syncrow.count(),
  state: (await db.syncstate.toCollection().primaryKeys()).filter((k) => ["keys", "cursor", "audit", "usage"].includes(k)),
});
export const notes = (n) =>
  db.synclog.bulkAdd(Array.from({ length: n }, (_, i) => ({ time: i + 1, text: "Note " + i, code: "x", seen: false })));
export const readNotes = (from, to) =>
  db.synclog.filter((r) => r.time > from && r.time <= to).modify({ seen: true });
export const unseen = () => db.synclog.filter((r) => !r.seen).count();

// A large vault: n items, every fourth with a second photo.
export async function fill(n) {
  const shots = await pics(40);
  for (let o = 0; o < n; o += 50)
    await addItems(
      Array.from({ length: 50 }, (_, k) => ({
        item: {
          id: uid(), name: "Item " + (o + k), category: "Other", ref: "", detail: "", auth: "Accepted",
          condition: "Unknown", sales: [], notes: "n".repeat(400), created: o + k, manual: 1,
        },
        pics: Array.from({ length: (o + k) % 4 ? 1 : 2 }, (_, i) => ({ id: uid(), blob: shots[(o + k + i) % 40].blob })),
      })),
    );
  return db.photos.count();
}
// The next sync, with the highest JS heap seen while it ran.
export async function measured() {
  const used = () => performance.memory.usedJSHeapSize;
  const before = used();
  let peak = before;
  const timer = setInterval(() => (peak = Math.max(peak, used())), 20);
  const from = performance.now();
  const s = await syncNow();
  clearInterval(timer);
  return { ...s, before, peak, ms: performance.now() - from };
}
// ---- Sessions and other projects
// What is in the database, without asking the code that would tidy it.
export const stored = async () => {
  const { enabled, paused } = (await db.syncstate.get("config")) || {};
  return { on: !!enabled, paused: !!paused, session: !!(await db.syncstate.get("auth:session")) };
};
export async function moveElsewhere() {
  const origin = "http://127.0.0.1:59999";
  await db.syncstate.update("config", { origin });
  await db.syncstate.update("auth:session", { origin });
}
// Disconnects, and says what a phone killed right after the place was forgotten
// would find. Overlapping transactions run in the order they were asked for.
export async function leaveWatched() {
  const left = sync.disconnect();
  const then = db.transaction("r", db.syncstate, stored);
  await left;
  return then;
}
// Two requests that need the same new token; the one that asked first gives up.
export async function giveUpFirst() {
  await expire();
  const ctl = new AbortController();
  const first = attempt(() => cloud.rpc("vault_open", {}, ctl.signal));
  const second = attempt(() => cloud.rpc("vault_open", {}, new AbortController().signal));
  await new Promise((ok) => setTimeout(ok, 300));
  ctl.abort();
  const from = performance.now();
  const { code } = await first;
  return { code, early: performance.now() - from < 400, second: (await second).ok };
}
// A photo whose id is also the name of an inherited property.
export async function addOddPhoto(id) {
  const [{ blob }] = await pics(1);
  await writeItem(await db.items.get(id), [await photoRow(id, "__proto__", blob)]);
}

// The item vanishes without the owner deleting it, with a change queued.
export async function lose(id) {
  await edit(id, { notes: "about to vanish" });
  await db.items.delete(id);
}
