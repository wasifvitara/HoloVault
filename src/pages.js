// Binder pages being scanned and not saved yet, kept in db.pages on this phone
// only: never backed up, never synced. A page is several rows, so that skipping
// a pocket does not write the page photo again:
//   { id, created, stamp, grid, cut, skip, keep, retakes, thumb }
//   { id: "part/<page>/photo", blob }          the page photo
//   { id: "part/<page>/<shot>", blob }         a pocket's own newer photo
// grid     2 or 3 pockets each way
// cut      whole percentages of one pocket: { margin, x, y }
// skip     pockets left out        keep   pockets whose photo warning was closed
// retakes  pocket -> shot          stamp  changes with every edit
import { db, uid } from "./data";
import { crops, encode, photoRow, thumbOf, addItemsWith } from "./media";
import { checkId } from "./checks";

export const MAX_PAGES = 12;
export const CUT = { margin: 2.5, x: 0, y: 0 };
export const RANGE = { margin: [-10, 20], x: [-30, 30], y: [-30, 30] };
export const STEP = { margin: 2.5, x: 3, y: 3 };
// Longest side of a pocket cut from a page. The page photo is kept large enough
// for that and no larger.
export const POCKET = 1200;
const PART = "part/";
const part = (page, key) => PART + page + "/" + key;
const parts = (page) => db.pages.where("id").startsWith(part(page, ""));
// Item and page ids start with a digit, so they all sort before the parts.
export const listPages = async () =>
  (await db.pages.where("id").below(PART).toArray()).sort((a, b) => b.created - a.created);
export const getPage = (id) => db.pages.get(id);
export const partBlob = async (page, key = "photo") =>
  (await db.pages.get(part(page, key)))?.blob;

export class PageLimitError extends Error {
  name = "PageLimitError";
}

// Stores a newly taken page and resolves with its id.
export async function createPage(file, grid) {
  const img = await createImageBitmap(file);
  let blob;
  try {
    if (img.width * img.height > 65000000) throw Error("Please use a smaller photo");
    const k = Math.min(1, (POCKET * grid) / Math.max(img.width, img.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * k));
    canvas.height = Math.max(1, Math.round(img.height * k));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    // Redrawn even at full size: that strips the camera's metadata.
    blob = await encode(canvas, 0.9);
  } finally {
    img.close();
  }
  const thumb = await thumbOf(blob);
  const id = uid();
  await db.transaction("rw", db.pages, async () => {
    if ((await db.pages.where("id").below(PART).count()) >= MAX_PAGES)
      throw new PageLimitError();
    await db.pages.bulkAdd([
      {
        id,
        created: Date.now(),
        stamp: uid(),
        grid,
        cut: CUT,
        skip: [],
        keep: [],
        retakes: {},
        thumb,
      },
      { id: part(id, "photo"), blob },
    ]);
  });
  return id;
}

// change(page) returns the fields to replace, worked out from the page as it is
// stored, so quick taps in a row all count. Nothing happens to a page that has
// gone.
export const editPage = (id, change) =>
  db.transaction("rw", db.pages, async () => {
    const page = await db.pages.get(id);
    if (page) await db.pages.put({ ...page, ...change(page), stamp: uid() });
  });

export const togglePocket = (id, i) =>
  editPage(id, ({ skip }) => ({
    skip: skip.includes(i) ? skip.filter((x) => x !== i) : [...skip, i],
  }));

export const nudge = (id, key, by) =>
  editPage(id, ({ cut }) => {
    const [min, max] = RANGE[key];
    return { cut: { ...cut, [key]: Math.min(max, Math.max(min, cut[key] + by * STEP[key])) } };
  });

// Pages with a replacement photo still being prepared. Kept here and not in the
// open sheet, which may be closed and opened again before the photo is ready.
const replacing = new Map();
const told = new Set();
export const isReplacing = (id) => replacing.has(id);
export const onReplacing = (fn) => {
  told.add(fn);
  return () => told.delete(fn);
};
const count = (id, by) => {
  const n = (replacing.get(id) || 0) + by;
  if (n) replacing.set(id, n);
  else replacing.delete(id);
  told.forEach((fn) => fn());
};

