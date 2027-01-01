// Turns noisy text read from a card into a name and a number, and ranks card
// records by how well they fit. Pure: no browser, no storage, no network, so it
// is tested in Node (test/identify.mjs).
import { isCardId } from "./schema.js";

// Text is cut to these lengths before any work on it, so nothing that was read,
// typed or downloaded can keep the interface busy.
export const NAME_MAX = 100,
  NUMBER_MAX = 20;
const TEXT_MAX = 2000,
  STRIP_MAX = 400;
const cut = (s, max) => String(s ?? "").slice(0, max);

// ---- The index -----------------------------------------------------------
// src/catalogue.json: every English card's set, number and name, written by
// catalogue.mjs. Saved cards keep only their set's name, so the index is also
// what lets a printed total of 165 point at one set without a request.
let totals = new Map(),
  known = new Set();

// Takes the file's contents, uses its set totals from then on, and resolves to
// its cards, newest set first. A set it lacks has no known total: that neither
// supports a card nor rules it out.
export function openIndex(raw) {
  const cards = [];
  for (const [id, set, , list] of raw.sets.toReversed())
    for (const line of list.split("\n")) {
      const at = line.indexOf("|"),
        localId = line.slice(0, at);
      if (at < 1 || !isCardId(id + "-" + localId)) continue;
      cards.push({
        id: id + "-" + localId,
        localId,
        name: line.slice(at + 1),
        set,
      });
    }
  totals = new Map(raw.sets.filter((s) => s[2]).map((s) => [s[0], s[2]]));
  known = new Set(totals.values());
  return cards;
}

const setId = (c) => c.id.slice(0, Math.max(0, c.id.lastIndexOf("-")));
export const setName = (c) =>
  (typeof c?.set === "string" ? c.set : c?.set?.name) || setId(c);
export const totalOf = (c) => totals.get(setId(c)) ?? null;
// Pocket is a phone game: its set ids start with a capital, printed sets' never do.
const digital = (c) => /^[A-Z]/.test(c.id);

// ---- Numbers -------------------------------------------------------------
// Letters the reader confuses with digits, in a place where only digits fit.
const digits = (s) =>
  s
    .replace(/\s/g, "")
    .replace(/[OQ]/g, "0")
    .replace(/[IL|]/g, "1")
    .replace(/S/g, "5")
    .replace(/B/g, "8")
    .replace(/Z/g, "2");
const D = "[0-9OQIL|SBZ]";
// Prefixes that are part of a number, as read: "TG12" also comes out as "T612"
// or "1G12". H is one too, on e-Card holos (H1/H32).
const REAL = "TG|T6|1G|IG|GG|G6|6G|SV|5V|RC";
const SLASHED = new RegExp(
  // Any other single letter is a neighbour that ran into the number. On current
  // cards that is the boxed regulation mark, D to I so far.
  "(?<![0-9A-Z/])(?:[D-I](?=" +
    REAL +
    "))?(" +
    REAL +
    "|[A-Z])?\\s?(" +
    D +
    "{1,3})\\s?[/⁄]\\s?(" +
    REAL +
    "|[A-Z])?\\s?(" +
    D +
    "(?: ?" +
    D +
    "){0,4})",
  "g",
);
const PROMO = new RegExp(
  "(?<![0-9A-Z])[D-I]?([S5]W[S5]H|HG[S5][S5]|[S5]M|XY|BW|DP)[ -]?(" +
    D +
    "{1,4})(?![0-9A-Z/])",
  "g",
);
const CODED = new RegExp(
  "(?<![0-9A-Z])[D-I]?([S5]VP|[S5]VE|MEP|MEE)\\s?(?:EN)?\\s?(" +
    D +
    "{3})(?![0-9A-Z/])",
  "g",
);
// The catalogue pads these: SWSH020, TG05.
const pad = (pre, n) =>
  pre + String(+n).padStart({ SWSH: 3, TG: 2, GG: 2 }[pre] || 0, "0");
const PREFIX = {
  T6: "TG",
  "1G": "TG",
  IG: "TG",
  G6: "GG",
  "6G": "GG",
  "5V": "SV",
};
// Real digits must outnumber look-alikes, or ordinary words become numbers.
const mostly = (s) => {
  const real = (s.match(/[0-9]/g) || []).length;
  return real > 0 && real * 2 >= s.replace(/\s/g, "").length;
};

