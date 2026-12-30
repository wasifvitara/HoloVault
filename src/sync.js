// Optional cloud copy. The phone's database stays the source of truth: every
// change commits locally first and is queued in `outbox`; this module moves it.
// Loaded only once the owner has asked for sync.
//
// Everything the server says is a hint except what opens under the vault keys.
//
// syncstate  config  { enabled, on, owner, email, epoch, kdf, wrapped }
//            keys    { enc, mac }          non-extractable CryptoKeys
//            cursor  { at, app }           last revision pulled
//            status  { state, reason, at, next, tries, limits, step, done, total }
//            usage   the server's figures  audit { at }
//            reset   { owner, epoch }      a cloud reset begun and not known done
// syncrow    item    { rev, r, hash, dead, sent, top, v, skip }
//            photo   { need, item, bad }   still to be downloaded
// outbox     item    + { sealed, r, h }    sealed once, resent byte for byte
//            any     + { aside }           set aside until it changes again
// synclog    { time, text, code, key, seen }
//
// `r` is the highest row revision known to have been the cloud's. Revisions
// this phone sealed but never had confirmed are kept apart in `top` and `sent`:
// counting them as seen would make another phone's genuine edit look replayed.
import Dexie from "dexie";
import { db, uid, mark, onMark, cloudPut, cloudDrop } from "./data";
import { photosOf, photoRow, moveInline, confirmMove, tend } from "./media";
import { backupBusy } from "./backup";
import { checkRow, isJpeg } from "./schema.js";
import { sha256hex } from "./hvb.js";
import * as cloud from "./cloud";
import {
  newKdf,
  deriveKek,
  createVaultKeys,
  openVaultKeys,
  sealRow,
  openRow,
  sealPhoto,
  openPhoto,
  contentHash,
} from "./synccrypto.js";

const { CloudError, rpc } = cloud;
const APP = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";
export const MIN_PASSPHRASE = 12;
// Adjustable by the tests; nothing else changes these.
export const tuning = {
  backoff: [5000, 15000, 60000, 300000, 900000],
  settle: 3000,
  every: 900000,
  downloads: 4 * 1073741824,
  // Seconds after which an upload nobody finished is taken to be abandoned.
  abandoned: 86400,
};
const PAGE = 100;
const AUDIT = 86400000;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const HASH = /^[0-9a-f]{64}$/;
// These wait for the owner. Everything else is retried with growing gaps.
const WAITS = new Set([
  "signed-out",
  "not-owner",
  "other-account",
  "payment",
  "cloud-reset",
  "cloud-changed",
  "needs-passphrase",
]);

// Sync was switched off, or a backup started, part-way through a run.
class Halt extends Error {}

// ---- Shared helpers --------------------------------------------------------
const TABLES = () => [
  db.items,
  db.photos,
  db.thumbs,
  db.outbox,
  db.syncrow,
  db.syncstate,
  db.synclog,
];
// Every engine write proves sync is still on, and is the same switching-on.
// A restore or "turn off" therefore stops a run without any coordination.
const commit = (on, fn) =>
  db.transaction("rw", TABLES(), async () => {
    const c = await db.syncstate.get("config");
    if (!c?.enabled || c.on !== on) throw new Halt();
    return fn();
  });
async function log(text, code, key) {
  await db.synclog.add({ time: Date.now(), text, code, key, seen: false });
  const extra = (await db.synclog.count()) - 500;
  if (extra > 0)
    await db.synclog.bulkDelete(await db.synclog.orderBy("n").limit(extra).primaryKeys());
}
const quote = (s) => "“" + String(s || "Unnamed").slice(0, 80) + "”";
const many = (n, word) => n + " " + word + (n === 1 ? "" : "s");
const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
const wholeRev = (n) => Number.isSafeInteger(n) && n > 0;
const oddAnswer = () => new CloudError("server", { message: "Unexpected answer" });
const rowsOf = (kind) =>
  db.syncrow.where("[kind+key]").between([kind, Dexie.minKey], [kind, Dexie.maxKey]);

async function call(ctx, name, args) {
  if (backupBusy()) throw new Halt();
  const r = await rpc(name, { ...args, p_epoch: ctx.epoch });
  if (r?.status === "epoch") throw new CloudError("cloud-reset");
  if (typeof r?.status !== "string") throw oddAnswer();
  return r;
}

// ---- Row content -----------------------------------------------------------
// What is compared, hashed and sealed: the clean item and its photos' hashes.
const hashOf = ({ d, p }) => contentHash({ d, p });
const GONE = { d: null, p: {} };

async function snap(id) {
  return db.transaction("r", db.items, db.photos, db.outbox, db.syncrow, async () => {
    const it = await db.items.get(id);
    return {
      id,
      it,
      rows: it ? await db.photos.where("item").equals(id).toArray() : [],
      entry: await db.outbox.get(["item", id]),
      sr: await db.syncrow.get(["item", id]),
    };
  });
}
// Inside a transaction: has anything the decision relied on moved since?
async function unmoved(s) {
  const it = await db.items.get(s.id),
    entry = await db.outbox.get(["item", s.id]),
    sr = await db.syncrow.get(["item", s.id]);
  return (
    !it === !s.it &&
    it?.v === s.it?.v &&
    !it?.photos === !s.it?.photos &&
    String(it?.photoIds) === String(s.it?.photoIds) &&
    entry?.stamp === s.entry?.stamp &&
    sr?.rev === s.sr?.rev &&
    sr?.r === s.sr?.r &&
    sr?.hash === s.sr?.hash
  );
}
// The item as it would be sealed. Throws if it cannot be represented.
function contentOf(s) {
  if (!s.it) return { ...GONE, lost: 0 };
  const { v, ...fields } = s.it;
  const shas = new Map(s.rows.map((r) => [r.id, r.sha256]));
  const listed = fields.photoIds || [];
  const photoIds = listed.filter((k) => shas.has(k));
  const d = checkRow("items", { ...fields, photoIds });
  return {
    d,
    p: Object.fromEntries(photoIds.map((k) => [k, shas.get(k)])),
    lost: listed.length - photoIds.length,
  };
}
async function localHash(s) {
  try {
    return await hashOf(contentOf(s));
  } catch {
    // Matches nothing, so it is always treated as changed and never replaced.
    return "unreadable";
  }
}
// An authenticated payload, or null if this version of the app cannot use it.
function readPayload(b, id) {
  try {
    if (!wholeRev(b.r) || typeof b.t !== "number") return null;
    if (b.d === null) return { r: b.r, ...GONE };
    const d = checkRow("items", b.d);
    if (d.id !== id || Object.keys(b.p).length !== d.photoIds.length) return null;
    const p = {};
    for (const k of d.photoIds) {
      if (!ID.test(k) || !HASH.test(b.p[k])) return null;
      p[k] = b.p[k];
    }
    return { r: b.r, d, p };
  } catch {
    return null;
  }
}

