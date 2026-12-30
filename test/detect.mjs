// Finding and straightening a card, on generated frames whose true corners are
// known. SHOW=1 also prints every frame that was missed or wrong.
import assert from "node:assert/strict";
import {
  FRAME, findCard, refine, warp, sizeOf, lookOf, alike, inverted, areaOf, homography, project,
} from "../src/detect.js";
import { RULES, SAY, improves, mismatch, watcher, whole } from "../src/live.js";
import { bench } from "../src/bench.js";
import { picture, noisy, blurred, smaller, glared, crushed } from "./cards.js";
import {
  rng, plain, felt, wood, clutter, tiles, cardArt, place, lay, shaded, hand, sheet, bar, polygon,
} from "./frames.js";

let passed = 0;
const ok = (name) => (passed++, console.log("  ok " + name));
const W = 240,
  H = FRAME;
// A corner may be out by this many pixels of the small frame: 1.3% of the height
// of a card that fills three quarters of it. refine() then closes most of that.
const NEAR = 3;
const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
// Corner by corner, so a card found upside down is wrong. Only one lying on its
// side may be read either way up.
const errorOf = (found, real, either = false) =>
  Math.min(...(either ? [0, 2] : [0]).map((t) => Math.max(...real.map((p, k) => far(p, found[(k + t) % 4])))));

const TONES = [[62, 66, 74], [180, 176, 168], [40, 44, 50], [90, 120, 160]];
// Drawn once each, then copied.
const drawn = new Map();
const kept = (name, draw) => (s) => {
  if (!drawn.has(name + s)) drawn.set(name + s, draw(s));
  const p = drawn.get(name + s);
  return { ...p, data: p.data.slice() };
};
const GROUNDS = {
  plain: kept("plain", (s) => plain(W, H, TONES[s % 4])),
  felt: kept("felt", (s) => felt(W, H, s)),
  wood: kept("wood", (s) => wood(W, H, s)),
  clutter: kept("clutter", (s) => clutter(W, H, s)),
  tiles: kept("tiles", () => tiles(W, H)),
};
const POSES = {
  straight: (r) => ({ tall: 0.55 + 0.3 * r(), x: 0.45 + 0.1 * r(), y: 0.45 + 0.1 * r() }),
  turned: (r) => ({ tall: 0.5 + 0.18 * r(), turn: -40 + 80 * r() }),
  "on its side": (r) => ({ tall: 0.45 + 0.1 * r(), turn: 80 + 20 * r() }),
  "tilted to 32°": (r) => ({
    tall: 0.6 + 0.2 * r(), turn: -10 + 20 * r(), nod: -32 + 64 * r(), lean: -32 + 64 * r(), focal: 0.65 + 0.35 * r(),
  }),
  small: (r) => ({ tall: 0.3 + 0.12 * r(), x: 0.35 + 0.3 * r(), y: 0.35 + 0.3 * r(), turn: -20 + 40 * r() }),
};
const KINDS = ["yellow", "silver", "white", "full", "dark"];
const camera = (p, s) => noisy(blurred(shaded(p, 0.2), 0.6), 10, s + 1);

// found: within NEAR. inner: outlined the printed frame just inside the edge.
// wrong: outlined something else. missed: said there is no card.
const times = [];
function trial(ground, pose, kind, s, change = (p) => p) {
  const r = rng(s * 77 + 13);
  r();
  const real = place(W, H, POSES[pose](r));
  if (real.some(([x, y]) => x < 3 || y < 3 || x > W - 4 || y > H - 4)) return null;
  const p = camera(change(lay(GROUNDS[ground](s), cardArt(kind, s), real), real), s);
  const start = performance.now(),
    found = findCard(p);
  times.push(performance.now() - start);
  if (!found) return "missed";
  const e = errorOf(found.corners, real, pose === "on its side");
  if (process.env.SHOW && e > NEAR) console.log("     ", ground, pose, kind, s, e.toFixed(1));
  if (e <= NEAR) return "found";
  return areaOf(found.corners) < areaOf(real) && e < 0.075 * far(real[0], real[3]) ? "inner" : "wrong";
}
const tally = () => ({ n: 0, found: 0, inner: 0, wrong: 0, missed: 0 });
const add = (t, was) => was && (t.n++, t[was]++);
const line = (name, t) =>
  "    " + name.padEnd(30) + (t.found + "/" + t.n).padStart(8) + " found, " +
  t.inner + " inner frame, " + t.wrong + " wrong, " + t.missed + " missed";

