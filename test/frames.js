// Generated camera frames: an imaginary card lying on something, seen by a
// pinhole camera from any angle. The true corners are known exactly. These are
// drawings, not photographs: they say nothing about real lenses or real light.
import { picture, drawCard } from "./cards.js";
import { homography, project } from "../src/detect.js";

export const rng = (seed) => () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 4294967296;
};
const each = (p, fn) => {
  for (let y = 0; y < p.height; y++)
    for (let x = 0; x < p.width; x++) fn(4 * (y * p.width + x), x, y, p.data);
  return p;
};
// A filled shape with straight sides, corners in order.
export function polygon(p, points, colour) {
  const ys = points.map((q) => q[1]);
  for (let y = Math.max(0, Math.floor(Math.min(...ys))); y < Math.min(p.height, Math.max(...ys)); y++) {
    const xs = [];
    points.forEach(([x1, y1], k) => {
      const [x2, y2] = points[(k + 1) % points.length];
      if (y1 <= y !== y2 <= y) xs.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1));
    });
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2)
      for (let x = Math.max(0, Math.ceil(xs[k])); x < Math.min(p.width, xs[k + 1]); x++)
        p.data.set(colour, 4 * (y * p.width + x));
  }
  return p;
}
export const bar = (p, x, y, long, wide, turn, colour) => {
  const c = Math.cos(turn),
    s = Math.sin(turn);
  return polygon(
    p,
    [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => [
      x + (i * long * c - j * wide * s) / 2,
      y + (i * long * s + j * wide * c) / 2,
    ]),
    colour,
  );
};

// ---- What the card lies on ----
export const plain = (w, h, colour = [62, 66, 74]) => picture(w, h, colour);
export function felt(w, h, seed, colour = [40, 78, 62], rough = 26) {
  const r = rng(seed),
    grid = Array.from({ length: (w + 9) * (h + 9) }, () => r() - 0.5);
  return each(picture(w, h), (o, x, y, d) => {
    let v = 0;
    for (const [i, j, k] of [[0, 0, 1], [1, 0, 0.5], [0, 1, 0.5], [2, 2, 0.4]])
      v += k * grid[(y + j) * (w + 9) + x + i];
    for (let c = 0; c < 3; c++) d[o + c] = colour[c] + rough * v;
  });
}
// Boards with grain and dark joints between them.
export function wood(w, h, seed, board = 90) {
  const r = rng(seed),
    tone = Array.from({ length: 40 }, () => 22 * (r() - 0.5)),
    grain = Array.from({ length: w + 60 }, () => 16 * (r() - 0.5)),
    sway = 3 + 5 * r();
  return each(picture(w, h), (o, x, y, d) => {
    const u = x + sway * Math.sin(y / 55),
      joint = x % board < 1.5 ? -45 : 0,
      v = tone[Math.floor(x / board)] + grain[Math.floor(u) + 20] * 0.7 + grain[Math.floor(u / 3) + 20] + joint;
    d[o] = 142 + v;
    d[o + 1] = 101 + v * 0.9;
    d[o + 2] = 66 + v * 0.7;
  });
}
// A desk with pens, notes, print and the corners of other things on it.
export function clutter(w, h, seed) {
  const r = rng(seed),
    p = felt(w, h, seed + 1, [96 + 60 * r(), 92 + 50 * r(), 88 + 40 * r()], 14);
  const any = () => [255 * r(), 255 * r(), 255 * r()];
  for (let k = 0; k < 14; k++)
    bar(p, w * r(), h * r(), w * (0.1 + 0.5 * r()), w * (0.015 + 0.2 * r() * r()), Math.PI * r(), any());
  for (let k = 0; k < 5; k++) {
    const x = w * r(),
      y = h * r(),
      turn = 3 * r();
    for (let n = 0; n < 7; n++) bar(p, x + n * 1, y + n * 6, 50, 1.6, turn, [30, 30, 34]);
  }
  return p;
}
export function tiles(w, h, size = 80) {
  return each(picture(w, h, [176, 172, 164]), (o, x, y, d) => {
    if (x % size < 3 || y % size < 3) d.set([112, 108, 104], o);
  });
}

// ---- Cards ----
const made = new Map();
export function cardArt(kind, seed) {
  const key = kind + seed;
  if (!made.has(key)) made.set(key, drawArt(kind, seed));
  return made.get(key);
}
function drawArt(kind, seed) {
  const w = 504,
    h = 704,
    r = rng(seed + 5),
    any = () => [255 * r(), 255 * r(), 255 * r()];
  if (kind === "full") {
    // Art to the edge, with no border at all.
    const p = picture(w, h, any());
    for (let k = 0; k < 60; k++) bar(p, w * r(), h * r(), w * 0.6 * r(), h * 0.2 * r(), 3 * r(), any());
    return p;
  }
  const border = { yellow: [232, 196, 62], silver: [186, 192, 198], dark: [34, 36, 44], white: [240, 240, 238] }[kind];
  const p = drawCard(picture(w, h, border), 0, 0, w, h, border, seed);
  // Larger shapes in the art box, so that no two cards look the same from afar.
  const art = picture(Math.round(w * 0.82), Math.round(h * 0.38), any());
  for (let k = 0; k < 14; k++)
    bar(art, art.width * r(), art.height * r(), art.width * (0.2 + 0.4 * r()), art.height * (0.1 + 0.4 * r()), 3 * r(), any());
  for (let y = 0; y < art.height; y++)
    p.data.set(
      art.data.subarray(4 * y * art.width, 4 * (y + 1) * art.width),
      4 * ((y + Math.round(h * 0.12)) * w + Math.round(w * 0.09)),
    );
  return p;
}

