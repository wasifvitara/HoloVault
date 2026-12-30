// Refreshes src/catalogue.json, the index of English cards the app matches
// against without a connection. Run by hand when new sets come out:
//   node catalogue.mjs
// Two requests to the public TCGdex catalogue. Never part of a build or a test.
// Anything unexpected in the answer stops it, and the old file stays as it was.
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { openIndex } from "./src/identify.js";
import { isCardId } from "./src/schema.js";

const api = "https://api.tcgdex.net/v2/en/",
  file = new URL("./src/catalogue.json", import.meta.url),
  temp = new URL("./src/catalogue.json.tmp", import.meta.url);
const stop = (why) => {
  throw Error(why + ". src/catalogue.json was left alone.");
};
async function get(path) {
  const res = await fetch(api + path, { signal: AbortSignal.timeout(180000) });
  if (!res.ok) stop(path + ": HTTP " + res.status);
  const list = await res.json();
  return Array.isArray(list) ? list : stop(path + " is not a list");
}
// Text that is safe to store and show: the right length, trimmed, well formed,
// with no control or invisible characters and no line breaks.
const text = (v, max, what) => {
  if (typeof v !== "string") stop(what + " is not text");
  const t = v.trim();
  if (
    !t ||
    t.length > max ||
    !t.isWellFormed() ||
    /[\p{C}\p{Zl}\p{Zp}|]/u.test(t)
  )
    stop(what + " is not usable text: " + JSON.stringify(v).slice(0, 120));
  return t;
};
// Pokémon TCG Pocket is a phone game. Its set ids start with a capital.
const pocket = (id) => /^[A-Z]/.test(id);
// Sets whose cards print no total, or reprint the number of another set, so a
// total must not be used as evidence for them. Promo sets are found by name.
const NO_TOTAL = new Set(
  "miscp basep wp jumbo sp bog np xya fut2020 cel25cc mfb mee sve 30th-c".split(
    " ",
  ),
);

const bySet = new Map();
for (const s of await get("sets")) {
  const id = text(s?.id, 30, "A set id");
  if (bySet.has(id)) stop("Set " + id + " is listed twice");
  const total = s.cardCount?.official ?? 0;
  if (!Number.isInteger(total) || total < 0 || total > 999)
    stop("Set " + id + " has a total of " + total);
  bySet.set(id, {
    id,
    name: text(s.name, 100, "The name of set " + id),
    total,
    cards: [],
  });
}

const seen = new Set(),
  dropped = [];
for (const c of await get("cards")) {
  const id = text(c?.id, 60, "A card id"),
    localId = text(c.localId, 32, "The number of " + id),
    name = text(c.name, 100, "The name of " + id);
  if (seen.has(id)) stop("Card " + id + " is listed twice");
  seen.add(id);
  if (pocket(id)) continue;
  // The app looks a card up only by an id of this form.
  if (!isCardId(id)) {
    dropped.push(id);
    continue;
  }
  const set = bySet.get(id.slice(0, -localId.length - 1));
  if (!set || id !== set.id + "-" + localId)
    stop("Card " + id + " fits no set");
  set.cards.push([localId, name]);
}

const sets = [];
let cards = 0;
for (const s of bySet.values()) {
  if (pocket(s.id) || !s.cards.length) continue;
  s.cards.sort((a, b) => a[0].localeCompare(b[0], "en", { numeric: true }));
  cards += s.cards.length;
  // [set id, set name, printed total or 0, "number|name" one card per line]
  sets.push([
    s.id,
    s.name,
    NO_TOTAL.has(s.id) || /promo/i.test(s.name) ? 0 : s.total,
    s.cards.map((c) => c.join("|")).join("\n"),
  ]);
}

const before = await readFile(file, "utf8").then(JSON.parse, () => null);
for (const [what, now, old] of [
  ["cards", cards, before?.cards ?? 21000],
  ["sets", sets.length, before?.sets.length ?? 200],
])
  if (now < old * 0.95 || now > old * 1.25)
    stop(now + " " + what + " came back and " + old + " were expected");

const out =
  JSON.stringify({
    source: "TCGdex",
    date: new Date().toISOString().slice(0, 10),
    cards,
    sets,
  }) + "\n";
try {
  await writeFile(temp, out);
  // Read back and opened the way the app opens it.
  const opened = openIndex(JSON.parse(await readFile(temp, "utf8")));
  if (
    opened.length !== cards ||
    new Set(opened.map((c) => c.id)).size !== cards
  )
    stop("The finished file does not open to the same cards");
  for (const c of opened)
    if (!isCardId(c.id) || !seen.has(c.id) || !c.name || !c.set)
      stop("Card " + c.id + " did not survive in the finished file");
  await rename(temp, file);
} finally {
  await rm(temp, { force: true });
}
console.log(
  sets.length +
    " sets, " +
    cards +
    " cards, " +
    Math.round(Buffer.byteLength(out) / 1024) +
    " KB. Before: " +
    (before
      ? before.sets.length + " sets, " + before.cards + " cards"
      : "none") +
    ". Left out, id not allowed: " +
    (dropped.join(", ") || "none"),
);