async function finishMove(id) {
  const it = await db.items.get(id);
  if (!Array.isArray(it?.photos)) return;
  await moveInline(id);
  await confirmMove(id);
}

// ---- Settling one cloud row against this phone -------------------------------
// Used for pulled rows and for the row returned by a refused push. `pulled`
// moves the cursor in the same transaction as the outcome.
async function settle(ctx, row, pulled) {
  for (let i = 0; i < 8; i++) {
    if (typeof row.id === "string") await finishMove(row.id);
    const s = await snap(String(row.id));
    const act = await decide(ctx, row, s);
    if (!act) continue;
    const done = await commit(ctx.on, async () => {
      if (!(await unmoved(s))) return false;
      await act();
      if (pulled) await db.syncstate.put({ id: "cursor", at: row.rev, app: APP });
      return true;
    });
    if (done) return;
  }
  throw new CloudError("server", { message: "Item kept changing" });
}

async function forgetPhotos(ids) {
  await db.outbox.bulkDelete(ids.map((k) => ["photo", k]));
  await db.syncrow.bulkDelete(ids.map((k) => ["photo", k]));
}
// Writes the cloud's version here and lines up the photos this phone lacks.
async function take(c, floor) {
  const { v, gone, wanted } = await cloudPut(c.d, c.p, floor);
  await forgetPhotos([...gone, ...wanted]);
  for (const key of wanted)
    await db.syncrow.put({ kind: "photo", key, need: 1, item: c.d.id });
  for (const key of c.d.photoIds)
    if ((await db.outbox.get(["photo", key]))?.op === "del")
      await db.outbox.delete(["photo", key]);
  return { v, gone };
}
async function queuePhotos(rows) {
  for (const r of rows) if (r.blob) await mark("photo", r.id, "put", r.item);
}

