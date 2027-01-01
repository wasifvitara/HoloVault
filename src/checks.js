// Remembers what quality.js measured for saved photos, in db.checks:
//   { id: "q:" + photo id, v, ...measurements, issues, kept }
// kept   the owner chose to keep the photo as it is. It stays when a newer
//        method measures the photo again, and is stored even for a photo that
//        is not saved yet, since saving does not change a photo's id.
// and what Claude read from a photo, one answer for each model that was asked:
//   { id: "c:" + photo id, v, answers: { [model]: reading }, failed: { [model]: code } }
// failed   why a photo that was sent, and may have been charged, gave no answer
import { useEffect, useRef, useState } from "react";
import { db, inTurn } from "./data";
import { METHOD, idle, measureBlob } from "./quality";

export const checkId = (photo) => "q:" + photo;
// What tells one photo, { id, blob }, from another in memory. Its id, since opening
// an item again gives the same photo a new Blob. A 0.2 photo shown from its inline
// original has no id of its own, so there it is the Blob.
export const keyOf = (photo) =>
  photo.id.startsWith("inline-") ? photo.blob : photo.id;

// Removes what was worked out from photos that no longer exist: these rows and
// the readings ("t:" + photo id, "c:" + photo id) kept beside them. The rows
// are listed first and removed when the page is idle, so a "Keep" made
// meanwhile on a photo that is not saved yet is never taken for a leftover.
export async function sweepChecks() {
  const keys = await db.checks.where("id").startsWithAnyOf("q:", "t:", "c:").primaryKeys();
  while (keys.length) {
    await idle();
    const some = keys.splice(0, 500);
    await db.transaction("rw", db.checks, db.photos, async () => {
      const ids = some.map((k) => k.slice(2));
      // Keys only: no photo is loaded.
      const held = new Set(await db.photos.where("id").anyOf(ids).primaryKeys());
      await db.checks.bulkDelete(some.filter((k) => !held.has(k.slice(2))));
    });
  }
}
let swept = null;
const sweepOnce = () => (swept ??= sweepChecks().catch(() => {}));

const merge = (photo, fields) =>
  db.transaction("rw", db.checks, async () => {
    const id = checkId(photo);
    const row = { ...(await db.checks.get(id)), ...fields, id };
    await db.checks.put(row);
    return row;
  });

// An answer from Claude was paid for, so it is stored at once, even for a photo
// that is not saved yet. If that photo is discarded, the next start's sweep takes
// the answer too. `v` is the version of the instructions: others do not count.
// Resolves with { answers, failed }. Rejects if they cannot be looked up, which is not
// the same as there being none.
export async function paidAnswers(photo, v) {
  const row = await db.checks.get("c:" + photo);
  const { answers = {}, failed = {} } = (row?.v === v && row) || {};
  return { answers, failed };
}
// Stores what came of sending a photo to a model, in place of what was there for it:
// { reading }, { code }, or neither when nothing was sent after all. Resolves with the
// failure that was there for that model before, if any.
export const keepOutcome = (photo, model, v, { reading, code }) =>
  db.transaction("rw", db.checks, async () => {
    const { answers, failed } = await paidAnswers(photo, v);
    const { [model]: before, ...others } = failed;
    if (code) others[model] = code;
    const known = reading || Object.keys({ ...answers, ...others }).length;
    if (!known) await db.checks.delete("c:" + photo);
    else
      await db.checks.put({
        id: "c:" + photo,
        v,
        answers: reading ? { ...answers, [model]: reading } : answers,
        ...(Object.keys(others).length && { failed: others }),
      });
    return before;
  });

// The issues to show for one photo of an item, { id, blob, row? }: none if it
// is fine, cannot be measured, or was kept.
async function issuesOf(p) {
  const have = await db.checks.get(checkId(p.id)).catch(() => null);
  if (have?.kept) return [];
  if (have?.v === METHOD) return have.issues;
  await idle();
  const found = await inTurn(() => measureBlob(p.blob));
  if (!found) return [];
  if (p.row) await merge(p.id, found).catch(() => {});
  return found.issues;
}

// A Map from photo id to its issues, filled in one photo at a time in the
// background, and keep(id) to close a photo's warning for good. A Map because
// ids can come from a restored file: "constructor" is a valid one.
export function usePhotoIssues(pics) {
  const [issues, set] = useState(() => new Map());
  const asked = useRef(new Set());
  const line = useRef(Promise.resolve());
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    sweepOnce();
    return () => {
      live.current = false;
    };
  }, []);
  useEffect(() => {
    for (const p of pics) {
      if (!p.blob || asked.current.has(p.id)) continue;
      asked.current.add(p.id);
      line.current = line.current.then(async () => {
        if (!live.current) return;
        const found = await issuesOf(p).catch(() => []);
        // Kept while it was being measured: the answer is already in.
        if (live.current)
          set((was) => (was.has(p.id) ? was : new Map(was).set(p.id, found)));
      });
    }
  }, [pics]);
  const keep = (id) => {
    set((was) => new Map(was).set(id, []));
    merge(id, { kept: true }).catch(() => {});
  };
  return [issues, keep];
}
