// Parsing and ranking for card suggestions. No browser. The noisy samples are
// what the bundled OCR really returned for card pictures, not invented typos.
import assert from "node:assert/strict";
import {
  finishes,
  finishIn,
  guessName,
  knownName,
  numbersIn,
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
const cards = [
  c("sv03.5-173", "Pikachu", "151"),
  c("sv03.5-025", "Pikachu", "151"),
  c("sv03.5-199", "Charizard ex", "151"),
  c("base1-58", "Pikachu", "Base Set"),
  c("base1-4", "Charizard", "Base Set"),
  c("hgss4-58", "Gligar", "Triumphant"),
  c("base4-87", "Pikachu", "Base Set 2"),
  c("sv08-238", "Pikachu ex", "Surging Sparks"),
  c("swsh7-215", "Umbreon VMAX", "Evolving Skies"),
  c("swsh7-18", "Flareon VMAX", "Evolving Skies"),
  c("swsh9tg-TG12", "Gengar", "Brilliant Stars Trainer Gallery"),
  c("swshp-SWSH123", "Eevee", "SWSH Black Star Promos"),
  c("svp-045", "Paradise Resort", "SVP Black Star Promos"),
  c("sv01-045", "Slowpoke", "Scarlet & Violet"),
  c("base2-60", "Mew", "Jungle"),
  c("sm9-33", "Pikachu & Zekrom GX", "Team Up"),
  c("A1-94", "Pikachu", "Genetic Apex"),
];
const first = (t) => numbersIn(t)[0];

console.log("numbers");
ok("each printed form", () => {
  const is = (t, number, total, set = null) => {
    const { text, ...n } = first(t);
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

console.log("names");
ok("a known name is found inside noise", () => {
  const is = (t, name) => assert.equal(knownName([t], cards), name, t);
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
    knownName(
      ["Evolves from Pikachu\nRaichu 90 HP"],
      [...cards, c("base1-14", "Raichu")],
    ),
    "Raichu",
  );
  assert.equal(knownName(["EvolvesfromPikachu"], cards), "");
});
ok("short names need a word of their own", () => {
  assert.equal(knownName(["TMEWX 3"], cards), "");
  assert.equal(knownName(["= Mew 60"], cards), "Mew");
});
ok("an unknown name is only a guess", () => {
  assert.equal(guessName(["“Cc /Pansage / wb0"]), "Pansage");
  assert.equal(guessName(["BASIC\nIron Bundle 510009"]), "Iron Bundle");
  assert.equal(guessName(["Dragapult ex 320"]), "Dragapult ex");
  assert.equal(guessName(["Stage 1\nTrainer\n2 4 @ x"]), "");
  assert.deepEqual(
    (({ name, from }) => [name, from])(
      parse({ name: ["/Pansage / wb0"], number: [] }, cards),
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
  assert(r.best.evidence.some((e) => !e.ok && /Name differs/.test(e.text)));
});
ok("promo and gallery numbers", () => {
  assert.equal(look("Gengar", "TG12/TG30").best.card.id, "swsh9tg-TG12");
  assert.equal(look("Eevee", "SWSH123").best.card.id, "swshp-SWSH123");
  assert.equal(look("Paradise Resort", "SVP 045").best.card.id, "svp-045");
  assert.equal(look("Slowpoke", "SVP 045").best, null);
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
  assert.equal(finishIn(b, ["Holo", "Reverse holo"]), "Reverse holo");
  assert.equal(finishIn("151 #25", ["Holo"]), "");
});
console.log("identify tests passed: " + passed);
