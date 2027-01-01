// Parsing and ranking for card suggestions. No browser. The noisy samples are
// what the bundled OCR really returned for card pictures, not invented typos.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { checkRow, isCardId } from "../src/schema.js";
import {
  asRead,
  boxesFor,
  certain,
  doubtsIn,
  finishes,
  finishIn,
  guessName,
  knownName,
  likeness,
  numbersIn,
  openIndex,
  ownName,
  parse,
  pickNumbers,
  rank,
  typedNumber,
  withFinish,
} from "../src/identify.js";

let passed = 0;
const ok = (name, run) => {
  run();
  passed++;
  console.log("  ok", name);
};
const c = (id, name, set, more) => ({
  id,
  name,
  localId: id.slice(id.lastIndexOf("-") + 1),
  set,
  ...more,
});
// A small index in the shape of src/catalogue.json.
const small = {
  sets: [
    ["base1", "Base Set", 102, "4|Charizard\n58|Pikachu"],
    ["base2", "Jungle", 64, "60|Mew"],
    ["base4", "Base Set 2", 130, "87|Pikachu"],
    ["neo1", "Neo Genesis", 111, "35|Furret"],
    ["hgss4", "Triumphant", 102, "58|Gligar"],
    ["bw1", "Black & White", 114, "7|Pansage"],
    ["xy1", "XY", 146, "42|Pikachu"],
    ["sm1", "Sun & Moon", 149, "7|Fomantis"],
    ["sm9", "Team Up", 181, "33|Pikachu & Zekrom GX"],
    ["swshp", "SWSH Black Star Promos", 0, "SWSH123|Eevee"],
    ["swsh3", "Darkness Ablaze", 189, "136|Furret"],
    [
      "swsh7",
      "Evolving Skies",
      203,
      "18|Flareon VMAX\n78|Galarian Yamask\n215|Umbreon VMAX",
    ],
    ["swsh9tg", "Brilliant Stars Trainer Gallery", 30, "TG12|Gengar"],
    ["svp", "SVP Black Star Promos", 0, "045|Paradise Resort"],
    ["sv01", "Scarlet & Violet", 198, "045|Slowpoke"],
    ["sv03.5", "151", 165, "025|Pikachu\n173|Pikachu\n199|Charizard ex"],
    ["sv06", "Twilight Masquerade", 167, "130|Dragapult ex"],
    ["sv08", "Surging Sparks", 191, "238|Pikachu ex"],
    ["swsh12.5gg", "Crown Zenith Galarian Gallery", 70, "GG35|Leafeon VSTAR"],
  ],
};
const cards = [...openIndex(small), c("A1-94", "Pikachu", "Genetic Apex")];
const named = (texts, list = cards, numbers) =>
  knownName(texts, list, numbers)?.name || "";
const first = (t) => numbersIn(t)[0];

