// Is this photo good enough to judge a card from? Measured from its pixels on
// this phone. measure() is pure, so it runs in Node; the rest needs a browser.

// Raise this whenever a measurement or a limit below changes: results saved
// under an older version are then worked out again.
export const METHOD = 2;

// Longest side, in pixels, that a photo is drawn at to measure everything but
// its sharpness. Shrinking hides blur, so that is measured on a window of up to
// WINDOW pixels each way in the middle of the photo at the size it is stored.
export const SIDE = 720;
export const WINDOW = 720;
// Longest side that crops() in media.js stores a photo at.
export const STORED = 1500;

// Where the lines are drawn, all in one place. Set with the generated photos in test/quality.mjs
// and PROVISIONAL until tried on real ones. They lean towards saying nothing: a
// warning on a good photo is worse than a missed mild problem.
export const LIMITS = {
  // small   longest side of the photo itself
  small: 480,
  // dark    brightness (0 to 255) that only the lightest 5% of the photo exceeds
  dark: 72,
  // blur    pixels of the stored photo that the sharpest edges in the middle
  //         take to go from dark to light
  blur: 5.5,
  // soft    the same for the whole photo, used only if the middle has too few
  //         clear edges to tell. Looser, as the small copy tells less
  soft: 7.5,
  // glare   share of the photo that is blown out
  glare: 0.05,
};
// How the measurements are taken.
// EDGE   short runs of pixels along rows and columns; only those with a clear
//        change from dark to light count, and they must be at least `enough`
//        of all runs. Two things keep sensor noise from passing for sharpness:
//        a run is the average of `lines` neighbours, and at the stored size
//        steepness is taken over `span` pixels, so nothing measures under that
// GLARE  patches where every channel is blown out (`clipped`), solid across at
//        least `solid` of the photo's longest side each way, so white boxes
//        with print in them do not count; still bright (`still`) for `fade`
//        pixels past most (`soft`) of their rim; and not lying along much of
//        the edge of the photo (`frame`)
const EDGE = {
  run: 24,
  step: 8,
  lines: 5,
  span: 3,
  contrast: 48,
  enough: 0.01,
  sharpest: 0.1,
};
const GLARE = { clipped: 250, solid: 0.05, fade: 5, still: 195, soft: 0.55, frame: 0.2 };

// The fixed vocabulary, most serious first: badge word, then a plain sentence.
export const ISSUES = {
  small: ["Too small", "is too small to show wear or fine print"],
  dark: ["Too dark", "is too dark to judge the card"],
  blur: ["Blurred", "looks blurred, so wear and fine print are hard to judge"],
  glare: ["Glare", "has glare hiding part of the card"],
};

const at = (sorted, q) => sorted[Math.floor(q * (sorted.length - 1))];

// How many pixels the sharpest edges take, along rows or down columns. null
// if there are too few clear edges to tell, as with an empty pocket.
function edgeWidth(luma, w, h, across, span) {
  const calm = (o, line) => {
    let sum = 0;
    for (let k = 0; k < EDGE.lines; k++) sum += luma[o + k * line];
    return sum / EDGE.lines;
  };
  const [long, wide, next, line] = across ? [w, h, 1, w] : [h, w, w, 1];
  let runs = 0;
  const widths = [],
    run = new Float32Array(EDGE.run);
  for (let b = 0; b + EDGE.lines <= wide; b += EDGE.step)
    for (let a = 0; a + EDGE.run <= long; a += EDGE.run / 2) {
      runs++;
      let min = 255,
        max = 0,
        jump = 0;
      for (let k = 0; k < EDGE.run; k++) {
        const v = (run[k] = calm(b * line + (a + k) * next, line));
        if (v < min) min = v;
        if (v > max) max = v;
        if (k >= span) jump = Math.max(jump, Math.abs(v - run[k - span]) / span);
      }
      if (max - min >= EDGE.contrast) widths.push((max - min) / jump);
    }
  if (!widths.length || widths.length < Math.max(20, EDGE.enough * runs)) return null;
  return at(widths.sort((x, y) => x - y), EDGE.sharpest);
}

// How far each pixel is from the nearest one where on[i] is not `value`,
// counting diagonal steps as one, up to 255. Outside the photo does not count.
function reach(on, value, w, h) {
  const d = new Uint8Array(w * h);
  const sweep = (from, step) => {
    for (let n = 0, i = from; n < d.length; n++, i += step) {
      if (on[i] !== value) continue;
      const x = i % w,
        // The neighbours already visited in this direction.
        back = step > 0 ? x > 0 : x < w - 1,
        ahead = step > 0 ? x < w - 1 : x > 0,
        row = step > 0 ? i >= w : i < d.length - w,
        up = i - step * w;
      let near = step > 0 ? 254 : d[i] - 1;
      if (back) near = Math.min(near, d[i - step]);
      if (row) {
        near = Math.min(near, d[up]);
        if (back) near = Math.min(near, d[up - step]);
        if (ahead) near = Math.min(near, d[up + step]);
      }
      d[i] = near + 1;
    }
  };
  sweep(0, 1);
  sweep(d.length - 1, -1);
  return d;
}