// ---- The camera ----
// Where the corners of a flat thing `ratio` wide for its height end up.
// tall: its height as a share of the frame's, seen straight on. x, y: where its
// middle is, as shares of the frame. turn, nod, lean: degrees about the viewing
// direction, the horizontal and the vertical.
export function place(w, h, { tall = 0.7, x = 0.5, y = 0.5, turn = 0, nod = 0, lean = 0, ratio = 63 / 88, focal = 0.8 } = {}) {
  const f = focal * Math.max(w, h),
    rad = Math.PI / 180,
    [ct, st, cn, sn, cl, sl] = [turn, nod, lean].flatMap((a) => [Math.cos(a * rad), Math.sin(a * rad)]);
  const half = 0.5,
    z = f / (tall * h);
  const cx = (w - 1) / 2,
    cy = (h - 1) / 2;
  const mx = ((x * w - cx - 0.5) / f) * z,
    my = ((y * h - cy - 0.5) / f) * z;
  return [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([i, j]) => {
    const a = i * half * ratio,
      b = j * half;
    const u = a * ct - b * st,
      v = a * st + b * ct;
    // Nod about the horizontal, then lean about the vertical.
    const v2 = v * cn,
      d = v * sn;
    const u2 = u * cl + d * sl,
      d2 = -u * sl + d * cl;
    return [cx + (f * (u2 + mx)) / (d2 + z), cy + (f * (v2 + my)) / (d2 + z)];
  });
}
// Lays `art` onto the picture with its corners there, smoothly, with the
// rounded corners of a real card and a soft shadow.
export function lay(p, art, corners, { round = 3 / 63, shadow = 0.25 } = {}) {
  const back = homography(corners, [[0, 0], [art.width, 0], [art.width, art.height], [0, art.height]]);
  const xs = corners.map((c) => c[0]),
    ys = corners.map((c) => c[1]),
    pad = 8;
  const rad = round * art.width,
    n = 3;
  const inside = (u, v, grow = 0) => {
    const x = Math.min(u, art.width - u) + grow,
      y = Math.min(v, art.height - v) + grow;
    if (x < 0 || y < 0) return false;
    return x >= rad || y >= rad || Math.hypot(rad - x, rad - y) <= rad;
  };
  for (let y = Math.max(0, Math.floor(Math.min(...ys)) - pad); y < Math.min(p.height, Math.max(...ys) + pad); y++)
    for (let x = Math.max(0, Math.floor(Math.min(...xs)) - pad); x < Math.min(p.width, Math.max(...xs) + pad); x++) {
      const o = 4 * (y * p.width + x);
      let hit = 0,
        dim = 0;
      const sum = [0, 0, 0];
      for (let k = 0; k < n * n; k++) {
        const px = x + ((k % n) + 0.5) / n - 0.5,
          py = y + (Math.floor(k / n) + 0.5) / n - 0.5;
        const [u, v] = project(back, px, py);
        if (inside(u, v)) {
          hit++;
          const i = 4 * (Math.min(art.height - 1, v | 0) * art.width + Math.min(art.width - 1, u | 0));
          for (let c = 0; c < 3; c++) sum[c] += art.data[i + c];
        } else if (shadow && k === 4) {
          // Soft: fades out over about six pixels.
          for (let q = 1; q <= 6; q++) {
            const [su, sv] = project(back, px - 0.5 * q, py - 0.8 * q);
            if (inside(su, sv, q)) dim += (n * n) / 6;
          }
        }
      }
      for (let c = 0; c < 3; c++)
        p.data[o + c] = (sum[c] + (n * n - hit) * p.data[o + c] * (1 - (shadow * dim) / (n * n))) / (n * n);
    }
  return p;
}
// Uneven light: brighter towards one side by this share.
export const shaded = (p, by, turn = 0.6) =>
  each(p, (o, x, y, d) => {
    const k = 1 + by * (((x / p.width - 0.5) * Math.cos(turn) + (y / p.height - 0.5) * Math.sin(turn)) * 2);
    for (let c = 0; c < 3; c++) d[o + c] *= k;
  });

// Things that are not cards.
export function hand(w, h, seed) {
  const r = rng(seed),
    p = felt(w, h, seed, [70, 74, 84], 10),
    skin = [205 - 60 * r(), 150 - 40 * r(), 122 - 30 * r()];
  const blob = (x1, y1, x2, y2, rad) =>
    each(p, (o, x, y, d) => {
      const t = Math.max(0, Math.min(1, ((x - x1) * (x2 - x1) + (y - y1) * (y2 - y1)) / ((x2 - x1) ** 2 + (y2 - y1) ** 2)));
      const q = Math.hypot(x - x1 - t * (x2 - x1), y - y1 - t * (y2 - y1)) / rad;
      if (q < 1) for (let c = 0; c < 3; c++) d[o + c] = skin[c] * (1 - 0.35 * q * q);
    });
  const x = w * (0.4 + 0.2 * r()),
    y = h * 0.68;
  for (let k = 0; k < 4; k++)
    blob(x + (k - 1.5) * w * 0.12, y, x + (k - 1.5) * w * (0.14 + 0.05 * r()), h * (0.16 + 0.12 * r()), w * 0.055);
  blob(x - w * 0.2, y + h * 0.08, x - w * 0.38, h * 0.5, w * 0.06);
  blob(x, y + h * 0.04, x, h * 1.1, w * 0.24);
  return p;
}
export function sheet(w, h, where) {
  const art = picture(400, Math.round(400 / where.ratio), [238, 238, 234]);
  const r = rng(3);
  for (let y = 40; y < art.height - 40; y += 18) bar(art, 190 - 60 * r(), y, 260, 4, 0, [60, 60, 66]);
  return lay(felt(w, h, 4, [92, 74, 60], 12), art, place(w, h, where), { round: 0 });
}