console.log("numbers");
ok("each printed form", () => {
  const is = (t, number, total, set = null) => {
    const { text, digits, ...n } = first(t);
    assert.deepEqual(n, { number, total, set }, t);
  };
  is("173/165", "173", 165);
  is("018/203", "18", 203);
  is("4/102", "4", 102);
  is("TG12/TG30", "TG12", 30);
  is("GG35/GG70", "GG35", 70);
  is("SWSH123", "SWSH123", null);
  is("SM60", "SM60", null);
  is("XY174", "XY174", null);
  is("SVP 045", "45", null, "svp");
  is("SVP EN 045", "45", null, "svp");
});
ok("each form through OCR noise", () => {
  const is = (t, number, total) => {
    const n = first(t);
    assert(n, "nothing in " + t);
    assert.deepEqual([n.number, n.total], [number, total], t);
  };
  is("| Mew 025/165 @ |", "25", 165);
  is("I73/l65 *", "173", 165);
  is("60/640", "60", 64);
  // A total no set has yet is left as printed, not cut down to one that exists.
  is("007/250", "7", 250);
  is("Hus. MAHOU 42/1460 &", "42", 146);
  is("EE GAMEFREAK. © 1999Wards. 4/102 *x", "4", 102);
  is("\\{' (0) 136/189 o or", "136", 189);
  is("238/19 18", "238", 191);
  is("pL) 130/ 167% %", "130", 167);
  is("0] svi 198/198 ®", "198", 198);
  is("T612/TG30 *", "TG12", 30);
  is("(0) swsHo020", "SWSH020", null);
  is("A ISM 60, Knocked", "SM60", null);
  is("lus. 5ban Graphics XY174 15°14 i", "XY174", null);
  is("5VP EN O45 *", "45", null);
});
ok("a letter in front is offered both ways, on either part", () => {
  const all = (t) => numbersIn(t).map((n) => n.text);
  // The one single letter that can belong: e-Card holos, H1/H32 to H32/H32.
  assert.deepEqual(all("H12/H32"), ["12/32", "H12/H32"]);
  assert.deepEqual(all("H238/H191"), ["238/191"]);
  for (const mark of "DEFGI")
    for (const t of ["238/191", "238/ 191"])
      assert.equal(all(mark + t)[0], "238/191", mark + t);
  assert.equal(all("G 018/203")[0], "018/203");
  assert.equal(all("I173/I165")[0], "173/165");
  assert.equal(all("G238/G191")[0], "238/191");
  assert.equal(all("238/H191")[0], "238/191");
  assert.deepEqual(all("TG12/TG30"), ["TG12/TG30", "12/30"]);
  assert.equal(all("FTG12/TG30")[0], "TG12/TG30");
  assert.equal(all("GSWSH020")[0], "SWSH020");
  assert.equal(all("H SVP EN 045")[0], "SVP 045");
});
ok("dates, moves and noise are not numbers", () => {
  for (const t of [
    "Illus. Mitsuhiro Arita © 1995,96,98,99 Nintendo",
    "WHIBTEN357 79720 7 Ci",
    "2341558 4",
    "LA D271 572038",
    "weakness x2 resistance -30 retreat",
    "",
    null,
  ])
    assert.deepEqual(numbersIn(t), [], String(t));
});
ok("bands vote, and an impossible number seen once is dropped", () => {
  assert.deepEqual(
    pickNumbers(["075/203", "018/203", "x 018/203 4"]).map((n) => n.text),
    ["018/203", "075/203"],
  );
  assert.deepEqual(pickNumbers(["3/470", "190/100", "798/198"]), []);
});
ok("typed numbers", () => {
  assert.equal(typedNumber(" 173 ").number, "173");
  assert.equal(typedNumber("#018").number, "18");
  assert.equal(typedNumber("tg5").number, "TG05");
  assert.equal(typedNumber("swsh 20").number, "SWSH020");
  assert.equal(typedNumber("173/165").total, 165);
  assert.equal(typedNumber("svp 045").set, "svp");
  for (const t of ["", "abc", "0", "/165", null])
    assert.equal(typedNumber(t), null);
});

ok("a typed number is taken as typed", () => {
  const is = (t, number, total, set = null) => {
    const n = typedNumber(t);
    assert.deepEqual([n.number, n.total, n.set], [number, total, set], t);
  };
  is("5/999", "5", 999);
  is("60/640", "60", 640);
  is("173/", "173", null);
  is("I73/165", "I73", 165);
  is("tg12 / tg30", "TG12", 30);
  is("SVP EN 045", "45", null, "svp");
  for (const t of ["5M60", "173/l65", "5/0", "1/2/3", "4/1020"])
    assert.equal(typedNumber(t), null, t);
  // The same text read from a photo is still corrected.
  assert.equal(first("60/640").total, 64);
});

