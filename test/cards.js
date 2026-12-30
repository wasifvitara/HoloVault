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