// The total in what follows the slash, or null.
function totalIn(b, pre) {
  const rest = digits(b);
  // A rarity mark after the total is often read as one more digit. Three
  // digits are cut to two only if they cannot be a total themselves: no set
  // reaches 300, and one newer than the index may have any other.
  const three = rest.slice(0, 3),
    two = rest.slice(0, 2);
  const whole = /^\S{3}/.test(b) && +three < 300 && !pre;
  return known.has(+three)
    ? three
    : !whole && known.has(+two)
      ? two
      : rest.length > 1 && rest.length <= 3
        ? rest
        : null;
}
const LOOKALIKE = /^[OQIL|SBZ]$/;

// Every number found in one piece of text:
// { number, total, set, text, digits }   number as the catalogue writes it,
// total and set null when not printed or not readable, text as it reads on the
// card. digits is the text without any letters: a number with a letter in front
// is given both with it and without, as only the cards themselves can say
// whether the letter belongs. The likelier one comes first.
export function numbersIn(text) {
  const t = cut(text, TEXT_MAX).toUpperCase(),
    out = [];
  for (const line of t.split("\n")) {
    for (const [, p = "", a, q = "", b] of line.matchAll(SLASHED)) {
      const add = (pre, a, b) => {
        if (a.length > 3 || !mostly(a) || !mostly(b)) return;
        const n = digits(a),
          total = totalIn(b, pre);
        if (!+n || !total) return;
        if (!known.has(+total) && +n > +total * 3) return;
        const text = pre + n + "/" + pre + total;
        if (out.some((x) => x.text === text)) return;
        out.push({
          number: pre ? pad(pre, n) : String(+n),
          total: +total || null,
          set: null,
          text,
          digits: n + "/" + total,
        });
      };
      const pre = PREFIX[p] || p,
        real = pre.length === 2;
      // A letter that looks like a digit may be the first one: "I73/l65".
      const joined = digits(q + b);
      const second =
        LOOKALIKE.test(q) && joined.length === 3 && known.has(+joined)
          ? q + b
          : b;
      if (real) add(pre, a, b);
      if (LOOKALIKE.test(p)) add("", p + a, second);
      add("", a, second);
      // e-Card holos are always numbered H1/H32 to H32/H32.
      if (p === "H" && /^32/.test(digits(b)) && +digits(a) <= 32)
        add("H", a, digits(b).slice(0, 2));
    }
    for (const [, p, a] of line.matchAll(PROMO)) {
      if (!mostly(a)) continue;
      const n = digits(a).slice(-3),
        pre = p.replace(/5/g, "S");
      if (+n)
        out.push({
          number: pad(pre, n),
          total: null,
          set: null,
          text: pre + n,
        });
    }
    for (const [, p, a] of line.matchAll(CODED)) {
      const n = digits(a),
        pre = p.replace(/5/g, "S");
      if (mostly(a) && +n)
        out.push({
          number: String(+n),
          total: null,
          set: pre.toLowerCase(),
          text: pre + " " + n,
        });
    }
  }
  return out;
}

// Several readings of the same strip: the number most of them agree on first,
// one with a total some set really has ahead of one without.
export function pickNumbers(texts) {
  const votes = new Map();
  for (const t of texts)
    for (const text of new Set(numbersIn(t).map((n) => n.text))) {
      const n = numbersIn(t).find((x) => x.text === text),
        had = votes.get(text) || { ...n, votes: 0 };
      had.votes++;
      votes.set(text, had);
    }
  return [...votes.values()]
    .filter((n) => n.votes > 1 || plausible(n))
    .sort((a, b) => plausible(b) - plausible(a) || b.votes - a.votes);
}
// Noise makes numbers too. One seen only once must have a total that some set
// has, and not run further past it than secret rares do.
function plausible({ number, total, text }) {
  if (!text.includes("/")) return true;
  const n = +number.replace(/\D/g, "");
  // e-Card holos count to 32 apart from the rest of their set.
  if (/^H/.test(number)) return total === 32 && n <= 32;
  return known.has(total) && n <= total * (total < 100 ? 3 : 1.7);
}

