// Generated photos of imaginary cards: no artwork, no files. Pure arithmetic on
// RGBA pixels, so the same pictures serve Node and, as BMP files, the browser.
const rng = (seed) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
export const picture = (width, height, [r, g, b] = [60, 64, 72]) => {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
    data[i + 3] = 255;
  }
  return { data, width, height };
};
const box = (p, x, y, w, h, c) => {
  for (let j = Math.max(0, Math.round(y)); j < Math.min(p.height, y + h); j++)
    for (let i = Math.max(0, Math.round(x)); i < Math.min(p.width, x + w); i++)
      p.data.set(c, 4 * (j * p.width + i));
};
// A card inside x, y, w, h: coloured border, art of random shapes, lines of
// print, and a pale text box. `border` tells one card from another. `paper` is the
// box: 236 is white print in a normal photo, 255 white that is blown out.
export function drawCard(p, x, y, w, h, border = [225, 190, 60], seed = 7, paper = 236) {
  const r = rng(seed);
  box(p, x, y, w, h, border);
  box(p, x + w * 0.05, y + h * 0.04, w * 0.9, h * 0.92, [196, 205, 190]);
  box(p, x + w * 0.09, y + h * 0.12, w * 0.82, h * 0.38, [70, 120, 170]);
  for (let k = 0; k < 40; k++)
    box(
      p,
      x + w * (0.09 + 0.7 * r()),
      y + h * (0.12 + 0.3 * r()),
      w * (0.02 + 0.1 * r()),
      h * (0.01 + 0.07 * r()),
      [255 * r(), 255 * r(), 255 * r()],
    );
  box(p, x + w * 0.09, y + h * 0.55, w * 0.82, h * 0.36, [paper, paper, paper]);
  const em = h * 0.012;
  for (let line = 0; line < 9; line++)
    for (let c = 0; c < 34; c++)
      if (r() < 0.75)
        box(p, x + w * 0.12 + c * em * 1.5, y + h * (0.57 + line * 0.036), em * (0.4 + 0.7 * r()), em * 1.3, [25, 25, 30]);
  for (let c = 0; c < 12; c++)
    box(p, x + w * 0.09 + c * em * 3, y + h * 0.06, em * 1.8, em * 3, [20, 20, 24]);
  return p;
}
export const card = (width = 1000, height = 1400, border, seed, paper) =>
  drawCard(picture(width, height), width * 0.05, height * 0.04, width * 0.9, height * 0.92, border, seed, paper);

// Blur of the given strength (standard deviation) in pixels: a Gaussian, or for
// strong blurs three box blurs, which are close to one and much quicker.
// across: only sideways, as when the hand moves.
export function blurred(p, sigma, across = false) {
  const out = { ...p, data: p.data.slice() };
  const exact = sigma <= 6;
  const r = exact
    ? Math.ceil(3 * sigma)
    : Math.round((Math.sqrt(4 * sigma * sigma + 1) - 1) / 2);
  const kernel = Array.from({ length: 2 * r + 1 }, (_, k) =>
    Math.exp(-((k - r) ** 2) / (2 * sigma * sigma)),
  );
  const weight = kernel.reduce((a, b) => a + b);
  const pass = (n, lines, step, line) => {
    const src = out.data.slice();
    for (let l = 0; l < lines; l++)
      for (let ch = 0; ch < 3; ch++) {
        const o = 4 * l * line + ch,
          px = (k) => src[o + 4 * step * Math.min(n - 1, Math.max(0, k))];
        if (exact) {
          for (let k = 0; k < n; k++) {
            let sum = 0;
            for (let j = 0; j <= 2 * r; j++) sum += kernel[j] * px(k + j - r);
            out.data[o + 4 * step * k] = sum / weight;
          }
          continue;
        }
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += px(k);
        for (let k = 0; k < n; k++) {
          out.data[o + 4 * step * k] = sum / (2 * r + 1);
          sum += px(k + r + 1) - px(k - r);
        }
      }
  };
  for (let k = 0; k < (exact ? 1 : 3); k++) {
    pass(p.width, p.height, 1, p.width);
    if (!across) pass(p.height, p.width, p.width, 1);
  }
  return out;
}
const each = (p, fn) => {
  const out = { ...p, data: p.data.slice() };
  for (let y = 0; y < p.height; y++)
    for (let x = 0; x < p.width; x++) {
      const o = 4 * (y * p.width + x);
      for (let c = 0; c < 3; c++) out.data[o + c] = fn(out.data[o + c], x, y);
    }
  return out;
};
// A reflection: full strength in the middle, fading out. radius as a share of
// the width.
export const glared = (p, radius = 0.3, cx = 0.55, cy = 0.35) =>
  each(p, (v, x, y) => {
    const d = Math.hypot(x - cx * p.width, y - cy * p.height) / (radius * p.width);
    return v + 420 * Math.exp(-2 * d * d * d);
  });
