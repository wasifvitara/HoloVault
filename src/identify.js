// Turns noisy text read from a card into a name and a number, and ranks card
// records by how well they fit. Pure: no browser, no storage, no network, so it
// is tested in Node (test/identify.mjs).

// The total printed after the slash, by catalogue set id: TCGdex `official`
// counts, read from its public set list on 2026-12-30. Saved cards keep only the
// set's name, so this is what lets "165" point at one set without a request.
// Promo sets print no total and are left out. A newer set that is missing here
// only loses that one piece of evidence.
const TOTALS = Object.fromEntries(
  (
    "base1 102,base2 64,base3 62,base4 130,base5 82,gym1 132,gym2 132,neo1 111," +
    "neo2 75,neo3 64,neo4 105,lc 110,ecard1 165,ecard2 147,ecard3 144,ex1 109," +
    "ex2 100,ex3 97,ex4 95,ex5 101,ex6 112,ex7 109,ex8 107,ex9 106,ex10 115," +
    "ex11 113,ex12 92,ex13 110,ex14 100,ex15 101,ex16 108,pop1 17,pop2 17," +
    "pop3 17,pop4 17,pop5 17,pop6 17,pop7 17,pop8 17,pop9 17,dp1 130,dp2 123," +
    "dp3 132,dp4 106,dp5 100,dp6 146,dp7 100,pl1 127,pl2 111,pl3 147,pl4 99," +
    "ru1 16,hgss1 123,hgss2 95,hgss3 90,hgss4 102,col1 95,bw1 114,bw2 98," +
    "bw3 101,bw4 99,bw5 108,bw6 124,dv1 20,bw7 149,bw8 135,bw9 116,bw10 101," +
    "bw11 113,rc 25,xy0 39,xy1 146,xy2 106,xy3 111,xy4 119,xy5 160,dc1 34," +
    "xy6 108,xy7 98,xy8 162,xy9 122,g1 83,xy10 124,xy11 114,xy12 108,sm1 149," +
    "sm2 145,sm3 147,sm3.5 73,sm4 111,sm5 156,sm6 131,sm7 168,sm7.5 70,sm8 214," +
    "sm9 181,det1 18,sm10 214,sm11 236,sm115 68,sma 94,sm12 236,swsh1 202," +
    "swsh2 192,swsh3 189,swsh3.5 73,swsh4 185,swsh4.5sv 122,swsh4.5 72," +
    "swsh5 163,swsh6 198,swsh7 203,cel25 25,swsh8 264,swsh9 172,swsh9tg 30," +
    "swsh10 189,swsh10tg 30,swsh10.5 78,swsh11 196,swsh11tg 30,swsh12tg 30," +
    "swsh12 195,swsh12.5gg 70,swsh12.5 159,sv01 198,sv02 193,sv03 197," +
    "sv03.5 165,sv04 182,sv04.5 91,sv05 162,sv06 167,sv06.5 64,sv07 142," +
    "sv08 191,sv08.5 131,sv09 159,sv10 182,sv10.5b 86,sv10.5w 86,me01 132," +
    "me02 94,me02.5 217,me03 88,me04 86,me05 84,me06 103,30th 128"
  )
    .split(",")
    .map((x) => x.split(" "))
    .map(([id, n]) => [id, +n]),
);
const KNOWN = new Set(Object.values(TOTALS));

const setId = (c) => c.id.slice(0, Math.max(0, c.id.lastIndexOf("-")));
export const setName = (c) =>
  (typeof c?.set === "string" ? c.set : c?.set?.name) || setId(c);
export const totalOf = (c) => TOTALS[setId(c)] ?? null;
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
      // A rarity mark after the total is often read as one more digit.
      const total =
        [3, 2].map((k) => rest.slice(0, k)).find((x) => KNOWN.has(+x)) ||
        (rest.length <= 3 ? rest : null);
      if (!+n || (total && !KNOWN.has(+total) && +n > +total * 3)) continue;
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
  return KNOWN.has(total) && n <= total * (total < 100 ? 3 : 1.7);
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

// Fewest edits that turn `a` into `b`, or, with `inside`, into any stretch of b.
function edits(a, b, inside = false) {
  let row = Array.from({ length: b.length + 1 }, (_, j) => (inside ? 0 : j));
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++)
      next[j] = Math.min(
        row[j] + 1,
        next[j - 1] + 1,
        row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    row = next;
  }
  return inside ? Math.min(...row) : row[b.length];
}
export function likeness(a, b) {
  const x = letters(a),
    y = letters(b);
  return x && y ? 1 - edits(x, y) / Math.max(x.length, y.length) : 0;
}