// What the owner typed, taken exactly as typed: nothing is corrected, so a total
// that no set has stays as it is. Forms: 173, 173/165, TG12/TG30, SWSH123,
// SVP 045 and SVP EN 045.
export function typedNumber(text) {
  const t = String(text ?? "").trim();
  if (t.length > NUMBER_MAX) return null;
  const m =
    /^#? ?([A-Z]{0,5})[ -]?(\d{1,3})([A-Z]?)(?: ?\/ ?([A-Z]{0,5}) ?(\d{0,3}))?$/.exec(
      t
        .toUpperCase()
        .replace(/\s+/g, " ")
        .replace(/^(SVP|SVE|MEP|MEE) EN\b/, "$1"),
    );
  if (!m || !+m[2]) return null;
  const [, pre, n, end, ofPre, of] = m,
    coded = /^(SVP|SVE|MEP|MEE)$/.test(pre);
  if ((of && !+of) || (ofPre && ofPre !== pre)) return null;
  return {
    number: (pre && !coded ? pad(pre, n) : String(+n)) + end,
    total: of ? +of : null,
    set: coded ? pre.toLowerCase() : null,
    text: coded
      ? pre + " " + n + end
      : pre + n + end + (of ? "/" + pre + of : ""),
    typed: true,
  };
}

const plainId = (s) => {
  const m = /^([A-Z]*)0*(\d+)([A-Z]*)$/.exec(String(s ?? "").toUpperCase());
  return m ? m[1] + m[2] + m[3] : String(s ?? "").toUpperCase();
};

// ---- Names ---------------------------------------------------------------
const letters = (s) =>
  cut(s, TEXT_MAX)
    .normalize("NFD")
    .toLowerCase()
    .replace(/♀/g, "f")
    .replace(/♂/g, "m")
    .replace(/[^a-z0-9]/g, "");

// Names repeat across sets, so each is prepared once.
const prepared = new Map();
const plain = (name) => {
  let x = prepared.get(name);
  if (x === undefined) prepared.set(name, (x = letters(name)));
  return x;
};

// Fewest edits that turn `a` into `b`, or, with `inside`, into any stretch of b.
let row = new Uint16Array(64);
function edits(a, b, inside = false) {
  const n = b.length;
  if (row.length <= n) row = new Uint16Array(n * 2);
  for (let j = 0; j <= n; j++) row[j] = inside ? 0 : j;
  for (let i = 1; i <= a.length; i++) {
    let corner = row[0];
    row[0] = i;
    const ch = a.charCodeAt(i - 1);
    for (let j = 1; j <= n; j++) {
      const up = row[j];
      let d = corner + (ch === b.charCodeAt(j - 1) ? 0 : 1);
      if (up + 1 < d) d = up + 1;
      if (row[j - 1] + 1 < d) d = row[j - 1] + 1;
      row[j] = d;
      corner = up;
    }
  }
  if (!inside) return row[n];
  let best = a.length;
  for (let j = 0; j <= n; j++) if (row[j] < best) best = row[j];
  return best;
}
function alike(x, y) {
  const long = Math.max(x.length, y.length);
  // Too different in length to be the same name, whatever the letters are.
  if (!x || !y || Math.abs(x.length - y.length) > long / 2) return 0;
  return 1 - edits(x, y) / long;
}
export const likeness = (a, b) =>
  alike(letters(cut(a, NAME_MAX)), letters(cut(b, NAME_MAX)));

// The line under the name says what the card evolves from: not this card.
const lines = (texts) =>
  texts.flatMap((t) =>
    cut(t, TEXT_MAX)
      .split("\n")
      .map((l) =>
        l
          .replace(/ev[o0][l1i][a-z]{1,4}\s*fr?.*$/i, "")
          // "Lv.40" beside the name, not the "V" of a Pokémon V.
          .replace(/[a-z]{1,2}\.\s?\d+/i, " ")
          .trim(),
      )
      .filter(Boolean),
  );

