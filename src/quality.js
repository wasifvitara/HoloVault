// Is this photo good enough to judge a card from? Measured from its pixels on
// this phone. measure() is pure, so it runs in Node; the rest needs a browser.

// Raise this whenever a measurement or a limit below changes: results saved
// under an older version are then worked out again.
export const METHOD = 3;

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
  dark: 100,
  // blur    pixels of the stored photo over which the clearest edges in the
  //         middle go from 10% to 90% of the way between dark and light
  blur: 6,
  // soft    the same for the whole photo, used only if the middle has too few
  //         clear edges to tell. Looser, as the small copy tells less
  soft: 7.5,
  // glare   share of the photo that is blown out
  glare: 0.05,
};
// How the measurements are taken.
// PLAIN  a photo is only called dark if its darkest 5% is below this share of
//        its lightest 5%: an empty pocket or a bare table is even all over, and
//        there is no card in it to be too dark to judge
// EDGE   every `step` pixels a line is read across and down the picture, each
//        the average of `lines` neighbours. It is split wherever it turns back
//        by `back` levels, so noise and the small steps of JPEG blocks neither
//        end a rise nor pass for one. Rises of at least `contrast` count, there
//        must be `enough` of them, and of the stronger half the sharpest
//        quarter (`sharpest`) decides
// GLARE  patches where every channel is blown out (`clipped`), solid across at
//        least `solid` of the photo's longest side each way, so white boxes
//        with print in them do not count; still bright (`still`) for `fade`
//        pixels past most (`soft`) of their rim; and not lying along much of
//        the edge of the photo (`frame`)
const PLAIN = 0.5;
const EDGE = { step: 8, lines: 5, back: 12, contrast: 48, enough: 40, sharpest: 0.25 };
const GLARE = { clipped: 250, solid: 0.05, fade: 5, still: 195, soft: 0.55, frame: 0.2 };

// The fixed vocabulary, most serious first: badge word, then a plain sentence.
export const ISSUES = {
  small: ["Too small", "is too small to show wear or fine print"],
  dark: ["Too dark", "is too dark to judge the card"],
  blur: ["Blurred", "looks blurred, so wear and fine print are hard to judge"],
  glare: ["Glare", "has glare hiding part of the card"],
};

const at = (list, q) => list.sort((a, b) => a - b)[Math.floor(q * (list.length - 1))];

// How many pixels the line takes to cover the middle 80% of its way from one
// turning point to the next. Unlike the steepest single step, this cannot be
// shortened by one abrupt jump on a gentle slope.
function riseLength(line, from, to) {
  const start = line[from],
    way = line[to] - start,
    done = (k) => (line[k] - start) / way;
  let k = from + 1;
  while (done(k) < 0.9) k++;
  const end = k - (done(k) - 0.9) / (done(k) - done(k - 1));
  while (done(k - 1) > 0.1) k--;
  return end - (k - (done(k) - 0.1) / (done(k) - done(k - 1)));
}

// The rise length of the clearest edges, reading along rows or down columns.
// null if there are too few clear edges to tell, as with an empty pocket.
function edgeWidth(luma, w, h, across) {
  const [long, wide, next, side] = across ? [w, h, 1, w] : [h, w, w, 1];
  const line = new Float32Array(long),
    rises = [];
  const add = (from, to) => {
    const size = Math.abs(line[to] - line[from]);
    if (size >= EDGE.contrast) rises.push({ size, length: riseLength(line, from, to) });
  };
  for (let b = 0; b + EDGE.lines <= wide; b += EDGE.step) {
    for (let a = 0; a < long; a++) {
      let sum = 0;
      for (let k = 0; k < EDGE.lines; k++) sum += luma[(b + k) * side + a * next];
      line[a] = sum / EDGE.lines;
    }
    // From turning point to turning point. low and high are the extremes since
    // the last one; `up` is null until the line has gone anywhere.
    let low = 0,
      high = 0,
      up = null;
    for (let a = 1; a < long; a++) {
      if (line[a] < line[low]) low = a;
      if (line[a] > line[high]) high = a;
      if (up !== false && high < a && line[high] - line[a] >= EDGE.back) {
        if (high > low) add(low, high);
        up = false;
        low = a;
      } else if (up !== true && low < a && line[a] - line[low] >= EDGE.back) {
        if (low > high) add(high, low);
        up = true;
        high = a;
      }
    }
  }
  if (rises.length < EDGE.enough) return null;
  const strong = at(rises.map((r) => r.size), 0.5);
  return at(rises.filter((r) => r.size >= strong).map((r) => r.length), EDGE.sharpest);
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
function edgeOf(luma, w, h) {
  const across = edgeWidth(luma, w, h, true),
    down = edgeWidth(luma, w, h, false);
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
  let deep = 0;
  for (let under = counts[0]; under < luma.length * 0.05; ) under += counts[++deep];
  // Both in pixels of the stored photo.
  let edge = detail && edgeOf(lumaOf(detail), detail.width, detail.height),
    limit = LIMITS.blur;
  if (edge === null) {
    edge = edgeOf(luma, width, height);
    if (edge !== null) edge *= full / Math.max(width, height);
    limit = LIMITS.soft;
  }
  const glare = glareShare(data, luma, width, height);
  const blur = edge !== null && edge > limit;
  const found = {
    small: full < LIMITS.small,
    dark: light < LIMITS.dark && deep < PLAIN * light,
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
  // The live scanner measures in a worker, where there is no document.
  const canvas =
    typeof document === "undefined"
      ? new OffscreenCanvas(1, 1)
      : document.createElement("canvas");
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
// In Android's WebView idle time only follows a frame, so one is asked for: on a
// still screen this would otherwise always run out its second.
export const idle = () =>
  new Promise((ok) => {
    if (!window.requestIdleCallback) return void setTimeout(ok, 30);
    requestIdleCallback(() => ok(), { timeout: 1000 });
    requestAnimationFrame(() => {});
  });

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