console.log("names");
ok("a known name is found inside noise", () => {
  const is = (t, name) => assert.equal(named([t]), name, t);
  is("Pikachu 60 HP", "Pikachu");
  is("BASIC pao h AD. - #559 Pikachul@g 200%", "Pikachu");
  is("viax fUmbreonVimx, 3100", "Umbreon VMAX");
  is("Char IZ ard", "Charizard");
  is("#455 PikachuleX” / aw200 4", "Pikachu ex");
  is(
    "(==: Pikachulekrom (2 , 240 4\nPikachu&Zekrom (XX, 24",
    "Pikachu & Zekrom GX",
  );
  is("TFlafeonVi ry 8 y=\nFlareonVim ry", "Flareon VMAX");
});
ok("the card it evolves from is not the card", () => {
  assert.equal(
    named(
      ["Evolves from Pikachu\nRaichu 90 HP"],
      [...cards, c("base1-14", "Raichu")],
    ),
    "Raichu",
  );
  assert.equal(named(["EvolvesfromPikachu"]), "");
});
ok("short names need a word of their own", () => {
  assert.equal(named(["TMEWX 3"]), "");
  assert.equal(named(["= Mew 60"]), "Mew");
});
ok("an unknown name is only a guess", () => {
  assert.equal(guessName(["“Cc /Pansage / wb0"]), "Pansage");
  assert.equal(guessName(["BASIC\nIron Bundle 510009"]), "Iron Bundle");
  assert.equal(guessName(["Dragapult ex 320"]), "Dragapult ex");
  assert.equal(guessName(["Stage 1\nTrainer\n2 4 @ x"]), "");
  assert.deepEqual(
    (({ name, from }) => [name, from])(
      parse({ name: ["/Pansage / wb0"], number: [] }, []),
    ),
    ["Pansage", "guess"],
  );
});
ok("number and total let a badly read name through", () => {
  const p = parse(
    { name: ["fi Pavradice Recart"], number: ["SVP EN 045"] },
    cards,
  );
  assert.equal(p.name, "Paradise Resort");
  assert.equal(p.numbers[0].set, "svp");
});
ok("a known name settles which reading of the number was right", () => {
  const p = parse(
    { name: ["TFlareonVim ry"], number: ["078/203", "078/203", "018/203"] },
    cards,
  );
  assert.equal(p.name, "Flareon VMAX");
  assert.deepEqual(
    p.numbers.map((n) => n.text),
    ["018/203", "078/203"],
  );
});
ok("a misread number does not outweigh a name that was read well", () => {
  const p = parse({ name: ["Umbreon VMAX 310"], number: ["58/102"] }, cards);
  assert.equal(p.name, "Umbreon VMAX");
});
ok("a typed number settles a name that was only half legible", () => {
  const seen = { name: ["Lisia\n¢ Pikzcwu"], number: ["|"] };
  const list = [c("x1-1", "Lisia"), ...cards];
  assert.equal(parse(seen, list).name, "Lisia");
  assert.equal(parse(seen, list, typedNumber("58/102")).name, "Pikachu");
});
ok("what was read is kept apart from what it was matched to", () => {
  const noisy = parse({ name: ["Pikachul@g 200%"], number: [] }, cards);
  assert.deepEqual(
    [noisy.name, noisy.read, noisy.exact, noisy.nameIn],
    ["Pikachu", "Pikachul@g 200%", false, "strip"],
  );
  assert(parse({ name: ["Pikachu 60"], number: [] }, cards).exact);
  assert(parse({ name: ["=Pikachu & Zekrom GX 2"], number: [] }, cards).exact);
  const far = parse(
    { name: ["~"], number: [""], whole: "Pikachu\n58/102" },
    cards,
  );
  assert.deepEqual([far.nameIn, far.numbersIn], ["whole", "whole"]);
});
ok("words every card prints do not make a name", () => {
  const list = [
    c("x1-1", "Pokémon Center"),
    c("x1-2", "Ace Trainer"),
    ...cards,
  ];
  assert.equal(named(["Basic Pokémon ce"], list), "");
  assert.equal(named(["1e TRAINER"], list), "");
  assert.equal(
    named(
      ["Infernape v.40 100"],
      [c("x1-3", "Infernape V"), c("x1-4", "Infernape")],
    ),
    "Infernape",
  );
});
ok("the whole photo is used when the bands say nothing", () => {
  const p = parse(
    { name: ["~ ="], number: ["", "|"], whole: "xx\nPikachu\n58/102 *" },
    cards,
  );
  assert.deepEqual([p.name, p.numbers[0].text], ["Pikachu", "58/102"]);
});

