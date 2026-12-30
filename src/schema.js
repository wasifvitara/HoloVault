// Row validators shared by backup import, legacy JSON import and cloud pulls.
// Pure. Every function returns a clean copy or throws BackupError("invalid").
// Owner-authored rows (items, watch, history) keep known fields only; bump
// SCHEMA whenever a field is added so older builds refuse newer backups.
import { BackupError, MAX_BIN } from "./hvb.js";

export const SCHEMA = 2;
// Manifest schemas this build can restore. A larger one is "newer".
export const SUPPORTED = [2];
export const MAX_PHOTOS = 24;

const bad = (path) => {
  throw new BackupError("invalid", path);
};
// Cards and watch rules use catalogue ids, which contain dots. The one rule for
// them: what is looked up, listed in the index, cached, watched or restored. The
// Android shell applies the same characters, and refuses "..", to its watch list.
const CARD_ID = /^[A-Za-z0-9._-]{2,40}$/;
export const isCardId = (v) =>
  typeof v === "string" && CARD_ID.test(v) && !v.includes("..");
// Items and photos: the cloud's own rule, so whatever restores can also sync.
const ROW_ID = /^[A-Za-z0-9_-]{1,64}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const HASH = /^[0-9a-f]{64}$/;
const JPEG_URL = "data:image/jpeg;base64,";
const MAX_JPEG_URL = JPEG_URL.length + Math.ceil(MAX_BIN / 3) * 4;

const obj = (v, p) =>
  v && typeof v === "object" && !Array.isArray(v) ? v : bad(p);
// Lone surrogates become U+FFFD, so stored text is always valid Unicode (a
// malformed name would make encodeURIComponent throw).
const wellFormed = (s) =>
  typeof s.toWellFormed === "function"
    ? s.toWellFormed()
    : s.replace(/\p{Surrogate}/gu, "\ufffd");
const str = (v, max, p) =>
  typeof v === "string" && v.length <= max ? wellFormed(v) : bad(p);
const num = (v, p, min = -1e15, max = 1e15) =>
  typeof v === "number" && Number.isFinite(v) && v >= min && v <= max
    ? v
    : bad(p);
const id = (v, p) => (isCardId(v) ? v : bad(p));
const rowId = (v, p) =>
  typeof v === "string" && ROW_ID.test(v) ? v : bad(p);
// A real calendar date: 2026-11-31 rolls over to December and so differs.
const date = (v, p) => {
  if (typeof v !== "string" || !DATE.test(v)) bad(p);
  const d = new Date(v + "T00:00:00Z");
  return !isNaN(d) && d.toISOString().slice(0, 10) === v ? v : bad(p);
};
const none = (v) => v === undefined || v === null;
const list = (v, max, p) => (Array.isArray(v) && v.length <= max ? v : bad(p));

export function isJpeg(bytes) {
  return (
    bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff
  );
}

function itemBase(r, p) {
  obj(r, p);
  const out = {
    id: rowId(r.id, p + ".id"),
    name: str(r.name, 500, p + ".name"),
    category: none(r.category) ? "Other" : str(r.category, 40, p + ".category"),
    ref: none(r.ref) ? "" : str(r.ref, 64, p + ".ref"),
    detail: none(r.detail) ? "" : str(r.detail, 500, p + ".detail"),
    // An unknown or missing state is never treated as accepted.
    auth: none(r.auth) ? "Unchecked" : str(r.auth, 40, p + ".auth"),
    condition: none(r.condition)
      ? "Unknown"
      : str(r.condition, 40, p + ".condition"),
    sales: list(r.sales ?? [], 500, p + ".sales").map((s, k) => ({
      date: date(obj(s, p + ".sales." + k).date, p + ".sales." + k + ".date"),
      amount: num(s.amount, p + ".sales." + k + ".amount", Number.MIN_VALUE, 1e9),
    })),
    notes: none(r.notes) ? "" : str(r.notes, 5000, p + ".notes"),
    created: none(r.created) ? 0 : num(r.created, p + ".created", 0),
  };
  if (!none(r.cost)) out.cost = num(r.cost, p + ".cost", 0, 1e9);
  if (!none(r.manual)) out.manual = num(r.manual, p + ".manual", 0, 1e9);
  if (r.sold === true) out.sold = true;
  else if (!none(r.sold) && r.sold !== false) bad(p + ".sold");
  if (!none(r.conflictOf)) out.conflictOf = rowId(r.conflictOf, p + ".conflictOf");
  return out;
}

// Current layout: photos live in their own table, the item lists their ids.
// Inline photos are refused, not dropped: a mixed row must never lose photos.
function item(r, p) {
  const out = itemBase(r, p);
  if (Object.hasOwn(r, "photos")) bad(p + ".photos");
  out.photoIds = list(r.photoIds ?? [], MAX_PHOTOS, p + ".photoIds").map((x, k) =>
    rowId(x, p + ".photoIds." + k),
  );
  if (new Set(out.photoIds).size !== out.photoIds.length) bad(p + ".photoIds");
  return out;
}