// The line under the name says what the card evolves from: not this card.
const lines = (texts) =>
  texts.flatMap((t) =>
    String(t ?? "")
      .split("\n")
      .map((l) => l.replace(/ev[o0][l1i][a-z]{1,4}\s*fr?.*$/i, "").trim())
      .filter(Boolean),
  );

// The known name that best explains the text, or "". `cards` may be any mix of
// records. A record whose number and total were both read needs less of its name.
export function knownName(texts, cards, number = null) {
  const all = lines(texts),
    joined = all.map(letters);
  const words = new Set(
    all.flatMap((l) => l.split(/[^\p{L}\p{N}]+/u).map(letters)),
  );
  let best = null;
  const done = new Set();
  for (const c of cards) {
    if (typeof c?.name !== "string" || digital(c)) continue;
    const exact =
      !!number?.total && !!numberFits(c, number) && totalOf(c) === number.total;
    const key = c.name + exact,
      n = letters(c.name);
    if (!n || done.has(key)) continue;
    done.add(key);
    let d;
    if (n.length <= 4) {
      // Three letters turn up in any noise, so a short name must be a word.
      if (!words.has(n)) continue;
      d = 0;
    } else d = Math.min(n.length, ...joined.map((l) => edits(n, l, true)));
    const like = 1 - d / n.length;
    if (like < (exact ? 0.5 : n.length <= 6 ? 0.8 : n.length < 10 ? 0.75 : 0.7))
      continue;
    // Counting matched letters lets "Pikachu ex" beat "Pikachu" when the text
    // has something like an "ex", and lose when it does not.
    const score = n.length - 2 * d + (exact ? 100 : 0);
    if (
      !best ||
      score > best.score ||
      (score === best.score && n.length > best.size)
    )
      best = { name: c.name, score, size: n.length };
  }
  return best?.name || "";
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
export function parse(reading, cards) {
  const read = pickNumbers(reading.number || []);
  const numbers = read.length ? read : pickNumbers([reading.whole]);
  const tries = [reading.name || [], [reading.whole]];
  for (const t of tries) {
    const name = knownName(t, cards, numbers[0]);
    if (name) return { name, from: "known", numbers };
  }
  const name = guessName(tries[0]);
  return { name, from: name ? "guess" : "", numbers };
}

// ---- Ranking -------------------------------------------------------------
const numberFits = (c, n) => plainId(c.localId) === plainId(n.number);
// true, false, or null when it cannot be told.
function setFits(c, n) {
  if (!n) return null;
  if (n.set) return setId(c) === n.set;
  const total = totalOf(c);
  if (!n.total || !total) return null;
  if (total === n.total) return true;
  // Gallery cards count separately from the set they came in, and a total that
  // no set has was misread: neither rules a card out.
  return /^[A-Z]/.test(n.number) || !KNOWN.has(n.total) ? null : false;
}

// read   { name, sure, number }   sure: the name came from the owner or from a
//        card we have, so a different name counts against a record
// Resolves to { best: candidate | null, others: [up to 4], kind, tied }.
// kind   "number"  the number fits, with the name or the set total
//        "name"    only a name to go on
//        ""        nothing fits well enough to suggest
// candidate: { card, evidence: [{ ok, text }], detail }, detail being what sets
// it apart from the reading and from the other candidates.
export function rank(read, cards) {
  const name = (read.name || "").trim(),
    n = read.number || null;
  const list = [],
    seen = new Set();
  for (const c of cards) {
    if (typeof c?.id !== "string" || typeof c.name !== "string") continue;
    if (c.localId == null || digital(c) || seen.has(c.id)) continue;
    seen.add(c.id);
    const like = name ? likeness(name, c.name) : 0,
      same = n ? numberFits(c, n) : null,
      set = setFits(c, n);
    const named = like >= 0.7;
    const fits = n
      ? same &&
        set !== false &&
        (named || (set === true && (!name || !read.sure || like >= 0.5)))
      : like >= 0.8;
    if (!fits && !named && !(same && set === true)) continue;
    list.push({
      card: c,
      like,
      same,
      set,
      fits,
      score:
        (same ? 4 : 0) + (set === true ? 3 : set === false ? -2 : 0) + 3 * like,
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
    kind: n ? "number" : "name",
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
  else out.push({ ok: false, text: "Set total not given" });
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