console.log("ranking");
const look = (name, number, list = cards, sure = true) =>
  rank({ name, sure, number: typedNumber(number) }, list);
ok("same name in several sets", () => {
  const r = look("Pikachu", "173/165");
  assert.equal(r.best.card.id, "sv03.5-173");
  assert.equal(r.kind, "number");
  assert.equal(r.best.detail, "set total 165 matches");
  assert(r.best.evidence.every((e) => e.ok));
  assert(r.others.length > 0 && r.others.length <= 4);
  assert(r.others.some((o) => o.detail === "number is 025, not 173"));
});
ok("same number in several sets", () => {
  const twins = [
    c("base4-58", "Pikachu", "Base Set 2"),
    c("hgss4-58", "Pikachu", "Triumphant"),
    c("sm1-58", "Pikachu", "Sun & Moon"),
    ...cards,
  ].filter((x) => x.id !== "hgss4-58");
  const r = look("Pikachu", "58/102", twins);
  assert.equal(r.best.card.id, "base1-58");
  assert.match(
    r.others.find((o) => o.card.id === "sm1-58").detail,
    /same number, but its set total is 149, not 102/,
  );
  // Without the total nothing separates them, and that is said.
  const open = look("Pikachu", "58", twins);
  assert.equal(open.tied, 3);
  assert.equal(open.others[0].detail, "same number in a different set");
});
ok("same number and total, different name", () => {
  assert.equal(look("Pikachu", "58/102").best.card.id, "base1-58");
  assert.equal(look("Gligar", "58/102").best.card.id, "hgss4-58");
  assert.equal(look("Snorlax", "58/102").best, null);
});
ok("a name nobody vouches for does not rule out a number and total", () => {
  const r = look("Xqzwv", "173/165", cards, false);
  assert.equal(r.best.card.id, "sv03.5-173");
  assert.equal(r.kind, "loose");
  assert(r.best.evidence.some((e) => !e.ok && /Name differs/.test(e.text)));
});
ok("a total no set has is never reported as a match", () => {
  // Every set here is known to have another total, so none of them fits.
  assert.equal(look("Pansage", "7/999").best, null);
  const next = look("Pansage", "7/999", [c("zz01-7", "Pansage", "Next Set")]);
  assert(
    next.best.evidence.some(
      (e) => !e.ok && /999 could not be checked/.test(e.text),
    ),
  );
});
ok("a name matched to a noisy reading is not called read", () => {
  const r = rank(
    {
      name: "Pikachu",
      sure: true,
      number: typedNumber("173/165"),
      heard: "Pikachul@g",
    },
    cards,
  );
  assert.deepEqual(r.best.evidence[0], {
    ok: false,
    text: "Name was read as “Pikachul@g”; closest is Pikachu",
  });
});
ok("promo and gallery numbers", () => {
  assert.equal(look("Gengar", "TG12/TG30").best.card.id, "swsh9tg-TG12");
  assert.equal(look("Eevee", "SWSH123").best.card.id, "swshp-SWSH123");
  assert.equal(look("Paradise Resort", "SVP 045").best.card.id, "svp-045");
  assert.equal(look("Slowpoke", "SVP 045").best, null);
  // With no name at all, the letters still say which set.
  assert.equal(look("", "SWSH123").best.card.id, "swshp-SWSH123");
});
ok("a name alone is ranked by name and says so", () => {
  const r = look("Pikachu", "");
  assert.equal(r.kind, "name");
  assert.equal(r.best.card.name, "Pikachu");
  assert(r.others.every((o) => /^number /.test(o.detail)));
  assert(
    r.best.evidence.some((e) => !e.ok && /Number not compared/.test(e.text)),
  );
});
ok("nothing is suggested when nothing fits", () => {
  assert.equal(look("Pikachu", "999").best, null);
  assert.equal(look("Snorlax", "").best, null);
  assert.equal(look("", "").best, null);
  assert.equal(look("", "12").best, null);
});
ok("phone-game cards and broken records are never suggested", () => {
  const r = look("Pikachu", "94", [
    ...cards,
    null,
    {},
    { id: "x-94", name: 5, localId: "94" },
  ]);
  assert.equal(r.best, null);
});