// Brightness lowered by a fixed amount: the darker detail is lost altogether.
export const crushed = (p, by) => each(p, (v) => v - by);
export const dimmed = (p, by) => each(p, (v) => v * by);
export function noisy(p, amount, seed = 3) {
  const r = rng(seed);
  return each(p, (v) => v + amount * (r() + r() + r() - 1.5));
}
// The same photo with nothing but grey in the middle.
export function blank(p, side) {
  const out = { ...p, data: p.data.slice() };
  box(out, (p.width - side) / 2, (p.height - side) / 2, side, side, [120, 124, 128]);
  return out;
}
// The middle of a photo, untouched, at most `side` each way.
export function middle(p, side) {
  const out = picture(Math.min(side, p.width), Math.min(side, p.height));
  const x = (p.width - out.width) >> 1,
    y = (p.height - out.height) >> 1;
  for (let j = 0; j < out.height; j++) {
    const o = 4 * ((y + j) * p.width + x);
    out.data.set(p.data.subarray(o, o + 4 * out.width), 4 * j * out.width);
  }
  return out;
}
// A sheet of small print: strokes 2 to 4 pixels wide.
export function print(width = 1000, height = 1400) {
  const r = rng(11),
    p = picture(width, height, [232, 230, 224]);
  for (let y = 60; y < height - 60; y += 22)
    for (let x = 60; x < width - 60; x += 6 + 4 * r())
      if (r() < 0.8) box(p, x, y, 2 + 2 * r(), 6 + 6 * r(), [30, 30, 34]);
  return p;
}
// Averages whole blocks of pixels, as drawing a photo smaller does.
export function smaller(p, longest) {
  const k = Math.max(1, Math.max(p.width, p.height) / longest);
  const out = picture(Math.round(p.width / k), Math.round(p.height / k));
  for (let y = 0; y < out.height; y++)
    for (let x = 0; x < out.width; x++)
      for (let c = 0; c < 3; c++) {
        let sum = 0,
          n = 0;
        for (let j = Math.floor(y * k); j < Math.min(p.height, (y + 1) * k); j++)
          for (let i = Math.floor(x * k); i < Math.min(p.width, (x + 1) * k); i++) {
            sum += p.data[4 * (j * p.width + i) + c];
            n++;
          }
        out.data[4 * (y * out.width + x) + c] = sum / n;
      }
  return out;
}
// A picture file every browser opens, with no encoder needed.
export function bmp({ data, width, height }) {
  const line = (width * 3 + 3) & ~3;
  const b = Buffer.alloc(54 + line * height);
  b.write("BM");
  b.writeUInt32LE(b.length, 2);
  b.writeUInt32LE(54, 10);
  b.writeUInt32LE(40, 14);
  b.writeInt32LE(width, 18);
  b.writeInt32LE(-height, 22);
  b.writeUInt16LE(1, 26);
  b.writeUInt16LE(24, 28);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const o = 54 + y * line + 3 * x,
        i = 4 * (y * width + x);
      b[o] = data[i + 2];
      b[o + 1] = data[i + 1];
      b[o + 2] = data[i];
    }
  return b;
}