async function decide(ctx, row, s) {
  const { id, it, entry, sr } = s;
  const key = ["item", id];
  const title = quote(it?.name);
  if (!ID.test(id))
    return () => log("A cloud entry with an invalid name was ignored.", "damaged", id);

  let body;
  try {
    body = await openRow(ctx.keys, "item", id, row.data);
  } catch (e) {
    if (e?.code !== "tampered") throw e;
    return heal(
      it
        ? "The cloud copy of " + title + " was damaged or altered. This phone’s version was kept and will be sent again."
        : "A cloud entry was damaged or altered and was ignored.",
      "damaged",
    );
  }
  // Puts this phone's version back on top of a row that cannot be trusted.
  function heal(text, code) {
    return async () => {
      await log(text, code, id);
      if (!it && !entry && !sr?.dead) return;
      await db.syncrow.put({ r: 0, ...sr, kind: "item", key: id, rev: row.rev });
      if (!entry) await mark("item", id, it ? "put" : "del");
    };
  }

  const c = readPayload(body, id);
  if (!c)
    return async () => {
      await log(
        "The cloud copy of " + (it ? title : "an item") + " needs a newer version of HoloVault. It was left alone.",
        "newer",
        id,
      );
      await db.syncrow.put({ ...sr, kind: "item", key: id, skip: row.rev });
      if (entry) await db.outbox.update(key, { aside: "newer" });
    };
  c.hash = await hashOf(c);
  const live = !!c.d;
  const mine = await localHash(s);
  const ours = !!sr?.sent?.includes(row.data.n);
  if (!ours && sr?.r && (c.r < sr.r || (c.r === sr.r && c.hash !== sr.hash)))
    return heal(
      "The cloud offered an older version of " + (it ? title : "an item") + ". It was refused" +
        (it ? " and this phone’s version will be sent again." : "."),
      "stale",
    );

  const accept = (more) =>
    db.syncrow.put({
      v: sr?.v,
      kind: "item",
      key: id,
      rev: row.rev,
      r: c.r,
      hash: c.hash,
      dead: !live,
      sent: [],
      top: Math.max(sr?.top || 0, c.r),
      ...more,
    });
  const reseal = () =>
    db.outbox.update(key, { sealed: undefined, r: undefined, h: undefined });
  // The server's own deleted flag must agree with what was authenticated.
  const act = (run) => async () => {
    await run();
    if (row.deleted === !live || (await db.outbox.get(key))) return;
    await log(
      "The cloud marked " + quote(c.d?.name || it?.name) + " as " + (row.deleted ? "deleted" : "present") +
        " without your passphrase. The mark was ignored and will be corrected.",
      "flag",
      id,
    );
    await mark("item", id, live ? "put" : "del");
  };

  // The same revision again, for instance the echo of a push.
  if (!ours && sr?.r === c.r && (it || entry || !live))
    return act(() => db.syncrow.put({ ...sr, rev: row.rev, skip: undefined }));
  // This phone already holds exactly this.
  if (mine === c.hash)
    return act(async () => {
      if (entry?.op === "del" && !ours && sr?.hash !== c.hash)
        await log("An item was deleted on both phones.", "both-deleted", id);
      await accept();
      if (entry) await db.outbox.delete(key);
    });
  // An earlier push of ours landed but its answer was lost, or the cloud holds
  // what we last synced under a newer revision. The local change stays queued.
  if (ours || (sr?.hash === c.hash && (it || entry)))
    return act(async () => {
      await accept();
      if (entry) await reseal();
      else await mark("item", id, it ? "put" : "del");
    });
  // Nothing changed here since the last sync: follow the cloud.
  if ((!it && !entry) || (it && sr?.hash === mine))
    return act(async () => {
      if (live) {
        const { v } = await take(c, sr?.v);
        await accept({ v });
      } else {
        const { v, gone } = await cloudDrop(id);
        await forgetPhotos(gone);
        await accept({ v });
      }
      if (entry) await db.outbox.delete(key);
    });

  // Both sides changed.
  if (!it)
    return act(async () => {
      const { v } = await take(c, sr?.v);
      await accept({ v });
      await db.outbox.delete(key);
      await log(
        quote(c.d.name) + " was deleted on this phone but edited on another. The edited item was brought back.",
        "restored",
        id,
      );
    });
  if (!live)
    return act(async () => {
      await accept();
      await mark("item", id, "put");
      await queuePhotos(s.rows);
      await log(
        title + (sr ? " was deleted on another phone but edited on this one." : " was deleted from the cloud but is on this phone.") + " It was kept and will be sent again.",
        "kept",
        id,
      );
    });

  // Edit against edit: the cloud version keeps the id, ours becomes a copy.
  const absent = s.rows.filter((r) => !r.blob).map((r) => r.id);
  if (absent.length && !ctx.fetched.has(id)) {
    // The other phone may be about to remove these, so fetch them first.
    ctx.fetched.add(id);
    await fetchPhotos(ctx, absent);
    return null;
  }
  const copyId = uid(),
    rows = [];
  for (const p of await photosOf(it))
    if (p.blob)
      rows.push(
        p.row
          ? { ...p.row, id: uid(), item: copyId, was: p.id }
          : { ...(await photoRow(copyId, uid(), p.blob)), was: p.id },
      );
  const thumb = await db.thumbs.get(id);
  const { v: _v, photos: _photos, ...fields } = it;
  return act(async () => {
    const first = rows[0]?.was;
    if (thumb && first && thumb.photo === first)
      await db.thumbs.put({ id: copyId, photo: rows[0].id, blob: thumb.blob });
    await db.photos.bulkPut(rows.map(({ was, ...r }) => r));
    await db.items.put({
      ...fields,
      id: copyId,
      name: it.name.slice(0, 484) + " (conflict copy)",
      auth: "Needs review",
      conflictOf: id,
      photoIds: rows.map((r) => r.id),
    });
    await mark("item", copyId, "put");
    for (const r of rows) await mark("photo", r.id, "put", copyId);
    const { v, gone } = await take(c, sr?.v);
    // Photos only our version listed may already have been uploaded.
    for (const k of gone) await mark("photo", k, "del", copyId);
    await accept({ v });
    await db.outbox.delete(key);
    await log(
      title + " was different on two phones. Both versions were kept: yours is saved as a conflict copy to review." +
        (absent.length && rows.length < s.rows.length
          ? " " + many(s.rows.length - rows.length, "photo") + " could not be copied because this phone never received them."
          : ""),
      "conflict",
      copyId,
    );
  });
}

// ---- Pull ------------------------------------------------------------------
async function pull(ctx) {
  const cursor = await db.syncstate.get("cursor");
  let at = cursor?.at || 0;
  // Rows an older app could not read are worth another look after an update.
  if (at && cursor.app !== APP && (await rowsOf("item").filter((r) => r.skip).count())) at = 0;
  for (let n = 0; ; ) {
    const page = await call(ctx, "pull_items", { p_after: at, p_limit: PAGE });
    if (!Array.isArray(page.rows)) throw oddAnswer();
    for (const row of page.rows) {
      if (!wholeRev(row?.rev) || row.rev <= at) throw oddAnswer();
      await settle(ctx, row, true);
      at = row.rev;
      ctx.step("pull", ++n);
    }
    if (!page.more) return;
    if (!page.rows.length) throw oddAnswer();
  }
}

// ---- Push items --------------------------------------------------------------
// Set aside: kept on the phone, not retried until the row changes again.
const setAside = (ctx, entry, reason, text) =>
  commit(ctx.on, async () => {
    const key = [entry.kind, entry.key];
    if ((await db.outbox.get(key))?.stamp !== entry.stamp) return;
    await db.outbox.update(key, { aside: reason });
    await log(text, reason, entry.item || entry.key);
  });
const drop = (ctx, entry) =>
  commit(ctx.on, async () => {
    const key = [entry.kind, entry.key];
    if ((await db.outbox.get(key))?.stamp === entry.stamp) await db.outbox.delete(key);
  });