ok("a set the index lacks has no total to go by", () => {
  const next = c("zz01-7", "Pansage", "Next Set");
  const r = look("Pansage", "7/114", [next]);
  assert.equal(r.best.card.id, "zz01-7");
  assert(
    r.best.evidence.some((e) => !e.ok && /could not be checked/.test(e.text)),
  );
  assert.equal(
    look("Pansage", "7/114", [next, ...cards]).best.card.id,
    "bw1-7",
  );
});

console.log("the real index");
const raw = JSON.parse(
  await readFile(new URL("../src/catalogue.json", import.meta.url), "utf8"),
);
const real = openIndex(raw);
ok("it is whole and well formed", () => {
  assert.equal(real.length, raw.cards);
  assert(real.length > 20000 && real.length < 60000, "cards: " + real.length);
  assert(raw.sets.length > 180, "sets: " + raw.sets.length);
  assert.match(raw.date, /^\d{4}-\d\d-\d\d$/);
  assert.equal(new Set(real.map((x) => x.id)).size, real.length);
  for (const x of real) {
    assert(isCardId(x.id) && /^[a-z0-9]/.test(x.id), x.id);
    assert(x.name && x.set && x.localId, x.id);
  }
});
ok("known printings resolve from a name and a typed number", () => {
  for (const [name, number, id] of [
    ["Pikachu", "173/165", "sv03.5-173"],
    ["Pikachu", "58/102", "base1-58"],
    ["Charizard", "4/102", "base1-4"],
    ["Umbreon VMAX", "215/203", "swsh7-215"],
    ["Pikachu ex", "238/191", "sv08-238"],
    ["Pikachu", "SWSH020", "swshp-SWSH020"],
    ["Paradise Resort", "SVP 045", "svp-045"],
  ]) {
    const r = look(name, number, real);
    assert.equal(r.best?.card.id, id, name + " " + number);
    assert.equal(r.tied, 1, name + " " + number + " tied " + r.tied);
  }
});

