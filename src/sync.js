// Optional cloud copy. The phone's database stays the source of truth: every
// change commits locally first and is queued in `outbox`; this module moves it.
// Loaded only once the owner has asked for sync.
//
// Everything the server says is a hint except what opens under the vault keys.
//
// syncstate  config  { enabled, paused, on, owner, email, epoch, kdf, wrapped, origin }
//            keys    { enc, mac }          non-extractable CryptoKeys
//            cursor  { at, app }           last revision pulled
//            status  { state, reason, at, next, hold, tries, limits, step, done, total }
//            usage   the server's figures  audit { at }
//            reset   { owner, epoch }      a cloud reset begun and not known done
// syncrow    item    { rev, r, hash, p, dead, sent, top, v, skip, soft }
//            photo   { need, item, bad, why, tries, next }   still to be downloaded
// outbox     item    + { sealed, r, h, p } sealed once, resent byte for byte
//            photo   op "del" waits `tuning.linger` from `at` before it is sent;
//                    + { unsent } if it was deleted before it had been sent
//            any     + { aside }           set aside until it changes again
// synclog    { time, text, code, key, seen }
//
// Off has two forms. `paused` keeps all of the above and the queue goes on
// filling, so that turning on again just carries on. Without it nothing is kept.
//
// `p` maps the photo ids of the version last agreed with the cloud to their
// hashes: a photo in it is never left out because its row went missing here.
// `r` is the highest row revision known to have been the cloud's. Revisions
// this phone sealed but never had confirmed are kept apart in `top` and `sent`:
// counting them as seen would make another phone's genuine edit look replayed.
import Dexie from "dexie";
import { db, uid, revision, mark, onMark, onHalt, cloudPut, cloudDrop } from "./data";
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
  // How long a deleted photo stays in the cloud, in case another phone that has
  // not received it yet turns out to have edited the item.
  linger: 30 * 86400000,
  // Gaps between looks for a photo that could not be had.
  absent: [60000, 300000, 1800000, 7200000, 21600000, 86400000],
};
// Raise it when the sealed item payload changes in a way older apps must not
// write over. They then leave the item alone.
const FORMAT = 1;
const PAGE = 100;
// Pages of unfinished uploads looked at in one run: more than there can be rows.
const PENDING_PAGES = 50;
const AUDIT = 86400000;
const ID = /^[A-Za-z0-9_-]{1,64}$/;
const HASH = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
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
  // Full: the oldest go, and those the owner has read before any other.
  for (const read of [true, false]) {
    const extra = (await db.synclog.count()) - 500;
    if (extra <= 0) return;
    const old = db.synclog.orderBy("n").filter((r) => !!r.seen === read);
    await db.synclog.bulkDelete(await old.limit(extra).primaryKeys());
  }
}
const quote = (s) => "“" + String(s || "Unnamed").slice(0, 80) + "”";
const many = (n, word) => n + " " + word + (n === 1 ? "" : "s");
const bytesOf = async (blob) => new Uint8Array(await blob.arrayBuffer());
// Photo ids come from outside, and one may be the name of an inherited property.
const has = (p, k) => !!p && Object.hasOwn(p, k);
const wholeRev = (n) => Number.isSafeInteger(n) && n > 0;
const oddAnswer = () => new CloudError("server");
const rowsOf = (kind) =>
  db.syncrow.where("[kind+key]").between([kind, Dexie.minKey], [kind, Dexie.maxKey]);