async function pushItem(ctx, id) {
  for (let i = 0; i < 6; i++) {
    await finishMove(id);
    const s = await snap(id);
    const { entry, sr } = s;
    if (!entry || entry.aside) return;
    const del = !s.it,
      title = quote(s.it?.name);
    // Never delete from the cloud merely because a row is missing here.
    if (del && entry.op !== "del") return drop(ctx, entry);
    // Never sent, so there is nothing in the cloud to delete.
    if (del && !sr?.rev && !sr?.sent?.length) return drop(ctx, entry);
    if (!del && ctx.full.has("items") && (!sr?.rev || sr.dead)) return;
    if (!del && ctx.full.has("rows") && !sr?.rev) return;
    if (Array.isArray(s.it?.photos))
      return setAside(ctx, entry, "photo", "The photos of " + title + " could not be prepared, so the item is only on this phone.");

    if (!entry.sealed) {
      const r = Math.max(sr?.r || 0, sr?.top || 0) + 1;
      let sealed, h, lost;
      try {
        const c = contentOf(s);
        lost = c.lost;
        h = await hashOf(c);
        sealed = await sealRow(ctx.keys, "item", id, { r, t: Date.now(), d: c.d, p: c.p });
      } catch (e) {
        if (e?.code !== "invalid") throw e;
        return setAside(ctx, entry, "item-size", title + " is too large or holds a value that cannot be sent. It is only on this phone.");
      }
      const saved = await commit(ctx.on, async () => {
        if (!(await unmoved(s))) return false;
        if (lost) await log(many(lost, "photo") + " listed by " + title + " cannot be found on this phone.", "photo-lost", id);
        await db.outbox.update(["item", id], { sealed, r, h });
        await db.syncrow.put({
          ...sr,
          kind: "item",
          key: id,
          top: r,
          // Remembered past later edits, to recognise our own work if the
          // answer to this push never arrives.
          sent: [...(sr?.sent || []), sealed.n].slice(-50),
        });
        return true;
      });
      if (!saved) continue;
      Object.assign(entry, { sealed, r, h });
    }

    let a;
    try {
      a = await call(ctx, "push_item", {
        p_id: id,
        p_base_rev: sr?.rev ?? null,
        p_data: entry.sealed,
        p_deleted: del,
      });
    } catch (e) {
      if (e.code !== "bad-request" || !/^22/.test(e.detail)) throw e;
      return setAside(ctx, entry, "refused", "The cloud would not accept " + title + ". It is only on this phone.");
    }
    if (a.status === "ok") {
      // The cloud never had it. Should an earlier push still turn up, `sent`
      // recognises it and the deletion is queued again.
      if (del && a.rev === null) return drop(ctx, entry);
      if (!wholeRev(a.rev)) throw oddAnswer();
      await commit(ctx.on, async () => {
        const now = await db.syncrow.get(["item", id]);
        await db.syncrow.put({
          ...now,
          rev: a.rev,
          r: entry.r,
          hash: entry.h,
          dead: del,
          sent: [],
          v: s.it?.v ?? now?.v,
        });
        if ((await db.outbox.get(["item", id]))?.stamp === entry.stamp)
          await db.outbox.delete(["item", id]);
      });
      ctx.pushed = true;
      return;
    }
    if (a.status === "conflict") {
      if (!wholeRev(a.rev)) throw oddAnswer();
      await settle(ctx, { id, rev: a.rev, data: a.data, deleted: a.deleted }, false);
      continue;
    }
    if (a.status === "over_budget") {
      if (a.reason === "item_size")
        return setAside(ctx, entry, "item-size", title + " is too large for the cloud copy. It is only on this phone.");
      ctx.full.add(a.reason === "items" ? "items" : "rows");
      return;
    }
    throw oddAnswer();
  }
  throw new CloudError("server", { message: "Item kept changing" });
}

// ---- Push photos -------------------------------------------------------------
// The epoch keeps a phone that has missed a reset out of the new vault's photos.
const folderOf = ({ owner, epoch }) => owner + "/" + epoch;
const pathOf = (ctx, id) => folderOf(ctx) + "/" + id;
const buryPhoto = (ctx, id) =>
  call(ctx, "push_photo", { p_id: id, p_bytes: null, p_sha256: null, p_deleted: true });
async function clearPhoto(ctx, id) {
  for (let i = 0; i < 3; i++) {
    await cloud.remove([pathOf(ctx, id)]);
    const a = await buryPhoto(ctx, id);
    if (a.status === "ok") return;
    if (a.status !== "object_exists") break;
  }
  throw oddAnswer();
}

async function pushPhoto(ctx, entry) {
  const id = entry.key;
  const now = await db.outbox.get(["photo", id]);
  if (now?.stamp !== entry.stamp || now.op !== "put") return;
  const row = await db.photos.get(id);
  if (!row?.blob) return drop(ctx, entry);
  const title = quote((await db.items.get(row.item))?.name);
  const only = " It is only on this phone.";
  const bytes = await bytesOf(row.blob).catch(() => null);
  if (!bytes || (await sha256hex(bytes)) !== row.sha256)
    return setAside(ctx, entry, "photo", "A photo of " + title + " could not be read correctly on this phone, so it was not sent.");
  let sealed;
  try {
    sealed = await sealPhoto(ctx.keys, id, bytes);
  } catch (e) {
    if (e?.code !== "invalid") throw e;
    return setAside(ctx, entry, "photo-size", "A photo of " + title + " is too large for the cloud copy." + only);
  }
  const sha256 = await sha256hex(sealed);
  for (let i = 0; i < 4; i++) {
    if (backupBusy()) throw new Halt();
    let a;
    try {
      a = await call(ctx, "push_photo", {
        p_id: id,
        p_bytes: sealed.length,
        p_sha256: sha256,
        p_deleted: false,
      });
    } catch (e) {
      if (e.code !== "bad-request" || !/^22/.test(e.detail)) throw e;
      return setAside(ctx, entry, "refused", "The cloud would not accept a photo of " + title + "." + only);
    }
    if (a.status === "over_budget") {
      if (a.reason === "photo_size")
        return setAside(ctx, entry, "photo-size", "A photo of " + title + " is too large for the cloud copy." + only);
      ctx.full.add("photos");
      return;
    }
    if (a.status === "conflict" || a.status === "object_exists") {
      // Sealing is repeatable, so other values are not this photo.
      await clearPhoto(ctx, id);
      continue;
    }
    if (a.status !== "ok") throw oddAnswer();
    if (!a.uploaded) {
      try {
        await cloud.upload(pathOf(ctx, id), sealed);
      } catch (e) {
        if (e.status === 413 || e.status === 415)
          return setAside(ctx, entry, "photo-size", "A photo of " + title + " is too large for the cloud copy." + only);
        // 409: an earlier attempt landed. 403: the row is no longer waiting,
        // which registering again will explain.
        if (e.status === 403) continue;
        if (e.status !== 409) {
          uploadTrouble = true;
          throw e;
        }
      }
      const m = await call(ctx, "mark_photo_uploaded", { p_id: id });
      if (m.status === "missing") continue;
      if (m.status !== "ok" || m.bytes !== sealed.length) {
        await clearPhoto(ctx, id);
        continue;
      }
    }
    await drop(ctx, entry);
    ctx.pushed = true;
    return;
  }
  throw oddAnswer();
}

