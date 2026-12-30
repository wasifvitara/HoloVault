// Remembers what quality.js measured for saved photos, in db.checks:
//   { id: "q:" + photo id, v, ...measurements, issues, kept }
// kept   the owner chose to keep the photo as it is. It stays when a newer
//        method measures the photo again, and is stored even for a photo that
//        is not saved yet, since saving does not change a photo's id.
import { useEffect, useRef, useState } from "react";
import { db } from "./data";
import { METHOD, idle, measureBlob } from "./quality";

export const checkId = (photo) => "q:" + photo;

const merge = (photo, fields) =>
  db.transaction("rw", db.checks, async () => {
    const id = checkId(photo);
    const row = { ...(await db.checks.get(id)), ...fields, id };
    await db.checks.put(row);
    return row;
  });

// The issues to show for one photo of an item, { id, blob, row? }: none if it
// is fine, cannot be measured, or was kept.
async function issuesOf(p) {
  const have = await db.checks.get(checkId(p.id)).catch(() => null);
  if (have?.kept) return [];
  if (have?.v === METHOD) return have.issues;
  await idle();
  const found = await measureBlob(p.blob);
  if (!found) return [];
  if (p.row) await merge(p.id, found).catch(() => {});
  return found.issues;
}

// The issues of each photo by id, filled in one photo at a time in the
// background, and keep(id) to close a photo's warning for good.
export function usePhotoIssues(pics) {
  const [issues, set] = useState({});
  const asked = useRef(new Set());
  const line = useRef(Promise.resolve());
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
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
        if (live.current) set((was) => ({ [p.id]: found, ...was }));
      });
    }
  }, [pics]);
  const keep = (id) => {
    set((was) => ({ ...was, [id]: [] }));
    merge(id, { kept: true }).catch(() => {});
  };
  return [issues, keep];
}