// Before every request of a run: sync may have been switched off since the last.
async function current(ctx) {
  if (backupBusy() || ctx.signal?.aborted) throw new Halt();
  if (!ctx.on) return;
  const c = await db.syncstate.get("config");
  if (!c?.enabled || c.on !== ctx.on || ctx.signal.aborted) throw new Halt();
}
async function call(ctx, name, args) {
  await current(ctx);
  const r = await rpc(name, { ...args, p_epoch: ctx.epoch }, ctx.signal);
  if (r?.status === "epoch") throw new CloudError("cloud-reset");
  if (typeof r?.status !== "string") throw oddAnswer();
  return r;
}
// The epoch becomes part of storage names, so nothing but a UUID is accepted.
async function vaultOpen(signal) {
  const o = await rpc("vault_open", {}, signal);
  if (!o || (o.epoch !== null && !UUID.test(o.epoch))) throw oddAnswer();
  return o;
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
const alike = (a = [], b = []) => a.length === b.length && a.every((x, i) => x === b[i]);
const shape = (rows) =>
  rows.map((r) => r.id + " " + r.sha256 + " " + !!r.blob).sort();
// Inside a transaction: has anything the decision relied on moved since?
async function unmoved(s) {
  const it = await db.items.get(s.id),
    entry = await db.outbox.get(["item", s.id]),
    sr = await db.syncrow.get(["item", s.id]);
  const rows = it ? await db.photos.where("item").equals(s.id).toArray() : [];
  return (
    !it === !s.it &&
    it?.v === s.it?.v &&
    !it?.photos === !s.it?.photos &&
    alike(it?.photoIds, s.it?.photoIds) &&
    alike(shape(rows), shape(s.rows)) &&
    entry?.stamp === s.entry?.stamp &&
    entry?.aside === s.entry?.aside &&
    sr?.rev === s.sr?.rev &&
    sr?.r === s.sr?.r &&
    sr?.hash === s.sr?.hash &&
    sr?.dead === s.sr?.dead
  );
}
// Puts back the rows of listed photos the cloud is known to have, to be
// downloaded again. True if the item must be looked at afresh.
async function mend(ctx, s) {
  const have = new Set(s.rows.map((r) => r.id));
  const lacking = (s.it?.photoIds || []).filter((k) => !have.has(k) && has(s.sr?.p, k));
  if (!lacking.length) return false;
  let n = 0;
  await commit(ctx.on, async () => {
    if (!(await unmoved(s))) return void n++;
    for (const id of lacking) {
      if (await db.photos.get(id)) continue;
      await db.photos.put({ id, item: s.id, bytes: 0, sha256: s.sr.p[id] });
      await db.outbox.delete(["photo", id]);
      await db.syncrow.put({ kind: "photo", key: id, need: 1, item: s.id });
      n++;
    }
    if (n)
      await log(
        many(n, "photo") + " of " + quote(s.it.name) + (n === 1 ? " was" : " were") +
          " missing on this phone and will be downloaded again.",
        "photo-back",
        s.id,
      );
  });
  return n > 0;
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
// Unknown fields count as that too: dropping them would lose them for good the
// next time this phone wrote the item back.
async function readPayload(b, id) {
  try {
    if (!(b.v <= FORMAT) || !wholeRev(b.v) || !wholeRev(b.r) || !Number.isFinite(b.t))
      return null;
    if (Object.keys(b).sort().join() !== "d,p,r,t,v") return null;
    if (b.p === null || typeof b.p !== "object" || Array.isArray(b.p)) return null;
    if (b.d === null) return Object.keys(b.p).length ? null : { r: b.r, ...GONE };
    const d = checkRow("items", b.d);
    if (new Set(d.photoIds).size !== d.photoIds.length) return null;
    if (d.id !== id || Object.keys(b.p).length !== d.photoIds.length) return null;
    if ((await contentHash(d)) !== (await contentHash(b.d))) return null;
    const p = Object.create(null);
    for (const k of d.photoIds) {
      if (!ID.test(k) || !has(b.p, k) || !HASH.test(b.p[k])) return null;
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
async function settle(ctx, row, pulled, again) {
  const id = String(row.id);
  try {
    for (let i = 0; i < 8; i++) {
      if (typeof row.id === "string") await finishMove(row.id);
      const s = await snap(id);
      if (await mend(ctx, s)) continue;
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
  } catch (e) {
    if (!unusable(e)) throw e;
    return shelve(ctx, row, id, pulled, again);
  }
  throw new CloudError("server");
}
// Faults of the row itself, which trying again would only repeat. Connection,
// limit, storage and database trouble is not listed, so it still stops the run.
const unusable = (e) =>
  (e?.name === "SyncCryptoError" && e.code === "invalid") ||
  ["PhotoListError", "BackupError", "TypeError", "RangeError", "DataError", "ConstraintError", "DataCloneError"].includes(e?.name);
// Sets such a row aside so the rest can go on. The first time it is only looked
// at again after the other rows, in case one of those was in its way: a photo
// can move from one item to another, and the two rows arrive in either order.
const shelve = (ctx, row, id, pulled, again) =>
  commit(ctx.on, async () => {
    const key = ["item", id];
    const sr = await db.syncrow.get(key);
    await db.syncrow.put({ ...sr, kind: "item", key: id, skip: row.rev, soft: again ? undefined : 1 });
    if (await db.outbox.get(key)) await db.outbox.update(key, { aside: "unapplied" });
    if (again)
      await log(
        "The cloud copy of " + quote((await db.items.get(id))?.name || "an item") +
          " could not be used on this phone. It was left alone and will be tried again after an app update.",
        "unapplied",
        id,
      );
    if (pulled) await db.syncstate.put({ id: "cursor", at: row.rev, app: APP });
  });
// Looks once more at a row the cursor has already passed.
async function revisit(ctx, id, rev) {
  const page = await call(ctx, "pull_items", { p_after: rev - 1, p_limit: 1 });
  const row = page.rows?.[0];
  // Changed since: its new revision is still ahead of the cursor.
  if (row?.id === id && row.rev === rev) await settle(ctx, row, false, true);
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
  // Deleted here means there is a record of it. An item that is merely missing
  // must never turn into a deletion.
  const deleted = !it && (entry?.op === "del" || !!sr?.dead);
  const missing = !it && !deleted;
  // Set aside while the cloud's row could not be used, which it now can be.
  const unaside = async () => {
    const e = await db.outbox.get(key);
    if (e?.aside === "newer" || e?.aside === "unapplied")
      await db.outbox.update(key, { aside: undefined });
  };
  if (!ID.test(id))
    return () => log("A cloud entry with an invalid name was ignored.", "damaged", id);

  // Written by a newer app. Its revision is noted only as one to look at again,
  // never as one to write over.
  const leave = async () => {
    await log(
      "The cloud copy of " + (it ? title : "an item") + " needs a newer version of HoloVault. It was left alone.",
      "newer",
      id,
    );
    await db.syncrow.put({ ...sr, kind: "item", key: id, skip: row.rev, soft: undefined });
    if (entry) await db.outbox.update(key, { aside: "newer" });
  };
  let body;
  try {
    body = await openRow(ctx.keys, "item", id, row.data);
  } catch (e) {
    if (e?.code === "newer") return leave;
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
      if (missing) return;
      await db.syncrow.put({ r: 0, ...sr, kind: "item", key: id, rev: row.rev, skip: undefined, soft: undefined });
      if (!entry) await mark("item", id, it ? "put" : "del");
      else await unaside();
    };
  }

  const c = await readPayload(body, id);
  if (!c) return leave;
  c.hash = await hashOf(c);
  const live = !!c.d;
  const mine = await localHash(s);
  const ours = !!sr?.sent?.includes(row.data.n);
  // The same number on different content that is not ours: another phone wrote
  // it without having seen this phone's version, so both have changed.
  const fork = !ours && !!sr?.r && c.r === sr.r && c.hash !== sr.hash;
  if (!ours && sr?.r && c.r < sr.r)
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
      p: c.p,
      dead: !live,
      sent: [],
      top: Math.max(sr?.top || 0, c.r),
      ...more,
    });
  // Photos the cloud's version lists that this phone deleted before the cloud
  // had them. Nobody can send those now, so they come off the item again.
  let unsendable = [];
  for (const k of c.d?.photoIds || [])
    if ((await db.outbox.get(["photo", k]))?.unsent) unsendable.push(k);
  if (unsendable.length) unsendable = await unreachable(ctx, unsendable);
  async function strip() {
    const now = await db.items.get(id);
    const off = unsendable.filter((k) => now?.photoIds?.includes(k));
    if (!off.length) return;
    await db.photos.bulkDelete(off);
    await forgetPhotos(off);
    // Whatever was registered for them is still to be cleared from the cloud.
    for (const k of off) await mark("photo", k, "del", id);
    await db.items.put({ ...now, photoIds: now.photoIds.filter((k) => !off.includes(k)), v: revision(now) + 1 });
    await mark("item", id, "put");
    await log(
      many(off.length, "photo") + " of " + quote(now.name) + (off.length === 1 ? " was" : " were") +
        " deleted on this phone before reaching the cloud and could not be brought back.",
      "photo-gone",
      id,
    );
  }
  const reseal = () =>
    db.outbox.update(key, { sealed: undefined, r: undefined, h: undefined, p: undefined });
  // The server's own deleted flag must agree with what was authenticated.
  const act = (run) => async () => {
    await run();
    await unaside();
    await strip();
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
  if (!ours && sr?.r === c.r && !fork && !(missing && live))
    return act(() => db.syncrow.put({ ...sr, rev: row.rev, skip: undefined, soft: undefined }));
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
  if (!missing && (ours || (sr?.hash === c.hash && (it || entry))))
    return act(async () => {
      await accept();
      if (entry) await reseal();
      else await mark("item", id, it ? "put" : "del");
    });
  // Photos held only here, that the cloud's version has dropped. Another phone
  // gave up waiting for them, so following it would lose the only copy.
  let unsent = false;
  if (it && live)
    for (const p of s.rows)
      if (p.blob && !has(c.p, p.id) && (await db.outbox.get(["photo", p.id]))?.op === "put")
        unsent = true;
  // Changed back to what was last agreed, after sending something else that may
  // have been received: the other phone's edit was made on top of that.
  const undone = !!entry && !!sr?.sent?.length;
  // Nothing changed here since the last sync: follow the cloud. That includes an
  // item that has gone missing here without anyone deleting it.
  if (missing || (!fork && !unsent && (it ? sr?.hash === mine && !undone : !entry)))
    return act(async () => {
      if (live) {
        const { v } = await take(c, sr?.v);
        await accept({ v });
        if (missing && sr?.r)
          await log(quote(c.d.name) + " was missing on this phone and was brought back from the cloud copy.", "back", id);
        else if (sr?.dead)
          await log(quote(c.d.name) + " had been deleted and was brought back by another phone.", "returned", id);
      } else {
        const { v, gone } = await cloudDrop(id);
        await forgetPhotos(gone);
        await accept({ v });
        if (it) await log(title + " was deleted on another phone.", "deleted", id);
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
  // Photos this phone lists but never received. Try for them now, then find out
  // which can still come: the phone that had them may have deleted them for good.
  const absent = s.rows.filter((r) => !r.blob).map((r) => r.id);
  let never = [];
  if (absent.length) {
    if (!ctx.fetched.has(id)) {
      ctx.fetched.add(id);
      await fetchPhotos(ctx, absent, true);
      return null;
    }
    // One that never reached the cloud cannot come from the phone that let go of
    // it. Any other phone still holding it unsent keeps it: see `unsent` above.
    never = await unreachable(ctx, absent);
  }
  const lament = (n) =>
    many(n, "photo") + " of " + title + (n === 1 ? " was" : " were") +
    " deleted on another phone before this phone received " + (n === 1 ? "it" : "them") +
    " and could not be recovered.";
  if (!live)
    return act(async () => {
      await accept();
      if (never.length) {
        await db.photos.bulkDelete(never);
        await forgetPhotos(never);
        const photoIds = it.photoIds.filter((k) => !never.includes(k));
        if (photoIds[0] !== it.photoIds[0]) await db.thumbs.delete(id);
        await db.items.put({ ...it, photoIds, v: revision(it) + 1 });
        await log(lament(never.length), "photo-gone", id);
      }
      await mark("item", id, "put");
      await queuePhotos(s.rows);
      await log(
        title + (sr ? " was deleted on another phone but edited on this one." : " was deleted from the cloud but is on this phone.") + " It was kept and will be sent again.",
        "kept",
        id,
      );
    });

  // Edit against edit: the cloud version keeps the id, ours becomes a copy.
  const copyId = uid(),
    rows = [],
    pics = await photosOf(it);
  for (const p of pics)
    if (p.blob)
      rows.push(
        p.row
          ? { ...p.row, id: uid(), item: copyId, was: p.id }
          : { ...(await photoRow(copyId, uid(), p.blob)), was: p.id },
      );
    else if (!has(c.p, p.id) && !never.includes(p.id))
      // Only our version lists it, so it goes along under its own id and can
      // still be downloaded.
      rows.push({ ...p.row, item: copyId, was: p.id });
  const lost = pics.filter((p) => never.includes(p.id) && !has(c.p, p.id)).length,
    short = pics.length - rows.length - lost;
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
    for (const r of rows)
      if (r.blob) await mark("photo", r.id, "put", copyId);
      else await db.syncrow.put({ kind: "photo", key: r.id, need: 1, item: copyId });
    const { v, gone } = await take(c, sr?.v);
    // Photos only our version listed may already have been uploaded.
    for (const k of gone) if (!absent.includes(k)) await mark("photo", k, "del", copyId);
    await accept({ v });
    await db.outbox.delete(key);
    await log(
      title + " was different on two phones. Both versions were kept: yours is saved as a conflict copy to review." +
        (short ? " " + many(short, "photo") + " could not be copied because this phone never received " + (short === 1 ? "it." : "them.") : "") +
        (lost ? " " + lament(lost) : ""),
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
    if (!page.more) break;
    if (!page.rows.length) throw oddAnswer();
  }
  const soft = [];
  await rowsOf("item").each((r) => r.soft && soft.push([r.key, r.skip]));
  for (const [id, rev] of soft) await revisit(ctx, id, rev);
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
    if (await mend(ctx, s)) continue;
    const del = !s.it,
      title = quote(s.it?.name);
    // Never delete from the cloud merely because a row is missing here.
    if (del && entry.op !== "del") {
      await drop(ctx, entry);
      if (sr?.rev && !sr.dead) await revisit(ctx, id, sr.rev);
      return;
    }
    // Never sent, so there is nothing in the cloud to delete.
    if (del && !sr?.rev && !sr?.sent?.length) return drop(ctx, entry);
    if (!del && ctx.full.has("items") && (!sr?.rev || sr.dead)) return;
    if (!del && ctx.full.has("rows") && !sr?.rev) return;
    if (Array.isArray(s.it?.photos))
      return setAside(ctx, entry, "photo", "The photos of " + title + " could not be prepared, so the item is only on this phone.");

    if (!entry.sealed) {
      // One added since this run listed the queue: it goes ahead of the item too.
      if (!ctx.itemsFirst)
        for (const { id: k, blob } of s.rows) {
          if (!blob || ctx.full.has("photos")) continue;
          const e = await db.outbox.get(["photo", k]);
          if (e?.op === "put" && !e.aside) await pushPhoto(ctx, e);
        }
      const r = Math.max(sr?.r || 0, sr?.top || 0) + 1;
      let sealed, h, p, lost;
      try {
        const c = contentOf(s);
        ({ lost, p } = c);
        h = await hashOf(c);
        sealed = await sealRow(ctx.keys, "item", id, { v: FORMAT, r, t: Date.now(), d: c.d, p });
      } catch (e) {
        if (e?.code !== "invalid") throw e;
        return setAside(ctx, entry, "item-size", title + " is too large or holds a value that cannot be sent. It is only on this phone.");
      }
      const saved = await commit(ctx.on, async () => {
        if (!(await unmoved(s))) return false;
        if (lost) await log(many(lost, "photo") + " listed by " + title + " cannot be found on this phone.", "photo-lost", id);
        await db.outbox.update(["item", id], { sealed, r, h, p });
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
      Object.assign(entry, { sealed, r, h, p });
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
      // "Never had it" cannot be true of an item the cloud has confirmed, and may
      // stop being true of one that was sent. So the deletion stays on record
      // either way, and an older version turning up later is refused as stale.
      const unknown = del && a.rev === null;
      if (!unknown && !wholeRev(a.rev)) throw oddAnswer();
      await commit(ctx.on, async () => {
        const now = await db.syncrow.get(["item", id]);
        await db.syncrow.put({
          ...now,
          rev: unknown ? now?.rev : a.rev,
          r: entry.r,
          hash: entry.h,
          p: entry.p,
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
  throw new CloudError("server");
}

// ---- Push photos -------------------------------------------------------------
// The epoch keeps a phone that has missed a reset out of the new vault's photos.
const folderOf = ({ owner, epoch }) => owner + "/" + epoch;
const pathOf = (ctx, id) => folderOf(ctx) + "/" + id;
const buryPhoto = (ctx, id) =>
  call(ctx, "push_photo", { p_id: id, p_bytes: null, p_sha256: null, p_deleted: true });
async function clearPhoto(ctx, id) {
  for (let i = 0; i < 3; i++) {
    await current(ctx);
    await cloud.remove([pathOf(ctx, id)], ctx.signal);
    const a = await buryPhoto(ctx, id);
    if (a.status === "ok") return;
    if (a.status !== "object_exists") break;
  }
  throw oddAnswer();
}

// info: what the registry said about this id a moment ago, if it was asked.
// True if there was no room for it.
async function pushPhoto(ctx, entry, info) {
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
  // Sealing is repeatable, so the registry's hash says whether the cloud holds
  // exactly this photo.
  const sha256 = await sha256hex(sealed);
  if (info?.uploaded && !info.deleted && info.sha256 === sha256 && info.bytes === sealed.length)
    return drop(ctx, entry);
  let refused = false;
  for (let i = 0; i < 4; i++) {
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
      // Removing photos makes room for bytes, but never for more entries.
      ctx.tight = a.reason === "photo_bytes";
      return true;
    }
    // Another item list may rely on what is there, so it is not ours to delete.
    if (a.status === "conflict" && a.uploaded !== false)
      return setAside(ctx, entry, "photo-differs", "The cloud already holds a different photo in place of one of " + title + "." + only);
    if (a.status === "conflict" || a.status === "object_exists") {
      // Never finished, or left behind with nothing referring to it.
      await clearPhoto(ctx, id);
      continue;
    }
    if (a.status !== "ok") throw oddAnswer();
    if (!a.uploaded) {
      // Refused before, and registering again did not explain it.
      if (refused) {
        uploadTrouble = true;
        throw oddAnswer();
      }
      await current(ctx);
      try {
        await cloud.upload(pathOf(ctx, id), sealed, ctx.signal);
      } catch (e) {
        if (e.status === 413 || e.status === 415)
          return setAside(ctx, entry, "photo-size", "A photo of " + title + " is too large for the cloud copy." + only);
        // 409: an earlier attempt landed. 403, after a fresh token as well: the
        // row may no longer be waiting, which registering again will explain.
        if (e.status === 403) {
          refused = true;
          continue;
        }
        if (e.status !== 409) {
          uploadTrouble = e.code !== "aborted";
          throw e;
        }
      }
      const m = await call(ctx, "mark_photo_uploaded", { p_id: id });
      if (m.status === "missing") continue;
      if (m.status !== "ok" || m.bytes !== sealed.length) {
        await clearPhoto(ctx, id);
        continue;
      }
      // It had reserved the largest size, so there is more room than before.
      if (ctx.full.has("photos")) ctx.freed = true;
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

// ids: up to a few hundred at a time, so the answers never pile up.
async function statusOf(ctx, ids) {
  const out = new Map();
  for (let o = 0; o < ids.length; o += 500) {
    const a = await call(ctx, "photo_status", { p_ids: ids.slice(o, o + 500) });
    if (a.status !== "ok" || !Array.isArray(a.rows)) throw oddAnswer();
    for (const r of a.rows) out.set(r.id, r);
  }
  return out;
}

// Which of these photos the cloud cannot supply. An upload may have finished
// without being confirmed, so that is put right before giving one up.
async function unreachable(ctx, ids) {
  const known = await statusOf(ctx, ids);
  const out = [];
  for (const id of ids) {
    const info = known.get(id);
    if (info?.uploaded && !info.deleted) continue;
    if (info && !info.deleted) {
      const m = await call(ctx, "mark_photo_uploaded", { p_id: id });
      if (m.status === "ok" && m.bytes === info.bytes) continue;
    }
    out.push(id);
  }
  return out;
}

// A registered photo reserves the largest size until its upload is confirmed.
// Gives back what a lost phone, or one that turned sync off, left reserved.
async function reclaim(ctx) {
  const listed = new Set();
  await db.items.each((it) => it.photoIds?.forEach((k) => listed.add(k)));
  const met = new Set();
  let freed = 0;
  try {
    for (let after = null, more = true, n = 0; more && n < PENDING_PAGES; n++) {
      const page = await call(ctx, "pending_photos", { p_after: after, p_limit: 500 });
      if (page.status !== "ok" || !Array.isArray(page.rows)) throw oddAnswer();
      if (page.more && !page.rows.length) throw oddAnswer();
      for (const { id, age } of page.rows) {
        // Must move forward. The order is the database's own, which a comparison
        // here would get wrong, but no id may come round twice.
        if (typeof id !== "string" || met.has(id)) throw oddAnswer();
        met.add(id);
        after = id;
        // Listed: this phone or the one that has the image will send it. Recent:
        // another phone may be sending it now, ahead of the item that lists it.
        if (!ID.test(id) || listed.has(id) || !(age > tuning.abandoned)) continue;
        // Deleted here: that has its own time to wait.
        if ((await db.outbox.get(["photo", id]))?.op === "del") continue;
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
  for (let o = 0; o < ids.length; o += 500) {
    const batch = ids.slice(o, o + 500);
    const known = await statusOf(ctx, batch);
    const absent = batch.filter((k) => !known.get(k)?.uploaded || known.get(k).deleted);
    if (!absent.length) continue;
    await commit(ctx.on, async () => {
      for (const id of absent) {
        const row = await db.photos.get(id);
        if (row?.blob && !(await db.outbox.get(["photo", id])))
          await mark("photo", id, "put", row.item);
      }
    });
  }
  await commit(ctx.on, () => db.syncstate.put({ id: "audit", at: Date.now() }));
}

// Upload trouble on a weak connection must not hold back the small item rows.
let uploadTrouble = false;
async function push(ctx) {
  // The queue without its sealed envelopes, which stay in the database.
  const items = [],
    owned = new Map(),
    dels = [];
  let total = 0;
  await db.outbox.each(({ kind, key, op, at = 0, item, stamp, aside }) => {
    if (aside) return;
    const e = { kind, key, op, at, item, stamp };
    if (kind === "item") items.push(e);
    else if (op === "del") return void dels.push(e);
    else if (owned.has(item)) owned.get(item).push(e);
    else owned.set(item, [e]);
    total++;
  });
  if (!total && !dels.length) return;
  const byAge = (a, b) => a.at - b.at;
  items.sort(byAge);
  // Each item with its photos, then photos whose item has nothing to send.
  const units = items.map((e) => {
    const photos = owned.get(e.key) || [];
    owned.delete(e.key);
    return { id: e.key, photos };
  });
  for (const photos of owned.values()) units.push({ photos });
  for (const u of units) u.photos.sort(byAge);

  // Joining an existing copy queues every photo, though most are already there.
  // The registry is asked about the next few hundred at a time, in sending order.
  const order = units.flatMap((u) => u.photos);
  const unsent = [];
  let done = 0,
    next = 0,
    asked = 0,
    known = new Map();
  const step = () => ctx.step("push", ++done, total);
  const photos = async (list) => {
    for (const e of list) {
      if (next >= asked) {
        asked = next + 500;
        known = await statusOf(
          ctx,
          order.slice(next, asked).map((x) => x.key).filter((k) => ID.test(k)),
        );
      }
      next++;
      const info = known.get(e.key);
      // With no room left, one that is registered already has its space, and
      // finishing it gives some back.
      if (ctx.full.has("photos") && !(info && !info.deleted)) unsent.push(e);
      else if (await pushPhoto(ctx, e, info)) unsent.push(e);
      else step();
    }
  };
  // Photos before the item that lists them, so no other phone sees a gap.
  const itemsFirst = (ctx.itemsFirst = uploadTrouble);
  for (const u of units) {
    if (!itemsFirst) await photos(u.photos);
    if (!u.id) continue;
    await pushItem(ctx, u.id);
    step();
  }
  if (itemsFirst) for (const u of units) await photos(u.photos);
  uploadTrouble = false;
  // Those there was no room for, as far as there is now.
  const retry = async () => {
    if (!ctx.freed || !unsent.length) return;
    ctx.freed = false;
    ctx.full.delete("photos");
    while (unsent.length && !(await pushPhoto(ctx, unsent[0]))) unsent.shift();
  };
  await retry();
  // Deleted photos wait, unless the space is needed now.
  dels.sort(byAge);
  const early = [];
  // Another phone may have brought an item back since this run began.
  if (dels.some(ripe) || (unsent.length && ctx.tight && dels.length)) await pull(ctx);
  for (const e of dels) {
    if (ripe(e)) await pushRemoval(ctx, e);
    // The clock was wrong when it was marked: count from now.
    else if (e.at > Date.now() + 60000)
      await commit(ctx.on, async () => {
        const k = [e.kind, e.key];
        if ((await db.outbox.get(k))?.stamp === e.stamp) await db.outbox.update(k, { at: Date.now() });
      });
    if (!ripe(e)) early.push(e);
  }
  await retry();
  // The oldest first, and no more of them than it takes.
  for (const e of early) {
    if (!unsent.length || !ctx.tight) break;
    await pushRemoval(ctx, e);
    await retry();
  }
}
const ripe = (e) => Date.now() - (e.at || 0) >= tuning.linger;

// ---- Photo downloads ----------------------------------------------------------
// Looked for and not had: try again later, and less often each time.
const later = (ctx, id, item, why, more) =>
  commit(ctx.on, async () => {
    const now = await db.syncrow.get(["photo", id]);
    if ((await db.photos.get(id))?.blob) return;
    const gaps = tuning.absent,
      tries = (now?.tries || 0) + 1;
    await db.syncrow.put({
      ...now, kind: "photo", key: id, need: 1, item, why, tries,
      next: Date.now() + gaps[Math.min(gaps.length, tries) - 1],
      ...more,
    });
  });
// "Sync now" looks at once. A date too far ahead means the clock has moved.
const ready = (ctx, n) => {
  const wait = (n?.next || 0) - Date.now();
  return ctx.manual || wait <= 0 || wait > tuning.absent[tuning.absent.length - 1];
};
// now: whether or not the photos are due another look.
async function fetchPhotos(ctx, ids, now) {
  if (!now) {
    const notes = await db.syncrow.bulkGet(ids.map((k) => ["photo", k]));
    ids = ids.filter((_, i) => ready(ctx, notes[i]));
  }
  if (!ids.length) return;
  const known = await statusOf(ctx, ids);
  for (const id of ids) {
    const row = await db.photos.get(id);
    if (!row || row.blob) {
      await commit(ctx.on, () => db.syncrow.delete(["photo", id]));
      continue;
    }
    const info = known.get(id);
    // Not there yet: the phone that holds it will send it.
    if (!info?.uploaded || info.deleted) {
      await later(ctx, id, row.item, "away");
      continue;
    }
    const wanted = await db.syncrow.get(["photo", id]);
    if (info.sha256 && wanted?.bad === info.sha256 && !ctx.manual) {
      await later(ctx, id, row.item, "damaged");
      continue;
    }
    if ((await cloud.egress()) + (Number(info.bytes) || 0) > tuning.downloads) {
      ctx.full.add("downloads");
      return;
    }
    await current(ctx);
    let bytes = null;
    try {
      // Only a source of bytes. Hosted Storage can replay an object it no longer
      // holds, so a download says nothing about what exists there; the key and
      // the hash in the item's own sealed row decide whether it is used.
      bytes = await openPhoto(ctx.keys, id, await cloud.download(pathOf(ctx, id), ctx.signal));
    } catch (e) {
      if (e?.status === 404) {
        // A hint that the registry is wrong. The server decides: if the photo is
        // gone it clears the entry, so that the phone holding it sends it again.
        // object_exists means it is there after all, and anything else is no
        // answer. Either way another download now would only go the same way.
        const a = await buryPhoto(ctx, id);
        await later(ctx, id, row.item, a.status === "ok" ? "away" : "unclear");
        continue;
      }
      if (e?.code !== "tampered") throw e;
    }
    const good = bytes && isJpeg(bytes) && (await sha256hex(bytes)) === row.sha256;
    if (!good) {
      const bad = info.sha256 || true;
      await later(ctx, id, row.item, "damaged", { bad });
      if (wanted?.bad !== bad)
        await commit(ctx.on, async () =>
          log(
            "A photo of " + quote((await db.items.get(row.item))?.name) + " in the cloud was damaged or altered. It was not used.",
            "photo-damaged",
            row.item,
          ),
        );
      continue;
    }
    await commit(ctx.on, async () => {
      const now = await db.photos.get(id);
      if (!now || now.blob || now.sha256 !== row.sha256) return;
      const blob = new Blob([bytes], { type: "image/jpeg" });
      await db.photos.put({ ...now, blob, bytes: bytes.length });
      await db.syncrow.delete(["photo", id]);
    });
    ctx.got++;
  }
}
async function download(ctx) {
  const need = [];
  await rowsOf("photo").each((n) => {
    if (ready(ctx, n)) need.push({ key: n.key, item: n.item });
  });
  if (!need.length) return;
  // Newest items first.
  const made = new Map(need.map((n) => [n.item, -1])),
    owners = [...made.keys()];
  for (let o = 0; o < owners.length; o += 100)
    for (const it of await db.items.bulkGet(owners.slice(o, o + 100)))
      if (it) made.set(it.id, it.created || 0);
  need.sort((a, b) => made.get(b.item) - made.get(a.item));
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

async function work(config, manual, signal) {
  const session = await cloud.currentSession();
  if (!session) throw new CloudError("signed-out");
  if (session.user.id !== config.owner) throw new CloudError("other-account");
  const keys = await db.syncstate.get("keys");
  if (!keys?.enc || !keys.mac) throw new CloudError("needs-passphrase");
  await current({ on: config.on, signal });
  const open = await vaultOpen(signal);
  if (open.epoch !== config.epoch) throw new CloudError("cloud-reset");
  if (!sameKdf(open.kdf, config.kdf) || open.key_check !== config.wrapped)
    throw new CloudError("cloud-changed");
  let told = 0;
  const ctx = {
    on: config.on,
    signal,
    owner: config.owner,
    epoch: config.epoch,
    keys,
    manual,
    full: new Set(),
    fetched: new Set(),
    got: 0,
    pushed: false,
    tight: false,
    itemsFirst: false,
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

// Is there an entry another run could move now: not set aside, not over a limit
// and not a deletion that is still waiting?
async function movable(limits) {
  const items = new Set(
    (await queued("item").primaryKeys()).map(([, key]) => key),
  );
  const noPhotos = limits.includes("photos"),
    noItems = limits.includes("items") || limits.includes("rows");
  let any = false;
  await db.outbox
    .toCollection()
    .until(() => any)
    .each((e) => {
      if (e.aside) return;
      any =
        e.kind === "item"
          ? !noItems
          : e.op === "del"
            ? ripe(e) && !items.has(e.item)
            : !noPhotos;
    });
  return any;
}

// How much longer the cloud asked to be left alone. Asking sooner, by hand or
// not, only prolongs it.
const holdLeft = (status) => {
  const left = (status?.hold || 0) - Date.now();
  return left > 0 && left <= cloud.MAX_WAIT ? left : 0;
};
// The same for the calls that set sync up or turn it on again.
async function heed() {
  const wait = holdLeft(await db.syncstate.get("status"));
  if (wait) throw new CloudError("rate-limited", { wait });
}

async function once(manual, signal) {
  const config = await binding();
  if (!config?.enabled) return;
  if (backupBusy()) return schedule(15000);
  const before = await db.syncstate.get("status");
  if (!manual && before?.state === "blocked") return;
  const hold = holdLeft(before);
  if (hold) {
    if (before.state !== "waiting")
      await setStatus(config.on, { state: "waiting", reason: "rate-limited", next: before.hold }).catch(() => {});
    return schedule(hold);
  }
  if (!manual && before?.tries && before.next > Date.now())
    return schedule(before.next - Date.now());
  const { on } = config;
  try {
    await setStatus(on, { state: "syncing", step: "pull", done: 0, total: 0 });
    const limits = await work(config, manual, signal);
    await setStatus(on, {
      state: "idle",
      reason: null,
      at: Date.now(),
      tries: 0,
      next: 0,
      hold: 0,
      limits,
    });
    // What was marked before this is in the queue; what comes after sets it again.
    again = false;
    if (await movable(limits)) schedule(tuning.settle);
  } catch (e) {
    if (e instanceof Halt || e?.code === "aborted") {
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
    // An error's name and our own code only: never row content or server text.
    if (reason === "failed")
      console.error("Sync failed", e?.name, e instanceof CloudError ? e.code : "");
    const waits = WAITS.has(reason);
    const tries = waits ? 0 : (manual ? 0 : before?.tries || 0) + 1;
    const gaps = tuning.backoff;
    // A refusal we do not understand is not worth asking about often.
    const gap = gaps[Math.min(gaps.length - 1, reason === "failed" ? tries + 2 : tries - 1)];
    const asked = (!waits && e?.wait) || 0;
    const pause = waits
      ? 0
      : Math.max(Math.min(gaps[gaps.length - 1], gap * (0.8 + Math.random() * 0.4)), asked);
    await setStatus(on, {
      state: waits ? "blocked" : "waiting",
      reason,
      tries,
      next: waits ? 0 : Date.now() + pause,
      hold: asked && Date.now() + asked,
    }).catch(() => {});
    if (!waits) schedule(pause);
  } finally {
    await cloud.flushEgress().catch(() => {});
  }
}

// ---- Triggers --------------------------------------------------------------------
let running = null,
  follow = null,
  ctl = null,
  again = false,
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
  if (running) {
    if (!manual) return running;
    // However often it is asked for meanwhile, one more run answers it.
    return (follow ||= running.then(() => {
      follow = null;
      return run(true);
    }));
  }
  clearTimeout(timer);
  timer = null;
  ctl = new AbortController();
  const { signal } = ctl;
  const go = () => once(manual, signal);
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
      // Marked too late for that run to have noticed.
      if (again) schedule(tuning.settle);
      again = false;
    });
  return running;
}
// Resolves once no run is going and none will send anything more. Whatever made
// this necessary must already be in the database, or a new run could begin.
async function halt() {
  clearTimeout(timer);
  timer = null;
  while (running) {
    ctl.abort();
    await running;
  }
}
onHalt(halt);
export const syncNow = () => run(true);

let started = false;
export function start() {
  if (!started) {
    started = true;
    onMark(() => {
      if (running) again = true;
      else schedule(tuning.settle);
    });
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
const holds = (c) => c?.enabled === true || c?.paused === true;
const queued = (kind) =>
  db.outbox.where("[kind+key]").between([kind, Dexie.minKey], [kind, Dexie.maxKey]);
// Forgets this phone's place: keys, queue, cursor and every per-row note. The
// collection is not touched. What had been waiting is returned as a count.
// when      asked about the binding first: false leaves everything as it is
// leaving   run in the same transaction, for what else has to go
const discard = (text, code, { keepEmail = true, when, leaving } = {}) =>
  db.transaction("rw", TABLES(), async () => {
    const waiting = await queued("item").count();
    const config = await db.syncstate.get("config");
    if (when && !when(config)) return waiting;
    const { email } = config || {};
    const status = await db.syncstate.get("status");
    await leaving?.();
    await db.outbox.clear();
    await db.syncrow.clear();
    for (const id of ["cursor", "audit", "status", "usage", "keys", "config"])
      await db.syncstate.delete(id);
    if (keepEmail) await db.syncstate.put({ id: "config", enabled: false, email });
    if (holdLeft(status)) await db.syncstate.put({ id: "status", hold: status.hold });
    if (text) await log(text, code);
    return waiting;
  });
// The saved binding. One made with another project means nothing here, and must
// not be offered to this one. The same goes for a session.
async function binding() {
  await cloud.currentSession();
  const foreign = (c) => holds(c) && c.origin !== cloud.origin;
  const c = await db.syncstate.get("config");
  if (!foreign(c)) return c;
  await discard(
    "This version of HoloVault uses a different cloud project, so sync was turned off. Nothing on this phone was changed and nothing was sent.",
    "project",
    { when: foreign },
  );
  return db.syncstate.get("config");
}

// Between signing in and confirming, nothing about the vault is saved.
let setup = null;

const begin = () => void (started ? syncNow() : start());

async function open(session) {
  const kept = await binding();
  const o = await vaultOpen();
  if (kept?.paused) {
    const same =
      kept.owner === session.user.id &&
      kept.epoch === o.epoch &&
      sameKdf(kept.kdf, o.kdf) &&
      kept.wrapped === o.key_check;
    if (same) {
      const { paused, ...config } = kept;
      await db.transaction("rw", db.syncstate, async () => {
        // A restore may have dropped the place while the cloud was answering.
        const now = await db.syncstate.get("config");
        if (!now?.paused || now.on !== kept.on) throw new CloudError("server");
        await db.syncstate.put({ ...config, enabled: true, on: uid() });
      });
      begin();
      return { vault: "bound", email: session.user.email };
    }
    await discard(
      "The cloud copy is not the one this phone was syncing with, so sync has to be set up as if on a new phone. Items deleted here since then may come back.",
      "place",
    );
  }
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
  const config = await binding();
  const owner = config?.enabled ? config.owner : undefined;
  await heed();
  const s = await cloud.signIn(email, password, { owner });
  if (owner) {
    syncNow();
    return { vault: "bound", email: s.user.email };
  }
  return resume();
}
// The cloud vault the set-up screens are talking about, or null.
export const shownEpoch = () => setup?.epoch ?? null;
// Carries on with a sign-in that is still valid, or resolves with null. If sync
// was only paused and the cloud is as it was, that turns it on again: "bound".
export async function resume() {
  await binding();
  const s = await cloud.currentSession();
  if (!s) return null;
  await heed();
  try {
    return await open(s);
  } catch (e) {
    if (e.code === "not-owner") await cloud.signOut();
    if (e.code === "signed-out") return null;
    throw e;
  }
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
  await heed();
  const kdf = newKdf();
  const { keys, wrapped } = await createVaultKeys(await deriveKek(passphrase, kdf));
  const a = await rpc("vault_init", { p_kdf: kdf, p_key_check: wrapped });
  if (!UUID.test(a?.epoch)) throw oddAnswer();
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
  const config = await binding();
  if (!config?.enabled) throw new CloudError("project");
  const { kdf, wrapped } = config;
  const keys = await openVaultKeys(await deriveKek(passphrase, kdf), wrapped);
  await db.syncstate.put({ id: "keys", ...keys });
  return syncNow();
}

// What a merge would do, worked out without changing anything here or there.
// Each item and photo is counted once, however often it turns up while paging.
export async function preview() {
  await heed();
  await tend();
  const ctx = { epoch: setup.epoch };
  const seen = new Map(),
    bad = new Set();
  for (let at = 0; ; ) {
    const page = await call(ctx, "pull_items", { p_after: at, p_limit: PAGE });
    if (!Array.isArray(page.rows)) throw oddAnswer();
    for (const row of page.rows) {
      if (!wholeRev(row?.rev) || row.rev <= at) throw oddAnswer();
      at = row.rev;
      seen.delete(row.id);
      bad.delete(row.id);
      let c = null;
      try {
        c = await readPayload(await openRow(setup.keys, "item", row.id, row.data), row.id);
      } catch {}
      if (!c) bad.add(row.id);
      if (!c?.d) continue;
      const s = await snap(row.id);
      const as = !s.it ? "cloud" : (await localHash(s)) === (await hashOf(c)) ? "same" : "different";
      seen.set(row.id, { as, p: c.p });
    }
    if (!page.more) break;
    if (!page.rows.length) throw oddAnswer();
  }
  const tally = async (table, found) => {
    const n = { phone: 0, cloud: 0, same: 0, different: 0 };
    for (const as of found.values()) n[as]++;
    for (const key of await table.toCollection().primaryKeys()) if (!found.has(key)) n.phone++;
    return n;
  };
  const items = new Map(),
    photos = new Map();
  for (const [id, { as, p }] of seen) {
    items.set(id, as);
    for (const k of Object.keys(p)) {
      const have = await db.photos.get(k);
      photos.set(k, !have ? "cloud" : have.sha256 === p[k] ? "same" : "different");
    }
  }
  return {
    items: await tally(db.items, items),
    photos: await tally(db.photos, photos),
    unreadable: bad.size,
  };
}

export async function enable() {
  const { keys, ...bound } = setup;
  if (!keys) throw new CloudError("needs-passphrase");
  await db.transaction("rw", TABLES(), async () => {
    await db.outbox.clear();
    await db.syncrow.clear();
    for (const id of ["cursor", "audit", "status", "usage", "reset"]) await db.syncstate.delete(id);
    await db.syncstate.put({ id: "config", ...bound, origin: cloud.origin, enabled: true, on: uid() });
    await db.syncstate.put({ id: "keys", ...keys });
    // A few rows at a time: a photo row brings its image's handle with it.
    const inBatches = async (table, run) => {
      const keys = await table.toCollection().primaryKeys();
      for (let o = 0; o < keys.length; o += 100)
        await run(await table.bulkGet(keys.slice(o, o + 100)));
    };
    const entry = (kind, key, at, item) => ({ kind, key, op: "put", stamp: uid(), at, ...(item && { item }) });
    await inBatches(db.items, (rows) =>
      db.outbox.bulkPut(rows.map((r) => entry("item", r.id, r.created || 0))),
    );
    await inBatches(db.photos, async (rows) => {
      const made = new Map();
      for (const it of await db.items.bulkGet([...new Set(rows.map((r) => r.item))]))
        if (it) made.set(it.id, it.created || 0);
      await db.outbox.bulkPut(
        rows.filter((r) => r.blob).map((r) => entry("photo", r.id, made.get(r.item) || 0, r.item)),
      );
      await db.syncrow.bulkPut(
        rows.filter((r) => !r.blob).map((r) => ({ kind: "photo", key: r.id, need: 1, item: r.item })),
      );
    });
  });
  setup = null;
  // Not awaited: the first run can be long, and its progress is in `status`.
  begin();
}

// Pauses: nothing more is sent or received once this resolves, and the place is
// kept for turning on again. Resolves with how many changes had not been sent.
export async function turnOff() {
  ctl?.abort();
  await binding();
  const waiting = await db.transaction("rw", TABLES(), async () => {
    const config = await db.syncstate.get("config");
    if (config?.enabled) {
      await db.syncstate.put({ ...config, enabled: false, paused: true });
      const { at, hold } = (await db.syncstate.get("status")) || {};
      await db.syncstate.put({ id: "status", at, hold });
    }
    return queued("item").count();
  });
  await halt();
  uploadTrouble = false;
  return waiting;
}
// Leaves completely: signs out and keeps nothing about the cloud but the notes
// for the owner. Joining again later is joining as a new phone. The session goes
// together with the rest, so that being killed here cannot leave it behind.
export async function disconnect() {
  ctl?.abort();
  setup = null;
  let session;
  const waiting = await discard(null, null, {
    keepEmail: false,
    leaving: async () => void (session = await cloud.takeSession()),
  });
  await halt();
  uploadTrouble = false;
  await cloud.revoke(session);
  return waiting;
}

// Deletes everything in the cloud and forgets this phone's place in it. The
// collection here is untouched.
// epoch   the vault the owner was shown when they confirmed. No other vault is
//         ever deleted, however often this is tried or whatever happens between.
export async function resetCloud(epoch, onProgress) {
  const s = await cloud.currentSession();
  if (!s) throw new CloudError("signed-out");
  const owner = s.user.id;
  const config = await binding();
  if (holds(config) && config.owner !== owner) throw new CloudError("other-account");
  const replaced = async () => {
    await db.syncstate.delete("reset");
    throw new CloudError("cloud-reset");
  };
  if (!epoch || (holds(config) && config.epoch !== epoch)) throw new CloudError("cloud-reset");
  // An unfinished reset was of another vault, so that one has been replaced and
  // the owner may not know. Say so once; confirming again is then deliberate.
  const begun = await db.syncstate.get("reset");
  const again = begun?.owner === owner;
  if (again && begun.epoch !== epoch) await replaced();
  // True while the cloud still holds this vault, false once it holds none.
  const ours = async () => {
    const at = (await vaultOpen()).epoch;
    if (at && at !== epoch) await replaced();
    return !!at;
  };
  // With no vault there, only a reset this phone began can be called finished.
  if (!(await ours()) && !again) throw new CloudError("cloud-reset");
  await db.syncstate.put({ id: "reset", owner, epoch });
  // Off first, so this phone's own run cannot add objects while they go.
  ctl?.abort();
  const waiting = await discard();
  await halt();
  uploadTrouble = false;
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

// Whatever was left by a build for another project goes now, run or no run.
binding().catch(() => {});

// ns: the notes that were on screen. Any other is still to be read.
export const markSeen = (ns) => db.synclog.where("n").anyOf(ns).modify({ seen: true });