{
  const by = {},
    all = tally(),
    clear = tally(),
    dark = tally();
  for (const ground in GROUNDS)
    for (const pose in POSES)
      for (let s = 0; s < 40; s++) {
        const kind = KINDS[s % 5],
          was = trial(ground, pose, kind, s);
        // A near-black card on felt or a dark table hardly shows an edge at all.
        if (kind === "dark") {
          add(dark, was);
          continue;
        }
        for (const t of [all, (by[ground] ??= tally()), (by[pose] ??= tally())]) add(t, was);
        if (ground !== "tiles" && pose !== "small") add(clear, was);
      }
  for (const k in by) console.log(line(k, by[k]));
  console.log(line("every light or coloured card", all));
  console.log(line("black-bordered cards", dark));
  assert(clear.found / clear.n > 0.96, "found on ordinary backgrounds: " + clear.found + "/" + clear.n);
  assert(clear.wrong / clear.n < 0.02, "wrong outlines: " + clear.wrong);
  assert(dark.found / dark.n > 0.68 && dark.wrong / dark.n < 0.05, "black borders");
  assert(all.found / all.n > 0.88 && all.wrong / all.n < 0.03);
  ok("a card's corners are found within " + NEAR + " px of a " + W + " × " + H + " frame");
}
{
  const conditions = {
    "noise twice as strong": (p) => noisy(p, 22, 9),
    "soft focus": (p) => blurred(p, 1.6),
    "dim light": (p) => crushed(p, 25),
    "reflection on the card": (p) => glared(p, 0.22, 0.5, 0.4),
    "a fingertip over one side": (p, c) => {
      const x = c[0][0] * 0.55 + c[3][0] * 0.45,
        y = c[0][1] * 0.55 + c[3][1] * 0.45;
      return bar(p, x - 14, y, 56, 0.13 * far(c[0], c[3]), 0.15, [214, 160, 132]);
    },
  };
  // A silver card on a pale grey table has next to no edge left in these.
  const unseen = tally();
  for (const name in conditions) {
    const t = tally();
    for (const ground of ["plain", "felt", "wood"])
      for (let s = 0; s < 40; s++) {
        const lost = ground === "plain" && s % 4 === 1;
        add(lost ? unseen : t, trial(ground, "straight", KINDS[s % 4], s, conditions[name]));
      }
    console.log(line(name, t));
    assert(t.found / t.n > 0.8, name);
    assert(t.wrong / t.n < 0.05, name);
  }
  console.log(line("the same, silver on pale grey", unseen));
  // What it should not claim to find.
  const covered = tally();
  for (let s = 0; s < 40; s++)
    add(covered, trial("felt", "straight", KINDS[s % 4], s, (p, c) =>
      polygon(p, [[c[2][0] - 60, c[2][1] + 9], [c[2][0] + 9, c[2][1] - 70], [c[2][0] + 60, c[2][1] + 60]], [214, 160, 132])));
  console.log(line("a hand over one corner", covered));
  assert(covered.wrong <= 2, "outlined something else with a corner covered: " + covered.wrong);
  ok("noise, soft focus, dim light, a reflection and a fingertip are coped with");
}
{
  const nothing = (name, make, most = 0, n = 60) => {
    let hits = 0;
    for (let s = 0; s < n; s++) if (findCard(camera(make(s), s))) hits++;
    console.log("    " + name.padEnd(30) + (hits + "/" + n).padStart(8) + " wrongly outlined");
    assert(hits <= most, name + ": " + hits);
  };
  for (const ground in GROUNDS) nothing("empty: " + ground, GROUNDS[ground]);
  nothing("a hand", (s) => hand(W, H, s));
  const paper = (ratio) => (s) => sheet(W, H, { tall: 0.5 + 0.004 * s, turn: s - 30, ratio });
  nothing("letter paper (0.773)", paper(8.5 / 11));
  nothing("a square note", paper(1));
  nothing("a long receipt (0.5)", paper(0.5));
  // 7% from a card's shape, where the line has to be drawn somewhere.
  nothing("a photo print (0.667)", paper(4 / 6), 9);
  const grid = (n) => (s) => {
    const p = plain(W, H, [30, 32, 38]);
    for (let k = 0; k < n * n; k++) {
      const tall = 0.86 / n;
      lay(p, cardArt(KINDS[(k + s) % 4], k + s), place(W, H, {
        tall: tall * 0.96, x: 0.5 + ((k % n) - (n - 1) / 2) * tall * (63 / 88) * (H / W),
        y: 0.5 + (Math.floor(k / n) - (n - 1) / 2) * tall,
      }), { shadow: 0 });
    }
    return p;
  };
  for (const n of [2, 3]) {
    let whole = 0;
    for (let s = 0; s < 20; s++) if ((findCard(camera(grid(n)(s), s))?.fill || 0) > 0.4) whole++;
    assert.equal(whole, 0, "a page of " + n + " × " + n + " taken for one card");
  }
  ok("an empty table, a hand, paper of another shape and a binder page are not a card");
  // Said plainly rather than hidden: A4 has a card's proportions.
  let a4 = 0;
  for (let s = 0; s < 60; s++) if (findCard(camera(paper(210 / 297)(s), s))) a4++;
  console.log("    A4 paper (0.707)".padEnd(34) + (a4 + "/60").padStart(8) + " outlined: shape alone cannot tell");
}
{
  // A larger picture, as captured: found small, then placed again and warped.
  const k = 4,
    size = { width: 504, height: 704 };
  const rough = [], fine = [], errors = [], spent = [];
  let flat = 0;
  for (let s = 0; s < 8; s++) {
    const r = rng(s + 40),
      art = cardArt(KINDS[s % 4], s);
    const real = place(W * k, H * k, {
      tall: 0.62 + 0.1 * r(), turn: -12 + 24 * r(), nod: -28 + 56 * r(), lean: -28 + 56 * r(),
    });
    const big = noisy(lay(wood(W * k, H * k, s, 370), art, real), 6, s);
    const found = findCard(smaller(big, FRAME));
    assert(found, "tilted card " + s);
    const start = found.corners.map((p) => p.map((v) => (v + 0.5) * k - 0.5));
    const corners = refine(big, start, 1.5 * k);
    rough.push(errorOf(start, real));
    fine.push(errorOf(corners, real));
    const t = performance.now(),
      out = warp(big, corners, size);
    spent.push(performance.now() - t);
    // Away from the rounded corners, whose outside is the table.
    const wrong = (p) => {
      let sum = 0, n = 0;
      for (let y = 30; y < size.height - 30; y++)
        for (let x = 30; x < size.width - 30; x++, n++)
          for (let c = 0; c < 3; c++)
            sum += Math.abs(p.data[4 * (y * size.width + x) + c] - art.data[4 * (y * size.width + x) + c]) / 3;
      return sum / n;
    };
    errors.push(wrong(out));
    // The same card merely cut out along its bounding box, for comparison.
    const xs = real.map((c) => c[0]), ys = real.map((c) => c[1]);
    const box = [[0, 0], [1, 0], [1, 1], [0, 1]].map(([i, j]) => [i ? Math.max(...xs) : Math.min(...xs), j ? Math.max(...ys) : Math.min(...ys)]);
    flat += wrong(warp(big, box, size)) / 8;
  }
  const worst = (a) => Math.max(...a).toFixed(1),
    mean = (a) => (a.reduce((x, y) => x + y) / a.length).toFixed(1);
  console.log("    corners in a 960 × 1280 picture: " + mean(rough) + " px out (worst " + worst(rough) + "), " +
    mean(fine) + " px once refined (worst " + worst(fine) + ")");
  console.log("    straightened against the original: " + mean(errors) + " levels out of 255 on average (worst " +
    worst(errors) + "); only cut out: " + flat.toFixed(1));
  console.log("    warp to 504 × 704: " + mean(spent) + " ms");
  assert(Math.max(...fine) < 4);
  assert(Math.max(...errors) < 16 && flat > 25);
  ok("a tilted card is straightened to match the upright original");
}
{
  const art = cardArt("yellow", 3),
    corners = [[0, 0], [504, 0], [504, 704], [0, 704]].map((p) => p.map((v) => v - 0.5));
  const same = warp(art, corners, { width: 504, height: 704 });
  let most = 0;
  same.data.forEach((v, i) => (most = Math.max(most, Math.abs(v - art.data[i]))));
  assert(most <= 1, "a card already straight changes by " + most);
  assert.deepEqual(sizeOf([[0, 0], [2000, 0], [2000, 2794], [0, 2794]], 1500), { width: 1074, height: 1500 });
  assert.deepEqual(sizeOf([[0, 0], [300, 0], [300, 419], [0, 419]], 1500), { width: 300, height: 419 });
  const wide = warp(art, corners, { width: 504, height: 704 }, 0.02);
  const [x, y] = project(homography(corners, [[0, 0], [1, 0], [1, 1], [0, 1]]), 0, 0);
  assert(Math.abs(x) < 0.01 && Math.abs(y) < 0.01);
  assert(wide && wide.width === 504);
  ok("a straight card comes through untouched, never enlarged, at most the stored size");
}
{
  // Artwork with an unmistakable top, turned past the point where the picture
  // could be read the other way up.
  let seen = 0;
  const lost = [];
  const card = cardArt("yellow", 8);
  for (const ground of ["plain", "wood"])
    for (const turn of [-120, -100, -93, -88, -84, -79, -78, -60, -45, 0, 30, 45, 60, 70, 77, 78, 79, 80, 84, 88, 93, 100, 120, 150, 180]) {
      const real = place(W, H, { tall: 0.5, turn }),
        p = camera(lay(GROUNDS[ground](2), card, real), 4),
        f = findCard(p);
      if (!f) {
        lost.push(ground + " " + turn);
        continue;
      }
      seen++;
      const upside = Math.abs(turn) > 90;
      const want = upside ? [2, 3, 0, 1].map((k) => real[k]) : real;
      assert(errorOf(f.corners, want) <= NEAR + 1, ground + ", turned by " + turn + ": wrong way up");
      // Read off the straightened picture itself: the text box is at the foot.
      const flat = warp(p, f.corners, { width: 126, height: 176 });
      const white = (y) => {
        let sum = 0;
        for (let x = 20; x < 106; x++) sum += Math.min(...flat.data.subarray(4 * (y * 126 + x), 4 * (y * 126 + x) + 3));
        return sum / 86;
      };
      const foot = [150, 155, 159].map(white).reduce((a, b) => a + b),
        head = [17, 21, 26].map(white).reduce((a, b) => a + b);
      assert.equal(foot > head, !upside, ground + ", turned by " + turn + ": artwork the wrong way up");
    }
  assert(lost.length <= 3, "missed: " + lost);
  console.log("    the top stays the top until a card is on its side: " + seen + " of 50 found, none flipped");
  ok("a card keeps its top up to 88 degrees either way");
}
{
  // Telling whether it is still the same card, from frames taken separately.
  const look = (kind, seed, s, pose, change = (p) => p) => {
    const real = place(W, H, pose),
      p = camera(change(lay(felt(W, H, s), cardArt(kind, seed), real)), s),
      f = findCard(p);
    assert(f, "card for comparison");
    return lookOf(p, f.corners);
  };
  let least = 1, most = -1, half = 1;
  for (let s = 0; s < 24; s++) {
    const kind = KINDS[s % 3],
      a = look(kind, s, s, { tall: 0.7 });
    const b = look(kind, s, s + 50, { tall: 0.55, turn: 14, nod: 15, x: 0.52 }, (p) => shaded(p, 0.3, 2));
    const c = look(kind, s, s + 60, { tall: 0.6, turn: 180 });
    const d = look(kind, s, s, { tall: 0.7 }, (p) => glared(p, 0.16, 0.5, 0.42));
    // The same frame and text box with other art: another card of the series.
    const e = look(kind, s + 100, s, { tall: 0.7 }),
      // Upside down, where the text boxes lie where the art was: one of them, both.
      g = look(kind, s + 100, s, { tall: 0.7, turn: 180 });
    least = Math.min(least, alike(a, b), alike(a, c));
    half = Math.min(half, alike(a, d));
    most = Math.max(most, alike(a, e), alike(a, g), alike(c, g));
    assert(inverted(a, c) && !inverted(a, b), "which way up");
    // Neither a photo of another card nor a sharper one may take its place.
    const at = (pose) => place(W, H, pose).map(([x, y]) => [(x + 0.5) / W, (y + 0.5) / H]);
    const corners = at({ tall: 0.7 }),
      shot = (look, height, issues = [], more) => ({ look, corners, card: { height, issues }, ...more });
    for (const other of [e, g])
      for (const one of [a, c]) {
        assert(!improves(shot(one, 700), shot(other, 1400)), "a still of another card replaced it");
        assert(mismatch({ look: one, corners }, { ...shot(other, 700), corners }), "another card stored for it");
      }
    assert(improves(shot(a, 700), shot(b, 1400)) && improves(shot(a, 700), shot(c, 1400)));
    assert(!improves(shot(a, 700), shot(b, 600)) && !improves(shot(a, 700), shot(b, 1400, ["blur"])));
    // Larger, but with part of the card outside the picture, or small in it.
    const out = at({ tall: 0.7, y: 0.66 });
    assert(!improves(shot(a, 700), shot(b, 1400, [], { corners: out })), "a clipped still replaced a whole photo");
    assert(!improves(shot(a, 700), shot(b, 1400, [], { cut: true })));
    assert(!improves(shot(a, 700), shot(b, 1400, [], { corners: at({ tall: 0.4 }) })));
  }
  console.log("    the same card again: at least " + least.toFixed(2) + ", with a reflection on it " +
    half.toFixed(2) + "; another card of its series, either way up: at most " + most.toFixed(2));
  assert(least > RULES.returns && half > RULES.stays && most < RULES.stays);
  const blank = lookOf(plain(W, H));
  assert.equal(alike(blank, blank), 1);
  assert.equal(alike(null, blank), 0);
  ok("the same card is recognised again, and another card of its series is not taken for it");
}
{
  // When the scanner takes a photo by itself. Looks are made up: `like(1)` is
  // one card, `like(2)` another, `bare` the table with no card on it.
  const like = (seed) => {
    const r = rng(seed * 991);
    r();
    const one = Array.from({ length: 576 }, () => 4 * r() - 2);
    return [...one, ...one];
  };
  const bare = like(77),
    // As shares of a frame 300 each way, or as given.
    square = (x = 60, y = 60, h = 200) =>
      [[x, y], [x + 0.716 * h, y], [x + 0.716 * h, y + h], [x, y + h]].map((p) => p.map((v) => (h < 1 ? v : v / 300)));
  const run = () => {
    const w = watcher();
    let time = 1000;
    const shots = [];
    // Shows something for a while, at eight frames a second. A photo is taken
    // at once when asked for, unless `keep` is false.
    const see = (ms, what = {}, { auto = true, issue } = {}) => {
      let say;
      for (const end = time + ms; time < end; time += 125) {
        const { look, corners = square(), fill = 0.4, light = 200, scene = like(500), there = look || bare } = what;
        const out = w.step({ time, light, scene, there, found: look ? { look, corners, fill } : null }, auto);
        say = out.say;
        if (!out.shoot) continue;
        if (issue) {
          w.refuse(issue, time);
          shots.push(issue);
        } else {
          w.taken({ look, corners, scene });
          shots.push(look);
        }
      }
      return say;
    };
    return { w, see, shots };
  };
  const A = { look: like(1) },
    B = { look: like(2) };
  {
    const { see, shots } = run();
    assert.equal(see(500), "none");
    assert.equal(see(400, A), "hold");
    assert.equal(shots.length, 0, "taken before it was steady");
    assert.equal(see(20000, A), "taken");
    assert.equal(shots.length, 1);
    ok("a steady card is taken once, however long it stays");
    // Lost for a second at a time while its place still looks the same.
    for (let k = 0; k < 6; k++) {
      see(1000, { there: A.look });
      see(1500, A);
    }
    assert.equal(shots.length, 1, "taken again after the outline flickered");
    // The phone wanders, the card stays in view.
    for (let k = 0; k < 40; k++) see(250, { ...A, corners: square(40 + k, 50 + (k % 7)) });
    assert.equal(shots.length, 1, "taken again after the phone moved");
    ok("losing the outline or moving the phone does not take it again");
    see(2000);
    assert.equal(see(3000, A), "again");
    assert.equal(shots.length, 1, "the same card came back and was taken by itself");
    assert.match(SAY.again, /shutter/);
    see(1500);
    see(1500, B);
    assert.equal(shots.length, 2);
    see(1500);
    see(1500, A);
    assert.equal(shots.length, 3, "a card shown again after another one is a new capture");
    ok("the same card back again waits for the shutter; another card is taken");
    see(1800, B);
    assert.equal(shots.length, 4, "a card laid straight on top of the last one");
    ok("a card that replaces the last one without a gap is taken");
  }
  {
    const { see, shots } = run();
    for (let k = 0; k < 30; k++) see(125, { ...A, corners: square(40 + 9 * (k % 5)) });
    assert.equal(shots.length, 0, "taken while moving");
    assert.equal(see(3000, { ...A, fill: 0.1 }), "far");
    assert.equal(see(3000, A, { auto: false }), "ready");
    assert.equal(shots.length, 0);
    assert.equal(see(1000, { light: 20 }), "dark");
    ok("nothing is taken while the card moves, is far away, or taking by itself is off");
  }
  {
    const { see, shots } = run();
    assert.equal(see(5000, A, { issue: "blur" }), "blur");
    assert(shots.length >= 2 && shots.length <= 5, "tries: " + shots.length);
    see(1500, A);
    assert.equal(shots.filter(Array.isArray).length, 1);
    ok("a photo that is not good enough is tried again, not too often, and then kept once");
  }
  {
    const { see, shots } = run();
    see(1500, A);
    assert.equal(shots.length, 1);
    // A reflection passes over the card, which does not move. What is seen then is
    // tried and turned down, and the card is clear again.
    const glared = { look: like(9), there: like(9) };
    for (const ms of [600, 750, 2500]) {
      see(ms, glared, { issue: "glare" });
      assert.equal(see(3000, A), "taken");
    }
    assert.equal(shots.filter(Array.isArray).length, 1, "taken again after a reflection");
    see(1800, B);
    assert.equal(shots.filter(Array.isArray).length, 2);
    ok("a reflection passing over the card does not make it a new one");
  }
  {
    const { w, see, shots } = run();
    const one = (time) => w.step({ time, light: 200, scene: like(500), there: bare, found: { ...A, corners: square(), fill: 0.4 } });
    // Seen once, then nobody looks for a while, then seen again.
    assert.equal(one(50000).shoot, false);
    assert.equal(one(50000 + RULES.gap + 1).shoot, false, "a gap counted as holding still");
    w.pause();
    assert.equal(one(51300).shoot, false);
    assert.equal(one(51950).shoot, false, "two glimpses are not a card held still");
    assert.equal(one(52050).shoot, true);
    // Frames without the card in between do not bridge the time it was not seen.
    const none = (time) => w.step({ time, light: 200, scene: like(500), there: bare, found: null });
    w.pause();
    one(60000);
    one(60125);
    none(60250);
    assert.equal(one(61200).shoot, false, "a missed frame bridged a second without the card");
    assert.equal(one(61325).shoot, false);
    assert.equal(one(61725).shoot, true);
    // The last card is remembered over any gap.
    w.taken({ look: A.look, corners: square() });
    w.pause();
    for (let t = 90000; t < 95000; t += 125) assert.equal(one(t).shoot, false, "forgotten over a pause");
    see(100);
    assert.equal(shots.length, 0);
    ok("time when nobody was looking does not count, and the last card is not forgotten");
  }
  {
    const corners = square(0.2, 0.2, 0.6).map(([x, y]) => [x * 1.2, y]),
      judged = { look: A.look, corners };
    const shot = (more) => ({ look: A.look, corners, card: { issues: [] }, ...more });
    assert.equal(mismatch(judged, shot()), null);
    assert.equal(mismatch(judged, shot({ look: B.look })), "hold", "another card than was judged");
    assert.equal(mismatch(judged, shot({ corners: corners.map(([x, y]) => [x + 0.2, y]) })), "hold");
    assert.equal(mismatch(judged, shot({ card: null })), "hold");
    assert.equal(mismatch(judged, shot({ card: { issues: ["blur"] } })), "blur");
    const small = square(0.3, 0.3, 0.3);
    assert.equal(mismatch({ look: A.look, corners: small }, shot({ corners: small })), "far");
    ok("a photo taken by itself must show the card that was judged, large enough");
  }
  {
    const { w, see, shots } = run();
    // Taken by hand without an outline; then the outline appears after all.
    w.taken({ scene: like(500) });
    see(5000, A);
    assert.equal(shots.length, 0, "the card just photographed by hand was taken again");
    see(1500);
    see(1500, B);
    assert.equal(shots.length, 1);
    w.taken({ scene: like(500) });
    see(1500, { ...A, scene: like(600) });
    see(1500, { ...A, scene: like(600) });
    assert.equal(shots.length, 2);
    ok("a photo taken by hand is not repeated by itself");
  }
}
{
  // A card running off the frame, by up to a quarter of its height on any side.
  let taken = 0,
    outlined = 0,
    n = 0;
  const kept = { n: 0, whole: 0 };
  const show = (pose, s) => {
    const p = camera(lay(GROUNDS[["plain", "wood", "felt"][s % 3]](s), cardArt(KINDS[s % 5], s), place(W, H, pose)), s),
      f = findCard(p);
    return f && { ...f, corners: f.corners.map(([x, y]) => [(x + 0.5) / W, (y + 0.5) / H]) };
  };
  for (let s = 0; s < 96; s++) {
    const way = s % 4,
      tall = 0.7,
      wide = tall * (63 / 88) * (H / W),
      // How much of the card is outside, as a share of its height or width.
      off = 0.01 + (0.24 * ((s * 7) % 24)) / 24;
    const pose = { tall, turn: 0, x: 0.5, y: 0.5 },
      side = way < 2 ? "y" : "x",
      size = way < 2 ? tall : wide,
      sign = way % 2 ? -1 : 1;
    pose[side] = 0.5 + sign * (0.5 - size / 2 + off * size);
    n++;
    const f = show(pose, s);
    if (f) outlined++;
    if (f && f.fill >= RULES.fill && whole(f)) {
      taken++;
      if (process.env.SHOW) console.log("      off the frame", s, KINDS[s % 5], ["bottom", "top", "right", "left"][way], off.toFixed(3));
    }
    // The same card wholly in view, close to that edge.
    pose[side] = 0.5 + sign * (0.5 - size / 2 - 0.03);
    const g = show(pose, s);
    if (!g) continue;
    kept.n++;
    if (whole(g)) kept.whole++;
  }
  console.log("    cards partly outside the frame: " + outlined + "/" + n + " outlined, " + taken +
    " of them passed as whole; wholly inside, near its edge: " + kept.whole + "/" + kept.n + " passed");
  assert(taken <= 3, "a cut-off card passed as whole " + taken + " times");
  assert(kept.whole / kept.n > 0.9, "a card near the edge is turned away");
  const w = watcher();
  let said;
  const corners = [[0.2, 0.4], [0.8, 0.4], [0.8, 0.995], [0.2, 0.995]];
  for (let time = 1000; time < 4000; time += 125) {
    const out = w.step({ time, light: 200, scene: null, there: null, found: { corners, fill: 0.36, cut: false, look: lookOf(plain(W, H)) } });
    assert.equal(out.shoot, false);
    said = out.say;
  }
  assert.equal(said, "edge");
  ok("a card running off the frame is not taken by itself");
}
{
  // The worker's jobs, with a worker that does as it is told.
  const wait = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const lab = (behave, options) => {
    const made = [];
    let gone = 0,
      most = 0;
    const b = bench(
      () => {
        const n = made.length;
        const w = {
          open: 0,
          dead: false,
          terminate: () => (w.dead = true),
          postMessage(m) {
            if (m.bad) throw new DOMException("cannot be copied", "DataCloneError");
            assert(!w.dead, "a job for a worker that was stopped");
            most = Math.max(most, ++w.open);
            const answer = behave(m, n);
            if (answer === "never") return;
            setTimeout(() => {
              if (w.dead) return;
              w.open--;
              if (answer === "dies") w.onerror?.({});
              else w.onmessage?.({ data: { id: m.id, result: answer } });
            }, m.ms || 1);
          },
        };
        made.push(w);
        return w;
      },
      { patience: { look: 60, develop: 80 }, onGone: () => gone++, ...options },
    );
    return { b, made, gone: () => gone, most: () => most };
  };
  {
    const { b, made, most } = lab((m) => m.name);
    const first = b.look({ name: "frame", ms: 30 }),
      photo = b.develop({ name: "photo" });
    assert.equal(await b.look({ name: "late" }), null, "a frame queued behind a photo");
    assert.equal(await first, "frame");
    assert.equal(await photo, "photo");
    assert.equal(most(), 1, "two jobs at once");
    // A frame that hangs takes only itself along.
    const hung = lab((m, n) => (n === 0 ? "never" : m.name));
    const frame = hung.b.look({ name: "frame" }),
      kept = hung.b.develop({ name: "photo" });
    await assert.rejects(frame);
    assert.equal(await kept, "photo");
    assert.equal(hung.made.length, 2);
    assert.equal(hung.made[0].dead, true);
    assert.equal(made.length, 1);
    ok("one job at a time, a photo before frames, and a frame that hangs does not lose it");
  }
  {
    const { b, made, gone } = lab(() => "dies");
    for (let k = 0; k < 6; k++) await assert.rejects(b.develop({ name: "photo" }));
    assert.equal(made.length, 4, "workers started: " + made.length);
    assert.equal(gone(), 1);
    assert.equal(b.gone, true);
    assert.equal(await b.look({}), null);
    let starts = 0;
    const none = bench(() => {
      starts++;
      throw Error("no workers here");
    }, {});
    await assert.rejects(none.develop({}));
    assert.equal(starts, 4);
    ok("a worker that keeps failing is replaced three times and then given up");
  }
  {
    // Alive, but answering nothing but errors.
    const { b, made, gone } = lab(() => undefined, {});
    const answers = [];
    const broken = bench(
      () => {
        const w = { terminate() {}, postMessage: (m) => setTimeout(() => w.onmessage({ data: answers.shift() ? { id: m.id, result: 1 } : { id: m.id, error: "no" } })) };
        made.push(w);
        return w;
      },
      { onGone: () => answers.push("gone") },
    );
    answers.push(0, 0, 0, 0, 1);
    for (let k = 0; k < 4; k++) await assert.rejects(broken.look({}));
    assert.equal(await broken.look({}), 1);
    // The count starts again after one that worked.
    for (let k = 0; k < 4; k++) await assert.rejects(broken.look({}));
    assert.equal(broken.gone, false);
    await assert.rejects(broken.develop({}));
    assert.equal(broken.gone, true);
    assert.deepEqual(answers, ["gone"]);
    assert.equal(made.length, 1, "restarted for an error that it answered itself");
    assert.equal(gone(), 0);
    b.close();
    ok("a worker that answers only errors is given up after five in a row");
  }
  {
    const { b, made } = lab((m) => m.name);
    const bad = b.develop({ bad: true }),
      good = b.develop({ name: "photo" });
    await assert.rejects(bad, { name: "DataCloneError" });
    assert.equal(await good, "photo");
    await wait(120);
    assert.equal(made.length, 1, "the worker was blamed for a job it never got");
    assert.equal(b.busy, false);
    b.close();
    assert.equal(made[0].dead, true);
    ok("a job that cannot be sent leaves nothing behind");
  }
}
{
  const start = performance.now();
  for (const p of [picture(8, 8), picture(1, 1), picture(320, 6)]) assert.equal(findCard(p), null);
  assert(performance.now() - start < 200);
  ok("a frame too small to hold anything finds nothing");
}
times.sort((a, b) => a - b);
console.log("    analysis of one frame: " + times[times.length >> 1].toFixed(1) + " ms, slowest 5% over " +
  times[Math.floor(times.length * 0.95)].toFixed(1) + " ms (Node on this computer)");
console.log("card detection tests passed: " + passed);
