// What the live scanner has captured and not saved yet, kept in db.captures on
// this phone only: never backed up, never synced. A capture is several rows, so
// that listing the tray does not load the photos:
//   { id, n, taken, stamp, use, turn, look, corners, scene, issues, thumbs }
//   { id: "part/<capture>/card", blob }     straightened, if a card was found
//   { id: "part/<capture>/frame", blob }    the whole frame, uncorrected
// n        place in the tray      taken    when the photo was taken last
// use      "card" or "frame": the photo that becomes the item's
// turn     { card, frame }: quarter turns clockwise the owner gave each photo.
//          The stored photo stays as it was taken, and is turned when it is saved
// look, scene   the card and the whole frame, see lookOf(): so what was just
//          captured is known after a restart
// corners  where the card was, as shares of the frame, or null
// issues   { card, frame }: what quality.js found, per photo
// thumbs   { card, frame }: small copies    stamp    changes with every edit
import { db, uid } from "./data";
import { encode, photoRow, thumbOf, addItemsWith } from "./media";

export const MAX_CAPTURES = 50;
const PART = "part/";
const part = (id, key) => PART + id + "/" + key;
// Capture ids start with a digit, so they all sort before the parts.
const rows = () => db.captures.where("id").below(PART);
export const listCaptures = async () => (await rows().toArray()).sort((a, b) => a.n - b.n);
export const captureBlob = async (id, use) => (await db.captures.get(part(id, use)))?.blob;

// The photo as the owner turned it, by quarter turns clockwise.
export async function turned(blob, turn = 0) {
  if (!(turn % 4)) return blob;
  const img = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas"),
      side = turn % 2 === 1;
    canvas.width = side ? img.height : img.width;
    canvas.height = side ? img.width : img.height;
    const g = canvas.getContext("2d");
    g.translate(canvas.width / 2, canvas.height / 2);
    g.rotate((turn * Math.PI) / 2);
    g.drawImage(img, -img.width / 2, -img.height / 2);
    return await encode(canvas, 0.92);
  } finally {
    img.close();
  }
}

export class TrayFullError extends Error {
  name = "TrayFullError";
}

// shot: { card, frame, look, corners, scene }, card and frame each { blob, thumb,
// issues }, and card null if none was found.
const write = async (id, n, { card, frame, look = null, corners = null, scene = null }) => {
  const stamp = uid();
  await db.captures.bulkPut([
    {
      id,
      n,
      taken: Date.now(),
      stamp,
      use: card ? "card" : "frame",
      turn: { card: 0, frame: 0 },
      look,
      corners,
      scene,
      issues: { card: card?.issues || [], frame: frame.issues },
      thumbs: { ...(card && { card: card.thumb }), frame: frame.thumb },
    },
    ...(card ? [{ id: part(id, "card"), blob: card.blob }] : []),
    { id: part(id, "frame"), blob: frame.blob },
  ]);
  return { id, stamp };
};

// Adds a capture at the end of the tray. Resolves with { id, stamp, at }: at is
// its place, from 1.
export const addCapture = (shot) =>
  db.transaction("rw", db.captures, async () => {
    const all = await listCaptures();
    if (all.length >= MAX_CAPTURES) throw new TrayFullError();
    return { ...(await write(uid(), (all.at(-1)?.n || 0) + 1, shot)), at: all.length + 1 };
  });

// A new photo for one capture, which keeps its place. { id, stamp } is the capture
// as it was when the photo was taken: if it has gone or changed since, nothing is
// replaced and the photo is added as a new one. A photo taken is never dropped.
export const retakeCapture = ({ id, stamp }, shot) =>
  db.transaction("rw", db.captures, async () => {
    const row = await db.captures.get(id);
    if (row?.stamp !== stamp) return addCapture(shot);
    await drop(id);
    const made = await write(id, row.n, shot);
    return { ...made, replaced: true, at: (await listCaptures()).findIndex((r) => r.id === id) + 1 };
  });
// A sharper photo of the same moment. Only for the capture exactly as it was
// stored: one that was removed, changed or saved meanwhile is left alone.
export const improveCapture = ({ id, stamp }, shot) =>
  db.transaction("rw", db.captures, async () => {
    const row = await db.captures.get(id);
    if (row?.stamp !== stamp) return false;
    await drop(id);
    await write(id, row.n, shot);
    return true;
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

// Turns the photo in use a quarter turn clockwise.
export async function turnCapture(id) {
  for (;;) {
    const row = await db.captures.get(id);
    const blob = row && (await captureBlob(id, row.use));
    if (!blob) return;
    const { use } = row,
      turn = ((row.turn?.[use] || 0) + 1) % 4,
      thumb = await thumbOf(await turned(blob, turn));
    const done = await db.transaction("rw", db.captures, async () => {
      const now = await db.captures.get(id);
      if (!now) return true;
      // Turned or changed meanwhile: start from how it is now.
      if (now.stamp !== row.stamp) return false;
      await db.captures.put({
        ...now,
        stamp: uid(),
        turn: { card: 0, frame: 0, ...now.turn, [use]: turn },
        thumbs: { ...now.thumbs, [use]: thumb },
      });
      return true;
    });
    if (done) return;
  }
}

// Turns the captures given, as listCaptures() showed them, into an item each and
// takes them out of the tray, all in one transaction. It saves exactly those:
// if any of them has been saved, removed or changed since, nothing happens, and
// whatever else is in the tray by then stays there. template(i) gives the item of
// the i-th. Resolves with { saved }, and with `why` if that is 0: "gone" if none
// of them is there any more, "changed" if only some are, or not as they were.
export async function saveTray(tray, template) {
  const state = async () => {
    const now = await db.captures.bulkGet(tray.map((r) => r.id));
    if (!now.some(Boolean)) return "gone";
    return now.every((r, i) => r?.stamp === tray[i].stamp) ? null : "changed";
  };
  const list = [];
  for (const [i, row] of tray.entries()) {
    const unreadable = async () => {
      const why = await state();
      if (why) return { saved: 0, why };
      throw Object.assign(Error("Photo unreadable"), { capture: i + 1 });
    };
    const stored = await captureBlob(row.id, row.use);
    if (!stored) return unreadable();
    const item = template(i);
    let blob, photo;
    try {
      blob = await turned(stored, row.turn?.[row.use]);
      photo = await photoRow(item.id, uid(), blob);
    } catch {
      return unreadable();
    }
    list.push({ item, pics: [{ id: photo.id, blob, row: photo }] });
  }
  const why = await addItemsWith(list, [db.captures], async () => {
    const stop = await state();
    if (stop) return stop;
    for (const row of tray) await drop(row.id);
  });
  return why ? { saved: 0, why } : { saved: list.length };
}