async function pushRemoval(ctx, entry) {
  // Shared deletions wait until no queued version of the item could need it.
  if (entry.item && (await db.outbox.get(["item", entry.item]))) return;
  const now = await db.outbox.get(["photo", entry.key]);
  if (now?.stamp !== entry.stamp || now.op !== "del") return;
  if (!(await db.photos.get(entry.key))) {
    await clearPhoto(ctx, entry.key);
    ctx.freed = ctx.pushed = true;
  }
  await drop(ctx, entry);
}

async function statusOf(ctx, ids) {
  const out = new Map();
  for (let o = 0; o < ids.length; o += 500) {
    const a = await call(ctx, "photo_status", { p_ids: ids.slice(o, o + 500) });
    if (a.status !== "ok" || !Array.isArray(a.rows)) throw oddAnswer();
    for (const r of a.rows) out.set(r.id, r);
  }
  return out;
}

// A registered photo reserves the largest size until its upload is confirmed.
// Gives back what a lost phone, or one that turned sync off, left reserved.
async function reclaim(ctx) {
  const listed = new Set();
  await db.items.each((it) => it.photoIds?.forEach((k) => listed.add(k)));
  let freed = 0;
  try {
    for (let after = null, more = true; more; ) {
      const page = await call(ctx, "pending_photos", { p_after: after, p_limit: 500 });
      if (page.status !== "ok" || !Array.isArray(page.rows)) throw oddAnswer();
      if (page.more && !page.rows.length) throw oddAnswer();
      for (const { id, age } of page.rows) {
        after = id;
        // Listed: this phone or the one that has the image will send it. Recent:
        // another phone may be sending it now, ahead of the item that lists it.
        if (!ID.test(id) || listed.has(id) || !(age > tuning.abandoned)) continue;
        const a = await buryPhoto(ctx, id);
        if (a.status === "object_exists") {
          // Uploaded but never confirmed, unless that has just changed.
          if ((await statusOf(ctx, [id])).get(id)?.uploaded !== false) continue;
          await clearPhoto(ctx, id);
        } else if (a.status !== "ok") throw oddAnswer();
        freed++;
      }
      more = page.more === true;
    }
  } finally {
    if (freed) {
      ctx.pushed = true;
      await commit(ctx.on, () =>
        log("Cloud space held by " + many(freed, "unfinished photo upload") + " was freed.", "reclaimed"),
      );
    }
  }
}

// Now and then, check that every photo held here is in the cloud too. That
// includes any registered but never uploaded: they are queued again below.
async function audit(ctx) {
  const last = await db.syncstate.get("audit");
  if (!ctx.manual && Date.now() - (last?.at || 0) < AUDIT) return;
  await reclaim(ctx);
  const ids = (await db.photos.toCollection().primaryKeys()).filter((k) => ID.test(k));
  const known = await statusOf(ctx, ids);
  const absent = ids.filter((k) => !known.get(k)?.uploaded);
  await commit(ctx.on, async () => {
    for (const id of absent) {
      const row = await db.photos.get(id);
      if (row?.blob && !(await db.outbox.get(["photo", id])))
        await mark("photo", id, "put", row.item);
    }
    await db.syncstate.put({ id: "audit", at: Date.now() });
  });
}

// Upload trouble on a weak connection must not hold back the small item rows.
let uploadTrouble = false;
async function push(ctx) {
  const all = (await db.outbox.toArray())
    .filter((e) => !e.aside)
    .sort((a, b) => (a.at || 0) - (b.at || 0));
  if (!all.length) return;
  const items = all.filter((e) => e.kind === "item");
  let puts = all.filter((e) => e.kind === "photo" && e.op === "put");
  let done = 0;
  const step = () => ctx.step("push", ++done, all.length);

  // Joining an existing copy queues every photo; most are already there.
  if (puts.length) {
    const known = await statusOf(ctx, puts.map((e) => e.key).filter((k) => ID.test(k)));
    const rest = [];
    for (const e of puts) {
      const k = known.get(e.key);
      const row = k?.uploaded && (await db.photos.get(e.key));
      if (row?.blob && row.blob.size + 28 === k.bytes) {
        await drop(ctx, e);
        step();
      } else rest.push(e);
    }
    puts = rest;
  }
  const photos = async (list) => {
    for (const e of list) {
      if (ctx.full.has("photos")) return;
      await pushPhoto(ctx, e);
      step();
    }
  };
  const owned = new Map();
  for (const e of puts) owned.set(e.item, [...(owned.get(e.item) || []), e]);
  // Photos before the item that lists them, so no other phone sees a gap.
  const itemsFirst = uploadTrouble;
  for (const e of items) {
    if (!itemsFirst && owned.has(e.key)) {
      await photos(owned.get(e.key));
      if (!ctx.full.has("photos")) owned.delete(e.key);
    }
    await pushItem(ctx, e.key);
    step();
  }
  for (const list of owned.values()) await photos(list);
  uploadTrouble = false;
  for (const e of all.filter((x) => x.kind === "photo" && x.op === "del")) {
    await pushRemoval(ctx, e);
    step();
  }
  if (ctx.freed && ctx.full.delete("photos")) await photos(puts);
}