// ---- As the app stores it ----
// What a JPEG file does to a picture: blocks of 8 x 8 are turned into waves and
// each wave is rounded by the standard tables, with colour at half size. The
// rest of the format loses nothing, so this is the picture as decoded again.
// 84 is the quality crops() in media.js uses.
const BRIGHT = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55,
  14, 13, 16, 24, 40, 57, 69, 56, 14, 17, 22, 29, 51, 87, 80, 62,
  18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64, 81, 104, 113, 92,
  49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];
const CORNER = [17, 18, 24, 47, 18, 21, 26, 66, 24, 26, 56, 99, 47, 66, 99, 99];
const COLOUR = BRIGHT.map((_, i) =>
  i >> 3 < 4 && (i & 7) < 4 ? CORNER[(i >> 3) * 4 + (i & 7)] : 99,
);
const WAVE = Array.from({ length: 8 }, (_, u) =>
  Array.from(
    { length: 8 },
    (_, x) => (u ? 0.5 : Math.SQRT1_2 / 2) * Math.cos(((2 * x + 1) * u * Math.PI) / 16),
  ),
);
function rounded(plane, w, h, table) {
  const out = new Float32Array(w * h),
    half = new Float64Array(64),
    full = new Float64Array(64);
  for (let by = 0; by < h; by += 8)
    for (let bx = 0; bx < w; bx += 8) {
      for (let y = 0; y < 8; y++)
        for (let u = 0; u < 8; u++) {
          let sum = 0;
          for (let x = 0; x < 8; x++)
            sum += (plane[Math.min(h - 1, by + y) * w + Math.min(w - 1, bx + x)] - 128) * WAVE[u][x];
          half[8 * y + u] = sum;
        }
      for (let v = 0; v < 8; v++)
        for (let u = 0; u < 8; u++) {
          let sum = 0;
          for (let y = 0; y < 8; y++) sum += half[8 * y + u] * WAVE[v][y];
          const by = table[8 * v + u];
          full[8 * v + u] = Math.round(sum / by) * by;
        }
      for (let v = 0; v < 8; v++)
        for (let x = 0; x < 8; x++) {
          let sum = 0;
          for (let u = 0; u < 8; u++) sum += full[8 * v + u] * WAVE[u][x];
          half[8 * v + x] = sum;
        }
      for (let y = 0; y < 8 && by + y < h; y++)
        for (let x = 0; x < 8 && bx + x < w; x++) {
          let sum = 0;
          for (let v = 0; v < 8; v++) sum += half[8 * v + x] * WAVE[v][y];
          out[(by + y) * w + bx + x] = Math.min(255, Math.max(0, sum + 128));
        }
    }
  return out;
}
export function jpeg(p, quality = 84) {
  const { width: w, height: h, data: d } = p,
    scale = quality < 50 ? 5000 / quality : 200 - 2 * quality,
    table = (t) => t.map((q) => Math.min(255, Math.max(1, Math.floor((q * scale + 50) / 100))));
  const cw = (w + 1) >> 1,
    ch = (h + 1) >> 1,
    small = (i) => (Math.floor(i / w) >> 1) * cw + ((i % w) >> 1);
  const bright = new Float32Array(w * h),
    [blue, red, n] = [0, 0, 0].map(() => new Float32Array(cw * ch));
  for (let i = 0; i < w * h; i++) {
    const [r, g, b] = [d[4 * i], d[4 * i + 1], d[4 * i + 2]],
      j = small(i);
    bright[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    blue[j] += 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    red[j] += 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    n[j]++;
  }
  const mean = (a) => a.map((v, j) => v / n[j]);
  const y = rounded(bright, w, h, table(BRIGHT)),
    cb = rounded(mean(blue), cw, ch, table(COLOUR)),
    cr = rounded(mean(red), cw, ch, table(COLOUR));
  const out = picture(w, h);
  for (let i = 0; i < w * h; i++) {
    const b = cb[small(i)] - 128,
      r = cr[small(i)] - 128;
    out.data[4 * i] = y[i] + 1.402 * r;
    out.data[4 * i + 1] = y[i] - 0.344136 * b - 0.714136 * r;
    out.data[4 * i + 2] = y[i] + 1.772 * b;
  }
  return out;
}