// 0.1 and 0.2 layout: photos inline as JPEG data URLs. Returns the clean item
// and the decoded photo bytes, in order.
export function legacyItem(r, p = "items") {
  const out = itemBase(r, p);
  if (Object.hasOwn(r, "photoIds")) bad(p + ".photoIds");
  const photos = list(r.photos ?? [], MAX_PHOTOS, p + ".photos").map((u, k) => {
    if (typeof u !== "string" || !u.startsWith(JPEG_URL)) bad(p + ".photos." + k);
    // Before atob, so an oversized photo is never decoded just to be refused.
    if (u.length > MAX_JPEG_URL) bad(p + ".photos." + k);
    let bytes;
    try {
      const raw = atob(u.slice(JPEG_URL.length));
      bytes = new Uint8Array(raw.length);
      for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
    } catch {
      bad(p + ".photos." + k);
    }
    return isJpeg(bytes) && bytes.length <= MAX_BIN
      ? bytes
      : bad(p + ".photos." + k);
  });
  return { item: out, photos };
}

function photo(r, p) {
  obj(r, p);
  return {
    id: rowId(r.id, p + ".id"),
    item: rowId(r.item, p + ".item"),
    bytes: num(r.bytes, p + ".bytes", 4, MAX_BIN),
    sha256:
      typeof r.sha256 === "string" && HASH.test(r.sha256)
        ? r.sha256
        : bad(p + ".sha256"),
  };
}

// Catalogue rows are a cache of public data with a wide, changing shape. Keep
// them as plain JSON, bounded, with the fields the app reads type-checked.
function plain(v, p, depth = 0) {
  if (v === null || typeof v === "boolean") return v;
  if (typeof v === "string") return wellFormed(v);
  if (typeof v === "number") return Number.isFinite(v) ? v : bad(p);
  if (typeof v !== "object" || depth > 8) bad(p);
  if (Array.isArray(v)) return v.map((x) => plain(x, p, depth + 1));
  const out = {};
  for (const k of Object.keys(v))
    if (k !== "__proto__" && k !== "constructor" && k !== "prototype")
      out[wellFormed(k)] = plain(v[k], p + "." + k, depth + 1);
  return out;
}
function card(r, p) {
  const c = plain(obj(r, p), p);
  id(c.id, p + ".id");
  str(c.name, 200, p + ".name");
  str(c.set, 200, p + ".set");
  if (!none(c.localId)) str(c.localId, 32, p + ".localId");
  if (
    typeof c.image !== "string" ||
    c.image.length > 300 ||
    !c.image.startsWith("https://assets.tcgdex.net/")
  )
    delete c.image;
  if (!none(c.pricing)) {
    const m = obj(c.pricing, p + ".pricing").cardmarket;
    if (!none(m)) {
      obj(m, p + ".pricing.cardmarket");
      for (const k of ["avg7", "avg30"])
        if (!none(m[k])) num(m[k], p + ".pricing.cardmarket." + k, 0, 1e9);
      if (!none(m.updated)) str(m.updated, 40, p + ".pricing.cardmarket.updated");
    }
  }
  if (JSON.stringify(c).length > 65536) bad(p);
  return c;
}

function watch(r, p) {
  obj(r, p);
  const out = {
    id: id(r.id, p + ".id"),
    target: num(r.target, p + ".target", 0, 1e9),
    base: num(r.base, p + ".base", 0, 1e9),
  };
  if (r.kind === null) out.kind = null;
  else if (r.kind !== undefined) out.kind = str(r.kind, 40, p + ".kind");
  return out;
}

function alert(r, p) {
  obj(r, p);
  const key = str(r.id, 200, p + ".id");
  if (!key) bad(p + ".id");
  return {
    id: key,
    card: none(r.card) ? "" : str(r.card, 64, p + ".card"),
    time: none(r.time) ? 0 : num(r.time, p + ".time", 0),
    text: str(r.text, 300, p + ".text"),
  };
}

function meta(r, p) {
  obj(r, p);
  if (r.id === "checked")
    return { id: "checked", time: num(r.time, p + ".time", 0) };
  if (r.id !== "rates") bad(p + ".id");
  const rates = obj(r.rates, p + ".rates");
  const out = {
    id: "rates",
    date: date(r.date, p + ".date"),
    rates: {
      EUR: num(rates.EUR, p + ".rates.EUR", 1e-9, 1e9),
      USD: num(rates.USD, p + ".rates.USD", 1e-9, 1e9),
    },
  };
  if (!none(r.amount)) out.amount = num(r.amount, p + ".amount");
  if (!none(r.base)) out.base = str(r.base, 8, p + ".base");
  return out;
}

function history(r, p) {
  obj(r, p);
  return {
    id: date(r.id, p + ".id"),
    time: num(r.time, p + ".time", 0),
    total: num(r.total, p + ".total"),
  };
}

const CHECK = { items: item, photos: photo, cards: card, watch, alerts: alert, meta, history };

// Tables carried by a backup, in the order they are written and restored.
export const TABLES = ["cards", "watch", "alerts", "meta", "history", "items", "photos"];

// Most rows a backup may hold per table, far above any real collection.
const LIMITS = {
  items: 100000,
  photos: 600000,
  cards: 100000,
  watch: 20000,
  alerts: 100000,
  history: 40000,
  meta: 10,
};
export const noRows = () => Object.fromEntries(TABLES.map((t) => [t, 0]));
export function countRow(counts, table) {
  if (++counts[table] > LIMITS[table]) bad("too many rows in " + table);
}

export function checkRow(table, row, path = table) {
  const check = Object.hasOwn(CHECK, table) ? CHECK[table] : bad(path);
  return check(row, path);
}
