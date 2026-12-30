// Refreshes src/catalogue.json, the index of English cards the app matches
// against without a connection. Run by hand when new sets come out:
//   node catalogue.mjs
// Two requests to the public TCGdex catalogue. Never part of a build or a test.
import { readFile, stat, writeFile } from "node:fs/promises";

const api = "https://api.tcgdex.net/v2/en/",
  file = new URL("./src/catalogue.json", import.meta.url);
async function get(path) {
  const res = await fetch(api + path, { signal: AbortSignal.timeout(180000) });
  if (!res.ok) throw Error(path + ": HTTP " + res.status);
  return res.json();
}
// The same rule the app applies before it looks a card up (src/data.js).
const CARD_ID = /^[A-Za-z0-9._!?-]{2,40}$/;
// Sets whose cards print no total, or reprint the number of another set, so a
// total must not be used as evidence for them. Promo sets are found by name.
const NO_TOTAL = new Set(
  "miscp basep wp jumbo sp bog np xya fut2020 cel25cc mfb mee sve 30th-c".split(
    " ",
  ),
);

const sets = await get("sets"),
  cards = await get("cards");
const bySet = new Map(sets.map((s) => [s.id, []]));
let left = 0;
for (const { id, localId, name } of cards) {
  // Pokémon TCG Pocket is a phone game. Its set ids start with a capital.
  if (/^[A-Z]/.test(id)) continue;
  const list = bySet.get(id.slice(0, -String(localId).length - 1));
  if (!list || !CARD_ID.test(id) || !name || /[|\n]/.test(localId + name))
    left++;
  else list.push([String(localId), name.trim()]);
}
const out = [];
let count = 0;
for (const s of sets) {
  const list = bySet.get(s.id);
  if (/^[A-Z]/.test(s.id) || !list.length) continue;
  list.sort((a, b) => a[0].localeCompare(b[0], "en", { numeric: true }));
  count += list.length;
  const total =
    NO_TOTAL.has(s.id) || /promo/i.test(s.name)
      ? 0
      : s.cardCount?.official || 0;
  // [set id, set name, printed total or 0, "number|name" one card per line]
  out.push([s.id, s.name, total, list.map((c) => c.join("|")).join("\n")]);
}
const before = await readFile(file, "utf8").then(JSON.parse, () => null);
if (count < 15000 || (before && count < before.cards * 0.95))
  throw Error(
    "Only " + count + " cards came back. The old file was left alone.",
  );
await writeFile(
  file,
  JSON.stringify({
    source: "TCGdex",
    date: new Date().toISOString().slice(0, 10),
    cards: count,
    sets: out,
  }) + "\n",
);
console.log(
  out.length +
    " sets, " +
    count +
    " cards, " +
    left +
    " left out, " +
    Math.round((await stat(file)).size / 1024) +
    " KB",
);