// Whether the name is there in the text letter for letter, as whole words.
function spelled(n, line) {
  const words = line
    .split(/[^\p{L}\p{N}'’]+/u)
    .map(letters)
    .filter(Boolean);
  for (let i = 0; i < words.length; i++)
    for (let j = i, s = ""; j < words.length && s.length < n.length; j++)
      if ((s += words[j]) === n) return true;
  return false;
}
// The line a name was found in, as it was read, and whether it says exactly that.
function sourceOf(n, all) {
  const exact = all.find((l) => spelled(n, l));
  if (exact) return { read: exact, exact: true };
  let best = "",
    least = Infinity;
  for (const l of all) {
    const d = edits(n, letters(l), true);
    if (d < least) [best, least] = [l, d];
  }
  return { read: best, exact: false };
}

// The known name that best explains the text, or null: { name, number, read,
// exact }, read being the line it was found in as it was read. `cards`
// may be any mix of records. `numbers` are the readings of the number, any of
// which may be wrong. A record that one of them points at needs less of its name
// to be legible, and says which reading was right.
export function knownName(texts, cards, numbers = [], typed = false) {
  const all = lines(texts),
    joined = [...new Set(all.map(letters))].filter((l) => l.length > 2);
  const words = new Set(
    all.flatMap((l) => l.split(/[^\p{L}\p{N}]+/u).map(letters)),
  );
  // Edits needed to find the name somewhere in the text, once per name.
  const seen = new Map();
  const missing = (n) => {
    let d = seen.get(n);
    if (d === undefined) {
      d = n.length;
      // A few letters turn up in any noise, so a short name must be a word,
      // or for five or six letters within one letter of a word.
      if (n.length <= 4) d = words.has(n) ? 0 : d;
      else if (n.length <= 6) {
        if (joined.some((l) => l.includes(n))) d = 0;
        else for (const w of words) if (d > 1 && edits(n, w) === 1) d = 1;
      } else for (const l of joined) if (d) d = Math.min(d, edits(n, l, true));
      seen.set(n, d);
    }
    return d;
  };
  let plainest = null,
    pointed = null;
  for (const c of cards) {
    if (typeof c?.name !== "string" || typeof c.id !== "string") continue;
    const n = plain(c.name);
    if (!n || n.length < 3 || digital(c)) continue;
    const number = numbers.find((x) => pointsAt(c, x));
    if (!number && seen.has(n)) continue;
    const d = missing(n),
      like = 1 - d / n.length;
    // Counting matched letters lets "Pikachu ex" beat "Pikachu" when the text
    // has something like an "ex", and lose when it does not.
    const it = { name: c.name, n, number, like, score: n.length - 2 * d };
    const beats = (b) =>
      !b ||
      it.score > b.score ||
      (it.score === b.score &&
        (n.startsWith(b.n) || (!b.n.startsWith(n) && like > b.like)));
    if (number && like >= 0.5 && beats(pointed)) pointed = it;
    // Words printed on every card make names such as "Pokémon Center" look half
    // read already.
    const need = /pokemon|trainer|stadium|supporter|energy/.test(n)
      ? 0.9
      : n.length <= 6
        ? 0.8
        : n.length < 10
          ? 0.75
          : 0.7;
    if (like >= need && beats(plainest)) plainest = it;
  }
  // A misread number points at some card too. Unless the owner typed it,
  // it must not outweigh a name that was read well.
  const best =
    pointed && (typed || !plainest || pointed.like >= plainest.like - 0.25)
      ? pointed
      : plainest;
  return (
    best && {
      name: best.name,
      number: best === pointed ? best.number : null,
      ...sourceOf(best.n, all),
    }
  );
}

const NOT_A_NAME =
  /^(basic|stage|trainer|supporter|item|stadium|energy|tool|pok[eé]mon|put|future|ancient|tera|dynamax|gigantamax|the|card|level)$/i;
// The likeliest name in the text when no known one matches: a run of ordinary
// capitalised words. Often wrong on foil and full-art cards.
export function guessName(texts) {
  let best = "";
  for (const line of lines(texts)) {
    let run = [];
    const end = () => {
      const name = run.join(" ");
      if (letters(name).length > letters(best).length) best = name;
      run = [];
    };
    for (const raw of line.replace(/[’‘`]/g, "'").split(/[^\p{L}'&♀♂-]+/u)) {
      if (!raw) continue;
      // No name has a word this long.
      if (raw.length > 30) {
        end();
        continue;
      }
      const w = raw.replace(/^['&-]+|['&-]+$/g, "");
      if (!w) continue;
      if (
        /^\p{Lu}[\p{Ll}'-]{3,}(&\p{Lu}\p{Ll}+)?$/u.test(w) &&
        !NOT_A_NAME.test(w)
      )
        run.push(w);
      else if (run.length && /^(ex|EX|GX|V|VMAX|VSTAR)$/.test(w)) {
        run.push(w);
        end();
      } else end();
    }
    end();
  }
  return best;
}

// What to put in the boxes for one reading { name: [text], number: [text],
// whole }: { name, from, read, exact, nameIn, numbers, numbersIn }.
// from    "known" matched a card we have, "guess" is only what was read
// read    the line the name came from, as it was read, and exact, whether that
//         line really says the name
// nameIn, numbersIn   "strip" or "whole", the part of the photo each came from
// typed   a number the owner has entered, which replaces the ones that were read
export function parse(reading, cards, typed = null) {
  const strips = (texts) => (texts || []).map((t) => cut(t, STRIP_MAX));
  const names = strips(reading.name);
  const inStrip = typed ? [typed] : pickNumbers(strips(reading.number));
  const numbers = lettersFirst(
    inStrip.length ? inStrip : pickNumbers([reading.whole]),
    cards,
  );
  const numbersIn = inStrip.length ? "strip" : numbers.length ? "whole" : "";
  for (const [nameIn, texts] of [
    ["strip", names],
    ["whole", [reading.whole]],
  ]) {
    const hit = knownName(texts, cards, numbers, !!typed);
    if (hit)
      return {
        name: hit.name,
        from: "known",
        read: hit.read,
        exact: hit.exact,
        nameIn,
        numbers: hit.number
          ? [hit.number, ...numbers.filter((n) => n !== hit.number)]
          : numbers,
        numbersIn,
      };
  }
  const name = guessName(names);
  return {
    name,
    from: name ? "guess" : "",
    read: name,
    exact: true,
    nameIn: name ? "strip" : "",
    numbers,
    numbersIn,
  };
}

// ---- Ranking -------------------------------------------------------------
const ids = new Map();
const idOf = (s) => {
  let x = ids.get(s);
  if (x === undefined) ids.set(s, (x = plainId(s)));
  return x;
};
const numberFits = (c, n) => idOf(c.localId) === idOf(n.number);
// A number whose letters a card in the index or the vault really has. Without
// one the letters were a neighbour's, and the plain digits are the better guess.
function lettersFirst(numbers, cards) {
  const place = (n) =>
    !/^[A-Z]/.test(n.number) ? 1 : cards.some((c) => pointsAt(c, n)) ? 0 : 2;
  const twins = (a, b) => a.digits && a.digits === b.digits;
  const out = [...numbers];
  for (let i = 0; i < out.length; i++)
    for (let j = i + 1; j < out.length; j++)
      if (twins(out[i], out[j]) && place(out[j]) < place(out[i]))
        [out[i], out[j]] = [out[j], out[i]];
  return out;
}
// The number alone names the set as well: by its total, its code or its letters.
const pointsAt = (c, n) =>
  numberFits(c, n) && (setFits(c, n) === true || /^[A-Z]/.test(n.number));
// true, false, or null when it cannot be told.
function setFits(c, n) {
  if (!n) return null;
  if (n.set) return setId(c) === n.set;
  const total = totalOf(c);
  if (!n.total || !total) return null;
  if (total === n.total) return true;
  // Gallery cards count separately from the set they came in, and a total that
  // was read and that no set has was misread: neither rules a card out.
  return /^[A-Z]/.test(n.number) || !(n.typed || known.has(n.total))
    ? null
    : false;
}

// read   { name, sure, number, heard }
//        heard: for a name matched to a noisy reading, what was really read
//        sure: a different name rules a record out.
//        Not so for a name taken from the photo once the owner has typed the
//        number: then the number is the better evidence
// Resolves to { best: candidate | null, others: [up to 4], kind, tied }.
// kind   "number"  the number fits, and so does the name
//        "loose"   the number fits, but the name differs or was not read
//        "name"    only a name to go on
//        ""        nothing fits well enough to suggest
// candidate: { card, evidence: [{ ok, text }], detail }, detail being what sets
// it apart from the reading and from the other candidates.
export function rank(read, cards) {
  const name = cut(read.name, NAME_MAX).trim(),
    n = read.number || null;
  const list = [],
    seen = new Set(),
    asked = letters(name),
    likes = new Map();
  const liked = (other) => {
    let x = likes.get(other);
    if (x === undefined) likes.set(other, (x = alike(asked, plain(other))));
    return x;
  };
  for (const c of cards) {
    if (typeof c?.name !== "string" || typeof c.localId !== "string") continue;
    if (seen.has(c.id) || !isCardId(c.id) || digital(c)) continue;
    seen.add(c.id);
    const like = name ? liked(c.name) : 0,
      same = n ? numberFits(c, n) : null,
      set = setFits(c, n);
    const named = like >= 0.7;
    const fits = n
      ? same &&
        set !== false &&
        (named || (pointsAt(c, n) && (!name || !read.sure || like >= 0.5)))
      : like >= 0.8;
    if (!fits && !named && !(same && set === true)) continue;
    list.push({
      card: c,
      like,
      same,
      set,
      fits,
      score:
        (same ? 4 : 0) +
        (set === true ? 3 : set === false ? -2 : 0) +
        3 * (like >= 0.5 ? like : 0),
    });
  }
  list.sort((a, b) => b.fits - a.fits || b.score - a.score);
  const top = list[0]?.fits ? list[0] : null;
  if (!top) return { best: null, others: [], kind: "", tied: 0 };
  const tied = list.filter((x) => x.fits && x.score === top.score).length;
  const rest = list.slice(1, 5);
  const view = (x) => ({
    card: x.card,
    evidence: evidence(x, name, n, read.heard),
    detail: apart(x, n, top, list),
  });
  return {
    best: view(top),
    others: rest.map(view),
    kind: !n ? "name" : top.like >= 0.5 ? "number" : "loose",
    tied,
  };
}

function evidence({ card, like, same, set }, name, n, heard) {
  const out = [];
  if (!name) out.push({ ok: false, text: "No name to compare" });
  else if (like === 1)
    out.push(
      heard
        ? {
            ok: false,
            text: "Name was read as “" + heard + "”; closest is " + card.name,
          }
        : { ok: true, text: "Name matches" },
    );
  else if (like >= 0.7)
    out.push({ ok: true, text: "Name is close to “" + name + "”" });
  else out.push({ ok: false, text: "Name differs from “" + name + "”" });
  if (!n) {
    out.push({ ok: false, text: "Number not compared" });
    return out;
  }
  out.push(
    same
      ? { ok: true, text: "Number " + card.localId + " matches" }
      : { ok: false, text: "Number is " + card.localId + ", not " + n.number },
  );
  if (n.set)
    out.push(
      set
        ? { ok: true, text: "Set code " + n.set.toUpperCase() + " matches" }
        : {
            ok: false,
            text: "Set code " + n.set.toUpperCase() + " does not match",
          },
    );
  else if (n.total)
    out.push(
      set === true
        ? { ok: true, text: "Set total " + n.total + " matches" }
        : set === false
          ? {
              ok: false,
              text: "Set total is " + totalOf(card) + ", not " + n.total,
            }
          : {
              ok: false,
              text: "Set total " + n.total + " could not be checked",
            },
    );
  // A promo number such as SWSH020 names its set, and has no total to give.
  else if (!/^[A-Z]{2}/.test(n.number))
    out.push({ ok: false, text: "Set total not given" });
  return out;
}

// One short phrase per candidate.
function apart(x, n, top, list) {
  const { card, same, set } = x;
  if (!n) return "number " + card.localId;
  if (!same) return "number is " + card.localId + ", not " + n.number;
  if (set === false)
    return n.set
      ? "same number in a different set"
      : "same number, but its set total is " +
          totalOf(card) +
          ", not " +
          n.total;
  const rivals = list.filter((y) => y !== x && y.same);
  if (letters(card.name) !== letters(top.card.name))
    return "name is " + card.name;
  if (set === true && n.total && !rivals.some((y) => y.set === true))
    return "set total " + n.total + " matches";
  if (rivals.length) return "same number in a different set";
  return "number " + card.localId + " matches";
}

// ---- What goes into the boxes --------------------------------------------
// The single-card panel and the screen for many cards must suggest the same
// printing for the same card, so both take these from here.

// The name the owner gave an item, or "". "Pocket 3" and "Card 3" are what the
// binder and the live scan call a card they know nothing about.
export const ownName = (name) => {
  const t = String(name ?? "").trim();
  return /^((Pocket|Card) \d+)?$/.test(t) ? "" : t.slice(0, NAME_MAX);
};
// The boxes before the owner has touched them: their own name first, then what
// Claude read, then what the phone did.
// own      from ownName
// parsed   from parse()
// told     Claude's reading, { name, number, confidence }, or null
export const boxesFor = (own, parsed, told) => ({
  name: own || told?.name || parsed.name,
  ownName: !!(own || told?.name),
  number: told?.number || parsed.numbers[0]?.text || "",
  ownNumber: !!told?.number,
  parsed,
  told,
});
// What the boxes say, ready for rank(): { n, claudeName, claudeNumber, sure, heard }.
// ownName, ownNumber: the box holds someone's words, and not what the phone read.
export function asRead({ name, ownName, number, ownNumber, parsed, told }) {
  // A box still holding Claude's words. They are matched as typed ones are, except
  // that a name Claude was less sure of does not rule a card out.
  const claudeName = ownName && !!told?.name && told.name === name,
    claudeNumber = ownNumber && !!told?.number && told.number === number;
  return {
    claudeName,
    claudeNumber,
    // As read until the owner touches the box, then exactly as typed.
    n: ownNumber ? typedNumber(number) : (parsed?.numbers[0] ?? null),
    sure: ownName
      ? !claudeName || told.confidence === "high"
      : parsed?.from === "known" && !ownNumber,
    heard:
      !ownName && parsed?.from === "known" && !parsed.exact
        ? parsed.read.slice(0, 40)
        : "",
  };
}
// The different readings of the number: not the same digits with a stray letter.
export const readingsOf = (numbers) =>
  numbers.filter((x, k) => !k || !x.digits || x.digits !== numbers[0].digits);
// What makes the words in the boxes doubtful, whatever card they fit. The panel says
// the same beside each box.
export function doubtsIn(boxes) {
  const { claudeName, claudeNumber } = asRead(boxes),
    { ownNumber, parsed, told } = boxes,
    numbers = ownNumber ? [] : readingsOf(parsed.numbers),
    out = [];
  if (numbers.length > 1)
    out.push(
      "The number was read as " +
        numbers
          .slice(0, 3)
          .map((x) => x.text)
          .join(" or "),
    );
  if ((claudeName || claudeNumber) && told.confidence !== "high")
    out.push("Claude’s confidence in this is " + told.confidence);
  return out;
}
// Whether rank() left nothing to check: one printing, on both the name and the
// number, no piece of evidence that the panel would show in amber, and no doubt about
// the words themselves.
export const certain = ({ best, kind, tied }, doubts) =>
  kind === "number" &&
  tied === 1 &&
  !doubts.length &&
  best.evidence.every((e) => e.ok);
// What choosing a printing changes about an item, and all that it changes.
export const printing = (c) => ({
  ref: c.id,
  name: c.name,
  detail: setName(c) + " #" + c.localId,
  auth: "Needs review",
});

// ---- Finish --------------------------------------------------------------
const FINISH = {
  normal: "Normal",
  holo: "Holo",
  reverse: "Reverse holo",
  firstEdition: "First edition",
  wPromo: "W stamped promo",
};
// The finishes the catalogue lists for this printing, in words.
export const finishes = (c) =>
  c?.variants && typeof c.variants === "object"
    ? Object.keys(FINISH)
        .filter((k) => c.variants[k] === true)
        .map((k) => FINISH[k])
    : [];
// Sets the finish at the end of the detail text, replacing every earlier answer,
// including when the text is nothing but a finish.
export function withFinish(detail, finish) {
  const parts = String(detail ?? "")
    .trim()
    .split(" · ");
  while (parts.length && Object.values(FINISH).includes(parts.at(-1).trim()))
    parts.pop();
  const text = parts.join(" · ");
  return text ? text + " · " + finish : finish;
}
export const finishIn = (detail, list) => {
  const last = String(detail ?? "")
    .split(" · ")
    .at(-1)
    .trim();
  return list.includes(last) ? last : "";
};