ok("the cards decide whether a letter belongs to the number", () => {
  const read = (name, number) => {
    const p = parse({ name: [name], number: [number] }, real);
    const r = rank({ name: p.name, sure: true, number: p.numbers[0] }, real);
    return [p.numbers[0].text, r.best?.card.id];
  };
  assert.deepEqual(read("Pikachu ex 200", "H238/H191"), [
    "238/191",
    "sv08-238",
  ]);
  assert.deepEqual(read("Umbreon VMAX", "E215/203"), ["215/203", "swsh7-215"]);
  // e-Card holos really are numbered H1 to H32.
  const holo = real.find(
    (x) => /^ecard2-H\d+$/.test(x.id) && x.name.length > 6,
  );
  const at = holo.localId + "/H32";
  assert.deepEqual(read(holo.name, at)[0], at);
  assert.match(read(holo.name, at)[1], /^ecard\d-H/);
  const gallery = real.find((x) => x.id === "swsh9tg-TG12");
  assert.deepEqual(read(gallery.name, "TG12/TG30"), [
    "TG12/TG30",
    "swsh9tg-TG12",
  ]);
  // Nothing fits: the plain digits, for the owner to check.
  assert.deepEqual(read("Zorblax", "H007/H191"), ["007/191", undefined]);
});
ok("5/999 is not turned into the 99 of a set that has 99", () => {
  const five = real.find((x) => x.id === "pl4-5");
  assert.equal(look(five.name, "5/99", real).best.card.id, "pl4-5");
  assert.equal(look(five.name, "5/999", real).best, null);
});
ok("one rule for catalogue ids", () => {
  for (const id of ["sv03.5-173", "swsh12.5gg-GG35", "2011bw-1", "tk-ex-p-1"])
    assert(isCardId(id), id);
  for (const id of [
    "exu-!",
    "exu-?",
    "exu-%3F",
    "a..b",
    "a/b",
    "a:b",
    "a",
    "",
    "x".repeat(41),
    "a-1\n",
    null,
    7,
  ])
    assert(!isCardId(id), String(id));
  const odd = { sets: [["exu", "Unown", 28, "!|Unown\n?|Unown\nA|Unown"]] };
  assert.deepEqual(
    openIndex(odd).map((x) => x.id),
    ["exu-A"],
  );
  assert.throws(() =>
    checkRow("cards", { id: "exu-!", name: "Unown", set: "x" }),
  );
  assert.equal(look("Unown", "", [c("exu-!", "Unown")]).best, null);
  openIndex(raw);
});
ok("hostile text of 50,000 characters does not hold anything up", () => {
  const n = 50000;
  const texts = [
    "#" + " ".repeat(n),
    "#" + " ".repeat(n) + "x",
    "A" + "-".repeat(n) + "b",
    "-".repeat(n),
    "Ev" + "ol ".repeat(n / 3),
    "9 ".repeat(n / 2),
    "1/".repeat(n / 2),
    "x".repeat(n),
    "Pikachu ".repeat(n / 8),
    "\u0301".repeat(n),
    "\n".repeat(n),
  ];
  const slow = [];
  const time = (what, limit, run) => {
    run();
    const at = performance.now();
    run();
    const ms = performance.now() - at;
    slow.push([ms, what]);
    assert(ms < limit, what + " took " + ms.toFixed(1) + " ms");
  };
  texts.forEach((t, k) => {
    time("typedNumber " + k, 10, () => typedNumber(t));
    time("numbersIn " + k, 10, () => numbersIn(t));
    time("guessName " + k, 10, () => guessName([t]));
    time("likeness " + k, 10, () => likeness(t, t));
    time("withFinish " + k, 10, () => withFinish(t, "Holo"));
    // Against all 21,000 cards.
    time("rank " + k, 60, () => rank({ name: t, number: null }, real));
    time("parse " + k, 500, () =>
      parse({ name: [t, t], number: [t, t, t, t, t], whole: t }, real),
    );
  });
  slow.sort((a, b) => b[0] - a[0]);
  const worst = (w) => slow.find((x) => x[1].startsWith(w))[0].toFixed(1);
  console.log(
    "     slowest, ms: " +
      ["typedNumber", "numbersIn", "guessName", "likeness", "rank", "parse"]
        .map((w) => w + " " + worst(w))
        .join(", "),
  );
});