// Resolves with false if the page had gone by the time the photo was ready, and
// the photo was therefore not used.
export async function retakePocket(id, i, file) {
  count(id, 1);
  try {
    return await replacePocket(id, i, file);
  } finally {
    count(id, -1);
  }
}
async function replacePocket(id, i, file) {
  const [blob] = await crops(file);
  const shot = uid();
  return db.transaction("rw", db.pages, async () => {
    const page = await db.pages.get(id);
    if (!page) return false;
    if (page.retakes[i]) await db.pages.delete(part(id, page.retakes[i]));
    await db.pages.put({ id: part(id, shot), blob });
    // Nobody photographs a pocket again to leave it out.
    await editPage(id, ({ skip, keep, retakes }) => ({
      skip: skip.filter((x) => x !== i),
      keep: keep.filter((x) => x !== i),
      retakes: { ...retakes, [i]: shot },
    }));
    return true;
  });
}

const drop = async (id) => {
  await parts(id).delete();
  await db.pages.delete(id);
};
export const discardPage = (id) => db.transaction("rw", db.pages, () => drop(id));

// Where pocket i sits on a page photo of this size. A cut that reaches past the
// photo stops at its edge.
export function pocketArea(width, height, { grid, cut }, i) {
  const w = width / grid,
    h = height / grid,
    m = cut.margin / 100;
  const left = ((i % grid) + m + cut.x / 100) * w,
    top = (Math.floor(i / grid) + m + cut.y / 100) * h;
  const x = Math.max(0, left),
    y = Math.max(0, top);
  return {
    x,
    y,
    w: Math.min(width, left + w * (1 - 2 * m)) - x,
    h: Math.min(height, top + h * (1 - 2 * m)) - y,
  };
}

// One pocket as a JPEG, its longest side at most `side`.
export function cutPocket(img, page, i, side = POCKET, quality = 0.84) {
  const { x, y, w, h } = pocketArea(img.width, img.height, page, i);
  const k = Math.min(1, side / Math.max(w, h));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(w * k));
  canvas.height = Math.max(1, Math.round(h * k));
  canvas.getContext("2d").drawImage(img, x, y, w, h, 0, 0, canvas.width, canvas.height);
  return encode(canvas, quality);
}

export const selected = (page) =>
  Array.from({ length: page.grid ** 2 }, (_, i) => i).filter((i) => !page.skip.includes(i));

// Turns the page into one item per selected pocket and removes it, all in one
// transaction: a second tap, a retry or a restart finds either the page and no
// items, or the items and no page. template(i) gives pocket i's item. Resolves
// with { saved }, how many items were added. If that is 0, `why` is "gone" for
// a page already saved or discarded, or "empty" when no pocket is selected, and
// the page is then left as it is.
export async function savePage(id, template) {
  for (;;) {
    const page = await db.pages.get(id);
    if (!page) return { saved: 0, why: "gone" };
    // Checked on every round: pockets can be deselected while others are cut.
    if (!selected(page).length) return { saved: 0, why: "empty" };
    const list = [],
      kept = [];
    let img = null;
    try {
      for (const i of selected(page)) {
        const shot = page.retakes[i];
        if (!shot && !img) {
          const photo = await partBlob(id);
          // Saved or discarded meanwhile, or a page that cannot be used.
          if (!photo) break;
          img = await createImageBitmap(photo);
        }
        const blob = shot ? await partBlob(id, shot) : await cutPocket(img, page, i);
        if (!blob) break;
        const item = template(i),
          row = await photoRow(item.id, uid(), blob);
        list.push({ item, pics: [{ id: row.id, blob, row }] });
        // A warning the owner closed on the pocket stays closed on the item.
        if (page.keep.includes(i)) kept.push({ id: checkId(row.id), kept: true });
      }
    } finally {
      img?.close();
    }
    const done = await addItemsWith(list, [db.pages, db.checks], async () => {
      const now = await db.pages.get(id);
      if (!now) return "gone";
      // Changed while the pockets were being cut: cut them again.
      if (now.stamp !== page.stamp) return "changed";
      if (list.length !== selected(page).length) throw Error("Page photo missing");
      await drop(id);
      await db.checks.bulkPut(kept);
    });
    if (done === "gone") return { saved: 0, why: "gone" };
    if (!done) return { saved: list.length };
  }
}
