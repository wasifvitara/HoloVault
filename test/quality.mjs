// Photo measurements against generated photos. Pure Node: no browser.
import assert from "node:assert/strict";
import { measure, SIDE, METHOD, ISSUES, LIMITS } from "../src/quality.js";
import { card, drawCard, picture, blurred, glared, dimmed, noisy, smaller } from "./cards.js";

// As the app does it: drawn smaller first, then measured.
const check = (p) => measure(smaller(p, SIDE), Math.max(p.width, p.height));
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
is("a dim room", dimmed(sharp, 0.5), []);
is("a card on a white table", drawCard(picture(1000, 1400, [254, 254, 254]), 200, 250, 600, 860), []);
is("one pocket of a 3 × 3 page", card(500, 700), []);
// Nothing to judge sharpness by is not a blurred photo.
is("an empty grey pocket", noisy(picture(1000, 1400, [90, 90, 96]), 20), []);
is("a sheet of white paper", picture(1000, 1400, [255, 255, 255]), []);

// Blur, at every strength past mild, and measured as rising with it.
let before = clean.edge;
for (const sigma of [2, 5, 8, 12, 20]) {
  const got = is("blur " + sigma, blurred(sharp, sigma), sigma > 2 ? ["blur"] : []);
  assert(got.edge > before, "blur " + sigma + " measured as " + got.edge);
  before = got.edge;
}
is("blur with sensor noise", noisy(blurred(sharp, 8), 20), ["blur"]);
is("a hand that moved sideways", blurred(sharp, 10, true), ["blur"]);
// White print out of focus is not a reflection.
is("blurred white print", blurred(card(1000, 1400, undefined, 7, 255), 6), ["blur"]);

// Glare over the art, over pale print and at the side of the photo.
for (const [x, y] of [[0.55, 0.35], [0.3, 0.25], [0.5, 0.7], [0.9, 0.3]])
  is("glare at " + x + ", " + y, glared(sharp, 0.35, x, y), ["glare"]);

is("dark", dimmed(sharp, 0.2), ["dark"]);
is("very dark", dimmed(sharp, 0.08), ["dark"]);
is("tiny", card(245, 337), ["small"]);
is("tiny and dark", dimmed(card(245, 337), 0.2), ["small", "dark"]);

// Awkward sizes are measured, not refused.
for (const [w, h] of [[1, 1], [3, 900], [900, 3]]) check(picture(w, h));
assert.deepEqual(Object.keys(ISSUES).sort(), Object.keys(LIMITS).sort());
console.log("quality tests passed: " + passed);