console.log("finish");
ok("only the listed finishes, in words", () => {
  const v = {
    normal: true,
    reverse: true,
    holo: false,
    firstEdition: false,
    wPromo: false,
  };
  assert.deepEqual(finishes({ variants: v }), ["Normal", "Reverse holo"]);
  assert.deepEqual(finishes({ variants: { holo: true } }), ["Holo"]);
  assert.deepEqual(finishes({}), []);
});
ok("a second answer replaces the first", () => {
  const a = withFinish("151 #25", "Holo"),
    b = withFinish(a, "Reverse holo");
  assert.equal(b, "151 #25 · Reverse holo");
  assert.equal(withFinish(b, "Holo"), "151 #25 · Holo");
  // Any number of earlier ones, in any order, and text that is only a finish.
  assert.equal(withFinish("151 #25 · Holo · Normal", "Reverse holo"), b);
  assert.equal(withFinish("151 #25 · Normal · Holo", "Reverse holo"), b);
  assert.equal(withFinish("Holo", "Normal"), "Normal");
  assert.equal(withFinish("Holo · Normal", "Holo"), "Holo");
  assert.equal(withFinish("", "Holo"), "Holo");
  assert.equal(finishIn("Holo", ["Normal", "Holo"]), "Holo");
  assert.equal(finishIn(b, ["Holo", "Reverse holo"]), "Reverse holo");
  assert.equal(finishIn("151 #25", ["Holo"]), "");
});
ok("a name the app made up is not the owner's", () => {
  for (const t of ["", "  ", "Pocket 3", "Card 12", undefined]) assert.equal(ownName(t), "");
  for (const t of ["Pikachu", "Card 12 ex", "Pocket"]) assert.equal(ownName(t), t);
});
ok("certain is one printing with nothing left to check", () => {
  const yes = { ok: true, text: "" },
    best = (...evidence) => ({ kind: "number", tied: 1, best: { evidence } });
  assert.equal(certain(best(yes, yes), []), true);
  assert.equal(certain(best(yes, yes), ["a doubt"]), false);
  assert.equal(certain(best(yes, { ok: false, text: "" }), []), false);
  assert.equal(certain({ ...best(yes), tied: 2 }, []), false);
  assert.equal(certain({ ...best(yes), kind: "loose" }, []), false);
  assert.equal(certain({ ...best(yes), kind: "name" }, []), false);
  assert.equal(certain({ best: null, kind: "", tied: 0 }, []), false);
});
ok("a second reading of the number, or a Claude that is not sure, is a doubt", () => {
  const two = [
    { text: "025/165", digits: "025/165" },
    { text: "173/165", digits: "173/165" },
  ];
  const parsed = (numbers) => ({ name: "Pikachu", from: "known", exact: true, read: "Pikachu", numbers });
  const told = (confidence, more) => ({ name: "Pikachu", number: "025/165", confidence, ...more });
  const doubts = (...a) => doubtsIn(boxesFor(...a));
  assert.deepEqual(doubts("", parsed(two.slice(0, 1)), null), []);
  assert.deepEqual(doubts("", parsed(two), null), ["The number was read as 025/165 or 173/165"]);
  // The same digits with a stray letter are one reading.
  assert.deepEqual(doubts("", parsed([two[0], { text: "G025/165", digits: "025/165" }]), null), []);
  assert.deepEqual(doubts("", parsed(two), told("high")), []);
  for (const c of ["medium", "low"])
    assert.deepEqual(doubts("", parsed([]), told(c)), ["Claude’s confidence in this is " + c]);
  // Not when nothing of Claude's is used.
  assert.deepEqual(doubts("Pikachu", parsed([]), told("low", { name: "Mew", number: "" })), []);
});
ok("the owner's name comes first, then Claude's reading, then the phone's", () => {
  const parsed = { name: "Mew", from: "known", exact: false, read: "Mevv", numbers: [{ text: "60/64", number: "60" }] },
    told = { name: "Pikachu", number: "58/102", confidence: "low" };
  const read = (...a) => {
    const b = boxesFor(...a),
      r = asRead(b);
    return [b.name, b.number, r.sure, r.heard, r.claudeName, r.claudeNumber];
  };
  assert.deepEqual(read("", parsed, null), ["Mew", "60/64", true, "Mevv", false, false]);
  assert.deepEqual(read("", parsed, told), ["Pikachu", "58/102", false, "", true, true]);
  assert.deepEqual(read("", parsed, { ...told, confidence: "high", number: "" }), ["Pikachu", "60/64", true, "", true, false]);
  assert.deepEqual(read("Abra", parsed, told), ["Abra", "58/102", true, "", false, true]);
});
console.log("identify tests passed: " + passed);
