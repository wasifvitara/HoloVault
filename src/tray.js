// What the live scanner has captured and not saved yet, kept in db.captures on
// this phone only: never backed up, never synced. A capture is several rows, so
// that listing the tray does not load the photos:
//   { id, n, taken, stamp, use, look, corners, scene, issues, thumbs }
//   { id: "part/<capture>/card", blob }     straightened, if a card was found
//   { id: "part/<capture>/frame", blob }    the whole frame, uncorrected
// n        place in the tray      taken    when the photo was taken last
// use      "card" or "frame": the photo that becomes the item's
// look, scene   the card and the whole frame, see lookOf(): so what was just
//          captured is known after a restart
// corners  where the card was, as shares of the frame, or null
// issues   { card, frame }: what quality.js found, per photo
// thumbs   { card, frame }: small copies    stamp    changes with every edit
import { db, uid } from "./data";
import { photoRow, addItemsWith } from "./media";

export const MAX_CAPTURES = 50;
const PART = "part/";
const part = (id, key) => PART + id + "/" + key;
// Capture ids start with a digit, so they all sort before the parts.
const rows = () => db.captures.where("id").below(PART);
export const listCaptures = async () => (await rows().toArray()).sort((a, b) => a.n - b.n);
export const captureBlob = async (id, use) => (await db.captures.get(part(id, use)))?.blob;

export class TrayFullError extends Error {
  name = "TrayFullError";
}

// shot: { card, frame, look, corners, scene }, card and frame each { blob, thumb,
// issues }, and card null if none was found.
const write = (id, n, { card, frame, look = null, corners = null, scene = null }) =>
  db.captures.bulkPut([
    {
      id,
      n,
      taken: Date.now(),
      stamp: uid(),
      use: card ? "card" : "frame",
      look,
      corners,
      scene,
      issues: { card: card?.issues || [], frame: frame.issues },
      thumbs: { ...(card && { card: card.thumb }), frame: frame.thumb },
    },
    ...(card ? [{ id: part(id, "card"), blob: card.blob }] : []),
    { id: part(id, "frame"), blob: frame.blob },
  ]);

// Adds a capture at the end of the tray and resolves with its place, from 1.
export const addCapture = (shot) =>
  db.transaction("rw", db.captures, async () => {
    const all = await listCaptures();
    if (all.length >= MAX_CAPTURES) throw new TrayFullError();
    await write(uid(), (all.at(-1)?.n || 0) + 1, shot);
    return all.length + 1;
  });

// A new photo for one capture, which keeps its place. If the capture has gone
// meanwhile the photo is added as a new one: a photo taken is never dropped.
export const retakeCapture = (id, shot) =>
  db.transaction("rw", db.captures, async () => {
    const row = await db.captures.get(id);
    if (!row) return addCapture(shot);
    await drop(id);
    await write(id, row.n, shot);
    return (await listCaptures()).findIndex((r) => r.id === id) + 1;
  });

const drop = async (id) => {
  await db.captures.where("id").startsWith(part(id, "")).delete();
  await db.captures.delete(id);
};
export const removeCapture = (id) => db.transaction("rw", db.captures, () => drop(id));
export const clearTray = () => db.captures.clear();

// Which of the two photos counts. Nothing happens if that one does not exist.
export const usePhotoOf = (id, use) =>
  db.transaction("rw", db.captures, async () => {
    const row = await db.captures.get(id);
    if (row?.thumbs[use]) await db.captures.put({ ...row, use, stamp: uid() });
  });

// Turns every capture into an item of its own and empties the tray, all in one
// transaction: a second tap, a retry or a restart finds either the tray and no
// items, or the items and no tray. template(i) gives the item of capture i.
// Resolves with how many items were added: 0 if there was nothing to save.
export async function saveTray(template) {
  const version = (list) => list.map((r) => r.id + r.stamp).join();
  for (;;) {
    const tray = await listCaptures();
    if (!tray.length) return 0;
    const list = [];
    for (const [i, row] of tray.entries()) {
      const blob = await captureBlob(row.id, row.use);
      if (!blob) {
        // Saved, removed or retaken meanwhile, or a capture that has no photo.
        if (version(await listCaptures()) !== version(tray)) break;
        throw Object.assign(Error("Photo missing"), { capture: i + 1 });
      }
      const item = template(i);
      const photo = await photoRow(item.id, uid(), blob).catch(() => {
        throw Object.assign(Error("Photo unreadable"), { capture: i + 1 });
      });
      list.push({ item, pics: [{ id: photo.id, blob, row: photo }] });
    }
    if (list.length < tray.length) continue;
    const changed = await addItemsWith(list, [db.captures], async () => {
      if (version(await listCaptures()) !== version(tray)) return "changed";
      await db.captures.clear();
    });
    if (!changed) return list.length;
  }
}