// ---- Photo downloads ----------------------------------------------------------
async function fetchPhotos(ctx, ids) {
  const known = await statusOf(ctx, ids);
  for (const id of ids) {
    const row = await db.photos.get(id);
    if (!row || row.blob) {
      await commit(ctx.on, () => db.syncrow.delete(["photo", id]));
      continue;
    }
    const info = known.get(id);
    // Not there yet: the phone that holds it will send it.
    if (!info?.uploaded || info.deleted) continue;
    const wanted = await db.syncrow.get(["photo", id]);
    if (wanted?.bad === info.sha256 && !ctx.manual) continue;
    if (backupBusy()) throw new Halt();
    if ((await cloud.egress()) + (Number(info.bytes) || 0) > tuning.downloads) {
      ctx.full.add("downloads");
      return;
    }
    let bytes = null;
    try {
      // Only a source of bytes. Hosted Storage can replay an object it no longer
      // holds, so a download says nothing about what exists there; the key and
      // the hash in the item's own sealed row decide whether it is used.
      bytes = await openPhoto(ctx.keys, id, await cloud.download(pathOf(ctx, id)));
    } catch (e) {
      if (e?.status === 404) {
        // A hint that the registry is wrong. The server decides: it answers
        // object_exists if the photo is there after all, and otherwise clears
        // the entry so that the phone holding the photo sends it again.
        await buryPhoto(ctx, id);
        continue;
      }
      if (e?.code !== "tampered") throw e;
    }
    const good = bytes && isJpeg(bytes) && (await sha256hex(bytes)) === row.sha256;
    await commit(ctx.on, async () => {
      const now = await db.photos.get(id);
      if (!now || now.blob || now.sha256 !== row.sha256) return;
      if (good) {
        const blob = new Blob([bytes], { type: "image/jpeg" });
        await db.photos.put({ ...now, blob, bytes: bytes.length });
        await db.syncrow.delete(["photo", id]);
        return;
      }
      await db.syncrow.put({ kind: "photo", key: id, need: 1, item: row.item, bad: info.sha256 });
      if (wanted?.bad !== info.sha256)
        await log(
          "A photo of " + quote((await db.items.get(row.item))?.name) + " in the cloud was damaged or altered. It was not used.",
          "photo-damaged",
          row.item,
        );
    });
    if (good) ctx.got++;
  }
}
async function download(ctx) {
  const need = await rowsOf("photo").toArray();
  if (!need.length) return;
  const items = new Map();
  for (const it of await db.items.bulkGet([...new Set(need.map((n) => n.item))]))
    if (it) items.set(it.id, it.created || 0);
  need.sort((a, b) => (items.get(b.item) ?? -1) - (items.get(a.item) ?? -1));
  try {
    for (let o = 0; o < need.length && !ctx.full.has("downloads"); o += 25) {
      await fetchPhotos(ctx, need.slice(o, o + 25).map((n) => n.key));
      ctx.step("download", Math.min(o + 25, need.length), need.length);
    }
  } finally {
    if (ctx.got) tend().catch(() => {});
  }
}

// ---- One run --------------------------------------------------------------------
const sameKdf = (a, b) =>
  a?.name === b?.name && a?.salt === b?.salt && a?.iterations === b?.iterations;

async function setStatus(on, change) {
  await commit(on, async () => {
    const now = await db.syncstate.get("status");
    await db.syncstate.put({ ...now, ...change, id: "status" });
  });
}

async function work(config, manual) {
  const session = await cloud.currentSession();
  if (!session) throw new CloudError("signed-out");
  if (session.user.id !== config.owner) throw new CloudError("other-account");
  const keys = await db.syncstate.get("keys");
  if (!keys?.enc || !keys.mac) throw new CloudError("needs-passphrase");
  const open = await rpc("vault_open");
  if (open?.epoch !== config.epoch) throw new CloudError("cloud-reset");
  if (!sameKdf(open.kdf, config.kdf) || open.key_check !== config.wrapped)
    throw new CloudError("cloud-changed");
  let told = 0;
  const ctx = {
    on: config.on,
    owner: config.owner,
    epoch: config.epoch,
    keys,
    manual,
    full: new Set(),
    fetched: new Set(),
    got: 0,
    pushed: false,
    freed: false,
    step(step, done, total = 0) {
      if (Date.now() - told < 300) return;
      told = Date.now();
      setStatus(config.on, { step, done, total }).catch(() => {});
    },
  };
  await pull(ctx);
  await audit(ctx);
  await push(ctx);
  await download(ctx);
  const usage = ctx.pushed ? await call(ctx, "vault_usage") : open.usage;
  const { status, ...figures } = usage || {};
  await commit(config.on, () => db.syncstate.put({ ...figures, id: "usage" }));
  return [...ctx.full];
}

// Entries another run could move now: not set aside, and not over a limit.
async function movable(limits) {
  const all = await db.outbox.toArray();
  const items = new Set(all.filter((e) => e.kind === "item").map((e) => e.key));
  const noPhotos = limits.includes("photos"),
    noItems = limits.includes("items") || limits.includes("rows");
  return all.filter((e) =>
    e.aside
      ? false
      : e.kind === "item"
        ? !noItems
        : e.op === "del"
          ? !items.has(e.item)
          : !noPhotos,
  ).length;
}

