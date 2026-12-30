// Turns noisy text read from a card into a name and a number, and ranks card
// records by how well they fit. Pure: no browser, no storage, no network, so it
// is tested in Node (test/identify.mjs).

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
const SLASHED = new RegExp(
  // A gallery prefix is matched loosely: "TG12" is also read "T612" or "1G12".
  "(?<![0-9A-Z/])(TG|T6|1G|IG|GG|G6|6G|SV|5V|RC|H)?\\s?(" +
    D +
    "{1,3})" +
    "\\s?[/⁄]\\s?(?:TG|T6|1G|IG|GG|G6|6G|SV|5V|RC|H)?\\s?(" +
    D +
    "(?: ?" +
    D +
    "){1,4})",
  "g",
);
const PROMO = new RegExp(
  "(?<![0-9A-Z])I?([S5]W[S5]H|HG[S5][S5]|[S5]M|XY|BW|DP)[ -]?(" +
    D +
    "{1,4})(?![0-9A-Z/])",
  "g",
);
const CODED = new RegExp(
  "(?<![0-9A-Z])([S5]VP|[S5]VE|MEP|MEE)\\s?(?:EN)?\\s?(" +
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

// Every number found in one piece of text:
// { number, total, set, text }   number as the catalogue writes it, total and
// set null when not printed or not readable, text as it reads on the card.
export function numbersIn(text) {
  const t = String(text ?? "").toUpperCase(),
    out = [];
  for (const line of t.split("\n")) {
    for (const [, p, a, b] of line.matchAll(SLASHED)) {
      if (!mostly(a) || !mostly(b)) continue;
      const pre = p ? PREFIX[p] || p : "",
        n = digits(a),
        rest = digits(b);
      // A rarity mark after the total is often read as one more digit. Three
      // digits are cut to two only if they cannot be a total themselves: no set
      // reaches 300, and one newer than the index may have any other.
      const three = rest.slice(0, 3),
        two = rest.slice(0, 2);
      const whole = /^\S{3}/.test(b) && +three < 300 && !pre;
      const total = known.has(+three)
        ? three
        : !whole && known.has(+two)
          ? two
          : rest.length <= 3
            ? rest
            : null;
      if (!+n || (total && !known.has(+total) && +n > +total * 3)) continue;
      out.push({
        number: pre ? pad(pre, n) : String(+n),
        total: total && +total ? +total : null,
        set: null,
        text: pre + n + (total ? "/" + pre + total : ""),
      });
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
  return known.has(total) && n <= total * (total < 100 ? 3 : 1.7);
}

// What the owner typed: everything above, and a bare "173" or "TG12".
export function typedNumber(text) {
  const t = String(text ?? "").trim();
  const m = /^#?\s*([A-Z]{0,5})\s*(\d{1,3})([A-Z]?)$/i.exec(t);
  const found = numbersIn(t)[0];
  if (found) return found;
  if (!m || !+m[2]) return null;
  const pre = m[1].toUpperCase(),
    end = m[3].toUpperCase();
  const number = (pre ? pad(pre, m[2]) : String(+m[2])) + end;
  return { number, total: null, set: null, text: pre + m[2] + end };
}

const plainId = (s) => {
  const m = /^([A-Z]*)0*(\d+)([A-Z]*)$/.exec(String(s ?? "").toUpperCase());
  return m ? m[1] + m[2] + m[3] : String(s ?? "").toUpperCase();
};

// ---- Names ---------------------------------------------------------------
const letters = (s) =>
  String(s ?? "")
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
const alike = (x, y) =>
  x && y ? 1 - edits(x, y) / Math.max(x.length, y.length) : 0;
export const likeness = (a, b) => alike(letters(a), letters(b));

// The line under the name says what the card evolves from: not this card.
const lines = (texts) =>
  texts.flatMap((t) =>
    String(t ?? "")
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

// The known name that best explains the text: { name, number }, or null. `cards`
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
  // A misread number points at some card too. Unless the owner typed it, it must not outweigh a name that
  // was read well.
  const best =
    pointed && (typed || !plainest || pointed.like >= plainest.like - 0.25)
      ? pointed
      : plainest;
  return (
    best && { name: best.name, number: best === pointed ? best.number : null }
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
// whole }. from: "known" matched a card we have, "guess" is only what was read.
// typed: a number the owner has entered, which replaces the ones that were read.
export function parse(reading, cards, typed = null) {
  const read = typed ? [typed] : pickNumbers(reading.number || []);
  const numbers = read.length ? read : pickNumbers([reading.whole]);
  const tries = [reading.name || [], [reading.whole]];
  for (const t of tries) {
    const hit = knownName(t, cards, numbers, !!typed);
    if (hit)
      return {
        name: hit.name,
        from: "known",
        numbers: hit.number
          ? [hit.number, ...numbers.filter((n) => n !== hit.number)]
          : numbers,
      };
  }
  const name = guessName(tries[0]);
  return { name, from: name ? "guess" : "", numbers };
}

// ---- Ranking -------------------------------------------------------------
const ids = new Map();
const idOf = (s) => {
  let x = ids.get(s);
  if (x === undefined) ids.set(s, (x = plainId(s)));
  return x;
};
const numberFits = (c, n) => idOf(c.localId) === idOf(n.number);
// The number alone names the set as well: by its total, its code or its letters.
const pointsAt = (c, n) =>
  numberFits(c, n) && (setFits(c, n) === true || /^[A-Z]{2}/.test(n.number));
// true, false, or null when it cannot be told.
function setFits(c, n) {
  if (!n) return null;
  if (n.set) return setId(c) === n.set;
  const total = totalOf(c);
  if (!n.total || !total) return null;
  if (total === n.total) return true;
  // Gallery cards count separately from the set they came in, and a total that
  // no set has was misread: neither rules a card out.
  return /^[A-Z]/.test(n.number) || !known.has(n.total) ? null : false;
}

// read   { name, sure, number }   sure: a different name rules a record out.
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
  const name = (read.name || "").trim(),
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
    if (typeof c?.id !== "string" || typeof c.name !== "string") continue;
    if (c.localId == null || digital(c) || seen.has(c.id)) continue;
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
    evidence: evidence(x, name, n),
    detail: apart(x, n, top, list),
  });
  return {
    best: view(top),
    others: rest.map(view),
    kind: !n ? "name" : top.like >= 0.5 ? "number" : "loose",
    tied,
  };
}

function evidence({ card, like, same, set }, name, n) {
  const out = [];
  if (!name) out.push({ ok: false, text: "No name to compare" });
  else if (like === 1) out.push({ ok: true, text: "Name matches" });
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
          : { ok: false, text: "Set total could not be checked" },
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
// Sets the finish at the end of the detail text, replacing an earlier answer.
export function withFinish(detail, finish) {
  let text = String(detail ?? "").trim();
  for (const f of Object.values(FINISH))
    if (text.endsWith(" · " + f)) text = text.slice(0, -(f.length + 3));
  return text ? text + " · " + finish : finish;
}
export const finishIn = (detail, list) =>
  list.find((f) => String(detail ?? "").endsWith(" · " + f)) || "";
