// What the phone reads from a photo of a card, read once and kept. Used by the
// single-card panel (Identify.jsx) and by the screen for many cards (many.js), which
// therefore never read the same photo twice between them.
import { db, readCard } from "./data";
import { READING } from "./bands.js";
import { keyOf } from "./checks";
import { openIndex, pickNumbers } from "./identify.js";

// The index of English cards is loaded the first time it is needed. Without it
// saved and starter cards still work, and the next panel tries again.
let index = null,
  raw = null;
export const loadRaw = () =>
  (raw ??= import("./catalogue.json").then(
    (m) => m.default,
    () => (raw = null),
  ));
export const loadIndex = () =>
  (index ??= loadRaw().then((file) => {
    if (file) return openIndex(file);
    index = null;
    return [];
  }));
// Readings under way, by photo: { done, users }. A photo is read once however
// often the panel or the editor is closed and opened meanwhile.
const running = new Map();
// Readings of photos not saved yet, for as long as the photo is in memory.
const held = new WeakMap();
// Kept only for a photo in the vault. Readings of deleted photos go at the same
// time, so the text of a card does not outlive it for long.
const keep = (photo, reading) =>
  db
    .transaction("rw", db.photos, db.checks, async () => {
      if (!(await db.photos.where("id").equals(photo).count())) return;
      const rows = await db.checks.where("id").startsWith("t:").primaryKeys();
      const live = new Set(
        await db.photos
          .where("id")
          .anyOf(rows.map((k) => k.slice(2)))
          .primaryKeys(),
      );
      await db.checks.bulkDelete(rows.filter((k) => !live.has(k.slice(2))));
      await db.checks.put({ id: "t:" + photo, v: READING, ...reading });
    })
    .catch(() => {});
// user: a ref that is true while whoever asked is still there. Nothing is started
// for one that has gone. What was started is finished all the same, unless everyone
// who wants it has `gone` set on their ref too: that stops it at the next step.
// reuse: another photo is likely to follow, so the reader is kept ready for it.
export async function readingOf(photo, user, { reuse = false } = {}) {
  const row = await db.checks.get("t:" + photo.id).catch(() => null);
  if (
    row?.v === READING &&
    Array.isArray(row.name) &&
    Array.isArray(row.number)
  )
    return row;
  const key = keyOf(photo);
  for (;;) {
    if (!user.current) throw Error("Closed");
    let done = held.get(photo.blob);
    if (!done) {
      let run = running.get(key);
      if (!run) {
        const users = new Set();
        run = {
          users,
          done: readCard(
            photo.blob,
            (r) => pickNumbers(r.number).length > 0,
            () => [...users].some((u) => u.current),
            {
              // Not once the one who wanted more has gone, whoever else waits for this.
              reuse: () => reuse && user.current,
              going: () => [...users].some((u) => !u.gone),
            },
          ).finally(() => running.delete(key)),
        };
        running.set(key, run);
      }
      run.users.add(user);
      try {
        done = await run.done;
      } catch (e) {
        // Given up on because the panel before this one had closed.
        if (e?.closed && user.current) continue;
        throw e;
      }
      held.set(photo.blob, done);
    }
    await keep(photo.id, done);
    return done;
  }
}

// Stores the reading of a photo that has been saved meanwhile, if there is one.
export const remember = (photo) =>
  Promise.resolve(held.get(photo.blob) || running.get(keyOf(photo))?.done)
    .then((r) => r && keep(photo.id, r))
    .catch(() => {});