// The share of the photo that is blown out by a reflection. White print and
// white paper are bright too, but a reflection wipes out everything under it,
// fades out softly around its rim, and unlike a white table does not run along
// the edges of the photo.
function glareShare(data, luma, w, h) {
  const size = w * h,
    clipped = new Uint8Array(size);
  let any = 0;
  for (let i = 0; i < size; i++)
    any += clipped[i] =
      Math.min(data[4 * i], data[4 * i + 1], data[4 * i + 2]) >= GLARE.clipped ? 1 : 0;
  if (any < LIMITS.glare * size) return 0;
  // Keep only the solid parts: shrink every patch, then grow what is left back.
  const r = Math.max(2, Math.round((GLARE.solid * Math.max(w, h)) / 2));
  const core = reach(clipped, 1, w, h).map((d) => (d > r ? 1 : 0));
  const patch = reach(core, 0, w, h).map((d) => (d <= r ? 1 : 0));
  const todo = patch.slice(),
    stack = new Int32Array(size);
  let total = 0;
  for (let start = 0; start < size; start++) {
    if (!todo[start]) continue;
    let n = 0,
      area = 0,
      rim = 0,
      soft = 0,
      outer = 0;
    todo[start] = 0;
    stack[n++] = start;
    while (n) {
      const i = stack[--n],
        x = i % w,
        y = (i - x) / w;
      area++;
      if (!x || !y || x === w - 1 || y === h - 1) outer++;
      for (const [dx, dy] of SIDES) {
        const nx = x + dx,
          ny = y + dy,
          j = ny * w + nx;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        if (todo[j]) {
          todo[j] = 0;
          stack[n++] = j;
        } else if (!patch[j] && !clipped[j]) {
          const fx = x + dx * GLARE.fade,
            fy = y + dy * GLARE.fade;
          if (fx < 0 || fy < 0 || fx >= w || fy >= h) continue;
          rim++;
          let k = 1;
          while (k <= GLARE.fade && luma[i + k * (dy * w + dx)] >= GLARE.still) k++;
          if (k > GLARE.fade) soft++;
        }
      }
    }
    if (soft > GLARE.soft * rim && outer < GLARE.frame * 2 * (w + h)) total += area;
  }
  return total / size;
}
const SIDES = [
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
];

function lumaOf({ data, width, height }) {
  const luma = new Float32Array(width * height);
  for (let i = 0, o = 0; i < luma.length; i++, o += 4)
    luma[i] = 0.299 * data[o] + 0.587 * data[o + 1] + 0.114 * data[o + 2];
  return luma;
}
// The worse direction, so a hand that moved sideways is noticed too.
function edgeOf(luma, w, h, span) {
  const across = edgeWidth(luma, w, h, true, span),
    down = edgeWidth(luma, w, h, false, span);
  return across || down ? Math.max(across || 0, down || 0) : null;
}

// The first argument is the photo drawn at SIDE at most, as RGBA pixels.
// full     the longest side of the photo as stored, if it was drawn smaller
// detail   the middle of the photo at its stored size, as RGBA pixels. Without
//          it sharpness comes from the whole photo alone
export function measure(whole, full = Math.max(whole.width, whole.height), detail = null) {
  const { data, width, height } = whole;
  const luma = lumaOf(whole),
    counts = new Uint32Array(256);
  for (const v of luma) counts[Math.round(v)]++;
  let light = 255;
  for (let over = counts[255]; light > 0 && over < luma.length * 0.05; )
    over += counts[--light];
  // Both in pixels of the stored photo.
  let edge = detail && edgeOf(lumaOf(detail), detail.width, detail.height, EDGE.span),
    limit = LIMITS.blur;
  if (edge === null) {
    edge = edgeOf(luma, width, height, 1);
    if (edge !== null) edge *= full / Math.max(width, height);
    limit = LIMITS.soft;
  }
  const glare = glareShare(data, luma, width, height);
  const blur = edge !== null && edge > limit;
  const found = {
    small: full < LIMITS.small,
    dark: light < LIMITS.dark,
    blur,
    // White print has a soft rim as well once it is out of focus.
    glare: !blur && glare > LIMITS.glare,
  };
  return {
    v: METHOD,
    size: full,
    light,
    edge: edge && +edge.toFixed(2),
    from: edge === null ? null : limit === LIMITS.blur ? "middle" : "whole",
    glare: +glare.toFixed(4),
    issues: Object.keys(ISSUES).filter((k) => found[k]),
  };
}

function pixels(img, x, y, w, h, width, height) {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(width));
  canvas.height = Math.max(1, Math.round(height));
  const g = canvas.getContext("2d", { willReadFrequently: true });
  g.imageSmoothingQuality = "high";
  g.drawImage(img, x, y, w, h, 0, 0, canvas.width, canvas.height);
  return g.getImageData(0, 0, canvas.width, canvas.height);
}

// Measures a decoded picture, or only the part of it inside `area`, as it is or
// will be stored: its longest side at most `stored`, never enlarged.
export function measureImage(img, area, stored = STORED) {
  const { x, y, w, h } = area || { x: 0, y: 0, w: img.width, h: img.height };
  const long = Math.max(w, h),
    k = Math.min(1, stored / long),
    small = Math.min(1, SIDE / long);
  const whole = pixels(img, x, y, w, h, w * small, h * small);
  // The window, in pixels of the stored photo, then where that is on `img`.
  const across = Math.min(WINDOW, Math.round(w * k)),
    down = Math.min(WINDOW, Math.round(h * k));
  const detail = pixels(
    img,
    x + (w - across / k) / 2,
    y + (h - down / k) / 2,
    across / k,
    down / k,
    across,
    down,
  );
  return measure(whole, Math.round(long * k), detail);
}

// Resolves when the page has nothing better to do. One photo or pocket is
// measured per turn, so a tap never waits for more than one.
export const idle = () =>
  new Promise((ok) =>
    window.requestIdleCallback
      ? requestIdleCallback(() => ok(), { timeout: 1000 })
      : setTimeout(ok, 30),
  );

// null for a photo that cannot be measured: it simply gets no badge.
export async function measureBlob(blob) {
  try {
    const img = await createImageBitmap(blob);
    try {
      return measureImage(img);
    } finally {
      img.close();
    }
  } catch {
    return null;
  }
}
