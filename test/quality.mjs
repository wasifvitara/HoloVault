// Photo measurements against generated photos. Pure Node: no browser.
import assert from "node:assert/strict";
import { measure, SIDE, WINDOW, METHOD, ISSUES, LIMITS } from "../src/quality.js";
import {
  card, drawCard, picture, print, blank, blurred, glared, dimmed, crushed, noisy, smaller, middle, jpeg,
} from "./cards.js";

// As the app does it: stored as a JPEG, decoded, then a small copy of the whole
// photo and the middle of it. Every picture here is within the stored size.
const look = (p) =>
  measure(smaller(p, SIDE), Math.max(p.width, p.height), middle(p, WINDOW));
const check = (p) => look(jpeg(p));
let passed = 0;
const is = (name, p, wanted) => {
  const got = check(p);
  assert.deepEqual(got.issues, wanted, name + ": " + JSON.stringify(got));
  assert.equal(got.v, METHOD);
  passed++;
  if (process.env.VERBOSE) console.log("  ok", name, JSON.stringify(got));
  return got;
};

// Good photos, and mild problems, say nothing.
const sharp = card();
const clean = is("sharp", sharp, []);
is("sharp with sensor noise", noisy(sharp, 20), []);
is("sharp, white print blown out", card(1000, 1400, undefined, 7, 255), []);
is("slightly soft", blurred(sharp, 1), []);
is("a little soft", blurred(sharp, 2), []);
is("a small reflection", glared(sharp, 0.12), []);
is("ordinary indoor light", dimmed(sharp, 0.6), []);
is("a dim room", dimmed(sharp, 0.5), []);
is("a card on a white table", drawCard(picture(1000, 1400, [254, 254, 254]), 200, 250, 600, 860), []);
is("one pocket of a 3 × 3 page", card(500, 700), []);
// Nothing to judge sharpness by is not a blurred photo.
is("an empty grey pocket", noisy(picture(1000, 1400, [90, 90, 96]), 20), []);
is("an empty black pocket", noisy(picture(660, 885, [24, 24, 26]), 6), []);
is("a sheet of white paper", picture(1000, 1400, [255, 255, 255]), []);

is("small print", print(), []);
is("small print with sensor noise", noisy(print(), 20), []);

// Blur in pixels of the stored photo: 2 is quiet and 3 is not, whatever the
// size of the card or its print, and it is measured as rising.
for (const [name, p] of [
  ["card", sharp],
  ["pocket", card(857, 1200)],
  ["small pocket", card(500, 700)],
  ["small print", print()],
]) {
  let before = check(p).edge;
  for (const sigma of [1, 2, 3, 4, 6]) {
    const got = is(name + ", blur " + sigma, blurred(p, sigma), sigma > 2 ? ["blur"] : []);
    assert.equal(got.from, "middle");
    assert(got.edge > before, name + ", blur " + sigma + " measured as " + got.edge);
    before = got.edge;
  }
}
// The small steps a JPEG leaves in smooth areas do not pass for sharp edges,
// even in a file saved twice, or at a much lower quality than the app's.
for (const quality of [84, 50, 30]) {
  const got = is("blur 5, first saved at " + quality, jpeg(blurred(sharp, 5), quality), ["blur"]);
  const plain = look(blurred(sharp, 5));
  assert(Math.abs(got.edge - plain.edge) < 1, quality + ": " + got.edge + ", " + plain.edge);
}
for (const sigma of [8, 12, 20]) is("blur " + sigma, blurred(sharp, sigma), ["blur"]);
is("blur 2 with sensor noise", noisy(blurred(sharp, 2), 20), []);
for (const sigma of [3, 8])
  is("blur " + sigma + " with sensor noise", noisy(blurred(sharp, sigma), 20), ["blur"]);
is("a hand that moved a little", blurred(sharp, 2, true), []);
for (const sigma of [3, 10])
  is("a hand that moved sideways " + sigma, blurred(sharp, sigma, true), ["blur"]);

// Nothing to go by in the middle: the whole photo decides, by its own limit.
for (const [sigma, issues] of [[0, []], [2, []], [5, ["blur"]]]) {
  const p = blank(sharp, 800);
  const got = is("bare middle, blur " + sigma, sigma ? blurred(p, sigma) : p, issues);
  assert.equal(got.from, "whole");
}
// The same without the detail pixels, and at the same scale.
const alone = (p) => {
  const saved = jpeg(p);
  return measure(smaller(saved, SIDE), Math.max(p.width, p.height));
};
assert.deepEqual([alone(sharp).from, alone(sharp).issues], ["whole", []]);
assert.deepEqual(alone(blurred(sharp, 5)).issues, ["blur"]);

// White print out of focus is not a reflection.
is("blurred white print", blurred(card(1000, 1400, undefined, 7, 255), 6), ["blur"]);

// Glare over the art, over pale print and at the side of the photo.
for (const [x, y] of [[0.55, 0.35], [0.3, 0.25], [0.5, 0.7], [0.9, 0.3]])
  is("glare at " + x + ", " + y, glared(sharp, 0.35, x, y), ["glare"]);

is("dark", dimmed(sharp, 0.2), ["dark"]);
is("brightness lowered, detail lost", crushed(sharp, 145), ["dark"]);
is("very dark", dimmed(sharp, 0.08), ["dark"]);
is("tiny", card(245, 337), ["small"]);
is("tiny and dark", dimmed(card(245, 337), 0.2), ["small", "dark"]);

// Awkward sizes are measured, not refused.
for (const [w, h] of [[1, 1], [3, 900], [900, 3]]) check(picture(w, h));
// Every issue has a limit; blur has a second one for the whole photo.
assert.deepEqual([...Object.keys(ISSUES), "soft"].sort(), Object.keys(LIMITS).sort());
console.log("quality tests passed: " + passed);