async function once(manual) {
  const config = await db.syncstate.get("config");
  if (!config?.enabled) return;
  if (backupBusy()) return schedule(15000);
  const before = await db.syncstate.get("status");
  if (!manual && before?.state === "blocked") return;
  if (!manual && before?.tries && before.next > Date.now())
    return schedule(before.next - Date.now());
  const { on } = config;
  try {
    await setStatus(on, { state: "syncing", step: "pull", done: 0, total: 0 });
    const limits = await work(config, manual);
    await setStatus(on, {
      state: "idle",
      reason: null,
      at: Date.now(),
      tries: 0,
      next: 0,
      limits,
    });
    if (await movable(limits)) schedule(tuning.settle);
  } catch (e) {
    if (e instanceof Halt) {
      // Still on means a backup is running: pick up afterwards.
      await setStatus(on, { state: "idle" }).then(
        () => schedule(15000),
        () => {},
      );
      return;
    }
    const reason =
      e instanceof CloudError && e.code !== "bad-request"
        ? e.code
        : /quota/i.test([e?.name, e?.message, e?.inner?.name].join(" "))
          ? "phone-full"
          : "failed";
    // Names and server codes only: never row content.
    if (reason === "failed") console.error("Sync failed", e?.name, e?.detail || "");
    const waits = WAITS.has(reason);
    const tries = waits ? 0 : (manual ? 0 : before?.tries || 0) + 1;
    const gaps = tuning.backoff;
    // A refusal we do not understand is not worth asking about often.
    const gap = gaps[Math.min(gaps.length - 1, reason === "failed" ? tries + 2 : tries - 1)];
    const pause = waits
      ? 0
      : Math.min(
          gaps[gaps.length - 1],
          Math.max(gap * (0.8 + Math.random() * 0.4), e?.wait || 0),
        );
    await setStatus(on, {
      state: waits ? "blocked" : "waiting",
      reason,
      tries,
      next: waits ? 0 : Date.now() + pause,
    }).catch(() => {});
    if (!waits) schedule(pause);
  } finally {
    await cloud.flushEgress().catch(() => {});
  }
}

// ---- Triggers --------------------------------------------------------------------
let running = null,
  timer = null,
  due = 0;
function schedule(ms) {
  const at = Date.now() + ms;
  if (timer && due <= at) return;
  clearTimeout(timer);
  due = at;
  timer = setTimeout(() => {
    timer = null;
    run();
  }, ms);
}
// One run at a time in this page, and across pages where the browser can say.
function run(manual = false) {
  if (running) return manual ? running.then(() => run(true)) : running;
  clearTimeout(timer);
  timer = null;
  const go = () => once(manual);
  running = (
    navigator.locks
      ? navigator.locks.request("holovault-sync", { ifAvailable: true }, (lock) =>
          lock ? go() : schedule(15000),
        )
      : go()
  )
    .catch((e) => console.error("Sync stopped", e?.name))
    .finally(() => {
      running = null;
    });
  return running;
}
export const syncNow = () => run(true);

let started = false;
export function start() {
  if (!started) {
    started = true;
    // A change made during a run is picked up by the check at its end.
    onMark(() => running || schedule(tuning.settle));
    addEventListener("online", async () => {
      const s = await db.syncstate.get("status");
      if (s?.state === "waiting" && s.reason === "offline")
        await db.syncstate.update("status", { next: 0 });
      run();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") run();
    });
    setInterval(() => {
      if (document.visibilityState === "visible") run();
    }, tuning.every);
  }
  return run();
}

// ---- Turning it on and off -----------------------------------------------------------
// Between signing in and confirming, nothing about the vault is saved.
let setup = null;

async function open(session) {
  const o = await rpc("vault_open");
  setup = {
    owner: session.user.id,
    email: session.user.email,
    epoch: o.epoch,
    kdf: o.kdf,
    wrapped: o.key_check,
  };
  return { vault: o.epoch ? "exists" : "new", email: session.user.email };
}

// Signs in. While sync is on, only the account it was set up with is accepted.
export async function connect(email, password) {
  const config = await db.syncstate.get("config");
  const owner = config?.enabled ? config.owner : undefined;
  const s = await cloud.signIn(email, password, { owner });
  if (owner) {
    syncNow();
    return { vault: "bound", email: s.user.email };
  }
  return resume();
}
// The cloud vault the set-up screens are talking about, or null.
export const shownEpoch = () => setup?.epoch ?? null;
// Carries on with a sign-in that is still valid, or resolves with null.
export async function resume() {
  const s = await cloud.currentSession();
  if (!s) return null;
  try {
    return await open(s);
  } catch (e) {
    if (e.code === "not-owner") await cloud.signOut();
    if (e.code === "signed-out") return null;
    throw e;
  }
}
export async function leave() {
  setup = null;
  await cloud.signOut();
}

export const generatePassphrase = () =>
  Array.from(
    crypto.getRandomValues(new Uint8Array(25)),
    (b, i) => (i && i % 5 === 0 ? "-" : "") + "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[b & 31],
  ).join("");

// Creates the cloud vault, or opens it if another phone got there first or our
// own first attempt landed without an answer. Throws code "passphrase" if the
// existing one uses a different passphrase.
export async function createVault(passphrase) {
  if (passphrase.length < MIN_PASSPHRASE) throw new CloudError("short");
  const kdf = newKdf();
  const { keys, wrapped } = await createVaultKeys(await deriveKek(passphrase, kdf));
  const a = await rpc("vault_init", { p_kdf: kdf, p_key_check: wrapped });
  if (a?.status === "exists") {
    Object.assign(setup, { epoch: a.epoch, kdf: a.kdf, wrapped: a.key_check });
    return openVault(passphrase);
  }
  if (a?.status !== "ok") throw oddAnswer();
  Object.assign(setup, { epoch: a.epoch, kdf, wrapped, keys });
}
export async function openVault(passphrase) {
  const { kdf, wrapped } = setup;
  setup.keys = await openVaultKeys(await deriveKek(passphrase, kdf), wrapped);
}
// Sync is on but this phone has lost its keys.
export async function unlock(passphrase) {
  const { kdf, wrapped } = await db.syncstate.get("config");
  const keys = await openVaultKeys(await deriveKek(passphrase, kdf), wrapped);
  await db.syncstate.put({ id: "keys", ...keys });
  return syncNow();
}

// What a merge would do, worked out without changing anything here or there.
export async function preview() {
  await tend();
  const ctx = { epoch: setup.epoch };
  const items = { phone: await db.items.count(), cloud: 0, same: 0, different: 0 };
  const photos = { phone: await db.photos.count(), cloud: 0, same: 0, different: 0 };
  let unreadable = 0;
  for (let at = 0; ; ) {
    const page = await call(ctx, "pull_items", { p_after: at, p_limit: PAGE });
    if (!Array.isArray(page.rows)) throw oddAnswer();
    for (const row of page.rows) {
      if (!wholeRev(row?.rev) || row.rev <= at) throw oddAnswer();
      at = row.rev;
      let c = null;
      try {
        c = readPayload(await openRow(setup.keys, "item", row.id, row.data), row.id);
      } catch {}
      if (!c) unreadable++;
      if (!c?.d) continue;
      const s = await snap(row.id);
      if (!s.it) items.cloud++;
      else if ((await localHash(s)) === (await hashOf(c))) items.same++;
      else items.different++;
      for (const k of c.d.photoIds) {
        const have = await db.photos.get(k);
        if (!have) photos.cloud++;
        else if (have.sha256 === c.p[k]) photos.same++;
        else photos.different++;
      }
    }
    if (!page.more) break;
    if (!page.rows.length) throw oddAnswer();
  }
  items.phone -= items.same + items.different;
  photos.phone -= photos.same + photos.different;
  return { items, photos, unreadable };
}

export async function enable() {
  const { keys, ...binding } = setup;
  if (!keys) throw new CloudError("needs-passphrase");
  await db.transaction("rw", TABLES(), async () => {
    await db.outbox.clear();
    await db.syncrow.clear();
    for (const id of ["cursor", "audit", "status", "usage", "reset"]) await db.syncstate.delete(id);
    await db.syncstate.put({ id: "config", ...binding, enabled: true, on: uid() });
    await db.syncstate.put({ id: "keys", ...keys });
    const queue = [],
      need = [];
    const entry = (kind, key, at, item) =>
      queue.push({ kind, key, op: "put", stamp: uid(), at, ...(item && { item }) });
    const made = new Map();
    await db.items.each((r) => {
      made.set(r.id, r.created || 0);
      entry("item", r.id, r.created || 0);
    });
    await db.photos.each((r) => {
      if (r.blob) entry("photo", r.id, made.get(r.item) || 0, r.item);
      else need.push({ kind: "photo", key: r.id, need: 1, item: r.item });
    });
    await db.outbox.bulkPut(queue);
    await db.syncrow.bulkPut(need);
  });
  setup = null;
  // Not awaited: the first run can be long, and its progress is in `status`.
  if (started) syncNow();
  else start();
}

// Resolves with how many changes had not been sent. They stay on this phone.
export const turnOff = () =>
  db.transaction("rw", TABLES(), async () => {
    const waiting = await db.outbox.where("[kind+key]").between(["item", Dexie.minKey], ["item", Dexie.maxKey]).count();
    const config = await db.syncstate.get("config");
    await db.outbox.clear();
    await db.syncrow.clear();
    for (const id of ["cursor", "audit", "status", "usage", "keys"])
      await db.syncstate.delete(id);
    await db.syncstate.put({ id: "config", enabled: false, email: config?.email });
    return waiting;
  });

// Deletes everything in the cloud, then turns sync off. Local data is untouched.
// epoch   the vault the owner was shown when they confirmed. No other vault is
//         ever deleted, however often this is tried or whatever happens between.
export async function resetCloud(epoch, onProgress) {
  const s = await cloud.currentSession();
  if (!s) throw new CloudError("signed-out");
  const owner = s.user.id;
  const config = await db.syncstate.get("config");
  if (config?.enabled && config.owner !== owner) throw new CloudError("other-account");
  const replaced = async () => {
    await db.syncstate.delete("reset");
    throw new CloudError("cloud-reset");
  };
  if (!epoch || (config?.enabled && config.epoch !== epoch)) throw new CloudError("cloud-reset");
  // An unfinished reset was of another vault, so that one has been replaced and
  // the owner may not know. Say so once; confirming again is then deliberate.
  const begun = await db.syncstate.get("reset");
  const again = begun?.owner === owner;
  if (again && begun.epoch !== epoch) await replaced();
  // True while the cloud still holds this vault, false once it holds none.
  const ours = async () => {
    const at = (await rpc("vault_open")).epoch;
    if (at && at !== epoch) await replaced();
    return !!at;
  };
  // With no vault there, only a reset this phone began can be called finished.
  if (!(await ours()) && !again) throw new CloudError("cloud-reset");
  await db.syncstate.put({ id: "reset", owner, epoch });
  // Off first, so this phone's own run cannot add objects while they go.
  const waiting = await turnOff();
  await running;
  setup = null;
  const folder = folderOf({ owner, epoch });
  for (let i = 0, gone = 0; await ours(); i++) {
    if (i > 2000) throw oddAnswer();
    const page = await cloud.list(folder, 100, 0);
    if (!Array.isArray(page)) throw oddAnswer();
    if (page.length) {
      if (!(await ours())) break;
      await cloud.remove(page.map((o) => folder + "/" + o.name));
      onProgress?.((gone += page.length));
      continue;
    }
    const a = await rpc("vault_reset", { p_epoch: epoch });
    if (a?.status === "ok" || (a?.status === "epoch" && a.epoch === null)) break;
    if (a?.status !== "objects_exist") await replaced();
  }
  await db.syncstate.delete("reset");
  await cloud.flushEgress();
  return waiting;
}

export const markSeen = () => db.synclog.filter((r) => !r.seen).modify({ seen: true });
