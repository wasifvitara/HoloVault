// Finds one card in a picture and straightens it. Pure arithmetic on RGBA
// pixels ({ data, width, height }), so all of it runs in Node; nothing here is
// learned from pictures or fetched.
//
// How: every clear edge votes for the straight lines it could lie on. Pairs of
// lines that cross make four-sided shapes, and a shape counts as a card only if
// there is an edge along all four sides, the sides stop at the corners, and
// some flat 63 x 88 mm rectangle seen by a phone camera could look like that.
//
// What it cannot do, by design or by nature: a card the colour of what it lies
// on, a card with a covered or cut-off corner, a card held at more than about
// 45 degrees. A4 paper has almost the proportions of a card (0.707 to 0.716), so
// shape alone cannot turn it away.
//
// Corners are [x, y] in pixels, clockwise as seen, starting at the top left of
// the upright card. A pixel's centre is at its whole number.

// Longest side of the picture findCard() works on, and the usual card, in mm.
export const FRAME = 320;
export const CARD = { width: 63, height: 88 };
const RATIO = CARD.width / CARD.height;

// All limits in one place, set with the pictures in test/detect.mjs and
// PROVISIONAL until tried on real cards.
const LIMITS = {
  // An edge: levels per pixel, and how far above the picture's own texture.
  edge: 3.2,
  texture: 2.2,
  most: 11,
  lines: 64,
  // Shortest side of a card, as a share of the picture's shorter side.
  side: 0.2,
  // Share of a side with an edge along it: every side, and all four together.
  weakest: 0.66,
  mean: 0.78,
  hint: 0.45,
  // A side runs on past its corner if this share of its extension has an edge
  // too, and this many of the eight ends may: something else can line up. With a
  // few more it is only a doubt.
  overrun: 0.6,
  ends: 2,
  doubt: 4,
  // Edges closer together than this share of the card's height, or this many
  // pixels, are one edge and its shadow: the clearer one counts. The printed
  // border of a card is wider than that.
  twin: 0.026,
  shadow: 4.6,
  // How far the true proportions may be from a card's. Sleeves, top loaders and
  // the slightly narrower Japanese size fit; letter paper does not.
  shape: 0.065,
  // Cosine of the steepest tilt, and how far from square its corners may be.
  tilt: 0.66,
  skew: 0.16,
};
// Focal lengths of phone cameras, as shares of the picture's longest side.
const FOCAL = [0.65, 0.8, 1];

// ---- Geometry -------------------------------------------------------------
// The 3 x 3 matrix, row by row, that takes four points to four others.
export function homography(from, to) {
  const m = [];
  for (let k = 0; k < 4; k++) {
    const [x, y] = from[k],
      [u, v] = to[k];
    m.push([x, y, 1, 0, 0, 0, -u * x, -u * y, u]);
    m.push([0, 0, 0, x, y, 1, -v * x, -v * y, v]);
  }
  for (let c = 0; c < 8; c++) {
    let best = c;
    for (let r = c + 1; r < 8; r++) if (Math.abs(m[r][c]) > Math.abs(m[best][c])) best = r;
    [m[c], m[best]] = [m[best], m[c]];
    if (Math.abs(m[c][c]) < 1e-12) return null;
    for (let r = 0; r < 8; r++) {
      if (r === c) continue;
      const f = m[r][c] / m[c][c];
      if (f) for (let k = c; k < 9; k++) m[r][k] -= f * m[c][k];
    }
  }
  return [...m.map((row, k) => row[8] / row[k]), 1];
}
export const project = (h, x, y) => {
  const w = h[6] * x + h[7] * y + h[8];
  return [(h[0] * x + h[1] * y + h[2]) / w, (h[3] * x + h[4] * y + h[5]) / w];
};
const far = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export const areaOf = (c) => {
  let sum = 0;
  for (let k = 0; k < 4; k++) {
    const [x, y] = c[k],
      [u, v] = c[(k + 1) % 4];
    sum += x * v - u * y;
  }
  return Math.abs(sum) / 2;
};

// What flat rectangle these corners could be: its width over its height, how
// square its corners are (0 is square) and the cosine of its tilt, for a camera
// of this focal length looking at the middle of the picture.
export function solve(corners, width, height, focal) {
  const cx = (width - 1) / 2,
    cy = (height - 1) / 2,
    f = focal * Math.max(width, height);
  const h = homography(
    [[0, 0], [1, 0], [1, 1], [0, 1]],
    corners.map(([x, y]) => [(x - cx) / f, (y - cy) / f]),
  );
  if (!h) return null;
  const a = [h[0], h[3], h[6]],
    b = [h[1], h[4], h[7]];
  const la = Math.hypot(...a),
    lb = Math.hypot(...b);
  if (!la || !lb) return null;
  const n = [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  return {
    ratio: la / lb,
    skew: Math.abs(a[0] * b[0] + a[1] * b[1] + a[2] * b[2]) / (la * lb),
    tilt: Math.abs(n[2]) / Math.hypot(...n),
  };
}

// The closest this shape comes to a card, over the usual phone cameras. `across`
// says that the side from corner 0 to corner 1 is a long one.
function cardShape(corners, width, height) {
  let best = null;
  for (const focal of FOCAL) {
    const s = solve(corners, width, height, focal);
    if (!s || s.tilt < LIMITS.tilt || s.skew > LIMITS.skew) continue;
    const across = s.ratio > 1,
      off = Math.abs((across ? 1 / s.ratio : s.ratio) / RATIO - 1);
    if (off <= LIMITS.shape && (!best || off < best.off)) best = { off, across };
  }
  return best;
}

// Starts at the top left of the upright card. A card lying on its side could be
// read either way up; its left edge is then taken as the top.
function upright(corners, across) {
  const at = (k) => corners[(k + 4) % 4];
  const rise = (k) => {
    // How far "up" points up the picture if side k is the top of the card.
    const x = at(k)[0] + at(k + 1)[0] - at(k + 2)[0] - at(k + 3)[0],
      y = at(k)[1] + at(k + 1)[1] - at(k + 2)[1] - at(k + 3)[1];
    return -y - 0.2 * x;
  };
  const first = across ? 1 : 0;
  const k = rise(first) >= rise(first + 2) ? first : first + 2;
  return [0, 1, 2, 3].map((n) => at(k + n));
}

// ---- Edges ----------------------------------------------------------------
// The strongest change of any colour at each pixel, so a red card on a green
// mat of the same brightness has an edge too.
function gradients({ data, width: w, height: h }) {
  const size = w * h,
    gx = new Float32Array(size),
    gy = new Float32Array(size),
    mag = new Float32Array(size);
  const soft = new Float32Array(size),
    row = new Float32Array(size);
  for (let c = 0; c < 3; c++) {
    for (let y = 0; y < h; y++)
      for (let x = 0, i = y * w; x < w; x++, i++)
        row[i] =
          (data[4 * (x ? i - 1 : i) + c] + 2 * data[4 * i + c] + data[4 * (x < w - 1 ? i + 1 : i) + c]) / 4;
    for (let i = 0; i < size; i++)
      soft[i] = (row[i < w ? i : i - w] + 2 * row[i] + row[i >= size - w ? i : i + w]) / 4;
    for (let y = 1; y < h - 1; y++)
      for (let x = 1, i = y * w + 1; x < w - 1; x++, i++) {
        const p = soft[i - w - 1],
          q = soft[i - w + 1],
          r = soft[i + w - 1],
          s = soft[i + w + 1];
        const dx = (q + s - p - r + 2 * (soft[i + 1] - soft[i - 1])) / 8,
          dy = (r + s - p - q + 2 * (soft[i + w] - soft[i - w])) / 8;
        const m = dx * dx + dy * dy;
        if (m > mag[i]) {
          mag[i] = m;
          gx[i] = dx;
          gy[i] = dy;
        }
      }
  }
  for (let i = 0; i < size; i++) mag[i] = Math.sqrt(mag[i]);
  return { gx, gy, mag };
}

// The ridge of every edge, one pixel wide, placed between pixels where the
// slope says it belongs: x, y, and the direction across it.
function ridges(image) {
  const { width: w, height: h } = image,
    { gx, gy, mag } = gradients(image);
  // The picture's own texture: the middle one of a sample of the slopes.
  const sample = [];
  for (let i = 0; i < mag.length; i += 7) sample.push(mag[i]);
  sample.sort((a, b) => a - b);
  const limit = Math.min(
    LIMITS.most,
    Math.max(LIMITS.edge, LIMITS.texture * sample[sample.length >> 1]),
  );
  const out = [];
  for (let y = 2; y < h - 2; y++)
    for (let x = 2, i = y * w + 2; x < w - 2; x++, i++) {
      const m = mag[i];
      if (m < limit) continue;
      const dx = gx[i] / m,
        dy = gy[i] / m;
      // The slope one step to each side, between the two nearest pixels there.
      const flat = Math.abs(dx) >= Math.abs(dy),
        t = flat ? Math.abs(dy / dx) : Math.abs(dx / dy),
        sx = dx < 0 ? -1 : 1,
        sy = dy < 0 ? -w : w,
        a = flat ? sx : sy,
        d = sx + sy;
      const next = mag[i + a] * (1 - t) + mag[i + d] * t,
        back = mag[i - a] * (1 - t) + mag[i - d] * t;
      if (m < next || m <= back) continue;
      const step = Math.hypot(1, t),
        shift = Math.max(-0.5, Math.min(0.5, (next - back) / (2 * (2 * m - next - back) || 1))) * step;
      out.push({ x: x + dx * shift, y: y + dy * shift, dx, dy, m });
    }
  return { list: out, limit };
}

// ---- Lines ----------------------------------------------------------------
// A line is { c, s, r }: all points where x*c + y*s = r.
const TURN = 180;
const COS = Float32Array.from({ length: TURN }, (_, k) => Math.cos((k * Math.PI) / TURN)),
  SIN = Float32Array.from({ length: TURN }, (_, k) => Math.sin((k * Math.PI) / TURN));

function votes(list, w, h, limit) {
  const reach = Math.ceil(Math.hypot(w, h)) + 2,
    wide = 2 * reach + 1,
    table = new Float32Array(TURN * wide);
  for (const e of list) {
    const middle = Math.round((Math.atan2(e.dy, e.dx) * TURN) / Math.PI),
      weight = Math.min(1, 0.4 + e.m / (5 * limit));
    for (let k = middle - 5; k <= middle + 5; k++) {
      const a = ((k % TURN) + TURN) % TURN,
        r = e.x * COS[a] + e.y * SIN[a] + reach,
        low = Math.floor(r);
      table[a * wide + low] += weight * (1 - r + low);
      table[a * wide + low + 1] += weight * (r - low);
    }
  }
  return { table, wide, reach };
}

function peaks({ table, wide, reach }, least) {
  const found = [];
  for (let a = 0; a < TURN; a++)
    for (let r = 2; r < wide - 2; r++) {
      const v = table[a * wide + r];
      if (v < least) continue;
      let top = true;
      for (let da = -2; top && da <= 2; da++) {
        const over = a + da < 0 || a + da >= TURN,
          b = (a + da + TURN) % TURN;
        for (let dr = -2; dr <= 2; dr++) {
          if (!da && !dr) continue;
          // Past the end of the half turn a line has its sign the other way.
          const u = table[b * wide + (over ? 2 * reach - (r + dr) : r + dr)];
          if (u > v || (u === v && (da < 0 || (!da && dr < 0)))) {
            top = false;
            break;
          }
        }
      }
      if (top) found.push({ v, c: COS[a], s: SIN[a], r: r - reach });
    }
  return found.sort((a, b) => b.v - a.v).slice(0, LIMITS.lines);
}

// Settles a line on the edges near it, then notes where along it they are.
function settle(line, list, w, h) {
  let { c, s, r } = line;
  for (const near of [2.6, 1.7]) {
    let n = 0,
      mx = 0,
      my = 0,
      xx = 0,
      xy = 0,
      yy = 0;
    for (const e of list) {
      if (Math.abs(e.x * c + e.y * s - r) > near || Math.abs(e.dx * c + e.dy * s) < 0.96) continue;
      n++;
      mx += e.x;
      my += e.y;
      xx += e.x * e.x;
      xy += e.x * e.y;
      yy += e.y * e.y;
    }
    if (n < 12) return null;
    mx /= n;
    my /= n;
    const a = 0.5 * Math.atan2(2 * (xy / n - mx * my), xx / n - mx * mx - (yy / n - my * my));
    const nc = -Math.sin(a),
      ns = Math.cos(a),
      sign = nc * c + ns * s < 0 ? -1 : 1;
    c = nc * sign;
    s = ns * sign;
    r = mx * c + my * s;
  }
  // Steps along the line, from the point nearest the picture's origin.
  const span = Math.ceil(Math.hypot(w, h)) + 2,
    on = new Uint8Array(2 * span + 1),
    power = new Float32Array(2 * span + 2);
  for (const e of list) {
    if (Math.abs(e.x * c + e.y * s - r) > 1.8 || Math.abs(e.dx * c + e.dy * s) < 0.94) continue;
    const t = Math.round(e.y * c - e.x * s) + span;
    on[t - 1] = on[t] = on[t + 1] = 1;
    power[t + 1] += e.m;
  }
  const sum = new Int32Array(on.length + 1);
  for (let k = 0; k < on.length; k++) {
    sum[k + 1] = sum[k] + on[k];
    power[k + 1] += power[k];
  }
  return { c, s, r, sum, power, span };
}
// Share of the line with an edge on it between two places along it.
function cover(line, from, to, of = line.sum) {
  const last = of.length - 1,
    a = Math.max(0, Math.min(last, Math.round(Math.min(from, to)) + line.span)),
    b = Math.max(0, Math.min(last, Math.round(Math.max(from, to)) + line.span));
  return b > a ? (of[b] - of[a]) / (b - a) : 0;
}
const along = (l, [x, y]) => y * l.c - x * l.s;
function cross(a, b) {
  const d = a.c * b.s - a.s * b.c;
  return Math.abs(d) < 0.35 ? null : [(a.r * b.s - b.r * a.s) / d, (a.c * b.r - b.c * a.r) / d];
}

// ---- The card -------------------------------------------------------------
// The stretch of a line between two corners as one side of a card, or null.
// Rounded corners have no straight edge, so a little of each end is not counted;
// just inside that there must be an edge, or this is a line of print across
// something larger. A finger may cover part of the rest.
const ROUND = 0.07;
function sideOf(l, a, b) {
  const long = b - a,
    way = Math.sign(long),
    trim = long * ROUND,
    from = a + trim,
    to = b - trim,
    end = long * 0.13;
  const share = cover(l, from, to);
  if (share < LIMITS.hint) return null;
  // Not enough for a side, but enough to wonder whether something covers one.
  const weak =
    share < LIMITS.weakest || Math.min(cover(l, from, from + end), cover(l, to - end, to)) < 0.4;
  // How far the edge runs on past each corner: right after it, or for longer.
  const past = (at, d) =>
    Math.max(...[6, Math.max(8, 0.12 * Math.abs(long))].map((n) => cover(l, at + 3 * d, at + (3 + n) * d)));
  return { share, weak, ends: [past(a, -way), past(b, way)], power: cover(l, a, b, l.power) };
}

export function findCard(image) {
  const { width: w, height: h } = image,
    least = LIMITS.side * Math.min(w, h);
  const { list, limit } = ridges(image);
  const lines = [];
  for (const p of peaks(votes(list, w, h, limit), least * 0.45)) {
    const l = settle(p, list, w, h);
    if (!l) continue;
    // Two votes that settled on one edge.
    if (
      lines.some((o) => {
        const same = o.c * l.c + o.s * l.s;
        return Math.abs(same) > 0.9998 && Math.abs(o.r - Math.sign(same) * l.r) < 1.2;
      })
    )
      continue;
    lines.push(l);
  }
  const n = lines.length,
    points = lines.map((a, i) => lines.map((b, j) => (i === j ? null : cross(a, b))));
  const inside = (p) => p && p[0] >= 1 && p[1] >= 1 && p[0] <= w - 2 && p[1] <= h - 2;
  const shapes = [],
    doubts = [];
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++) {
      // Opposite sides: at most about 35 degrees from parallel.
      if (Math.abs(lines[i].c * lines[j].c + lines[i].s * lines[j].s) < 0.82) continue;
      const rungs = [];
      for (let k = 0; k < n; k++) {
        if (k === i || k === j) continue;
        const p = points[i][k],
          q = points[j][k];
        if (!inside(p) || !inside(q)) continue;
        const long = far(p, q);
        if (long < least) continue;
        const a = along(lines[k], p),
          b = along(lines[k], q),
          side = sideOf(lines[k], a, b);
        if (side) rungs.push({ k, p, q, ...side });
      }
      for (let x = 0; x < rungs.length; x++)
        for (let y = x + 1; y < rungs.length; y++) {
          const A = rungs[x],
            B = rungs[y];
          // Each shape turns up twice, once from each pair of sides.
          if (i > Math.min(A.k, B.k)) continue;
          if (Math.abs(lines[A.k].c * lines[B.k].c + lines[A.k].s * lines[B.k].s) < 0.82) continue;
          const sides = [];
          for (const [l, u, v] of [
            [lines[i], A.p, B.p],
            [lines[j], A.q, B.q],
          ]) {
            const side = far(u, v) >= least && sideOf(l, along(l, u), along(l, v));
            if (!side) break;
            sides.push(side);
          }
          if (sides.length < 2) continue;
          const all = [A, B, ...sides],
            mean = all.reduce((s, e) => s + e.share, 0) / 4,
            ends = all.flatMap((e) => e.ends),
            over = ends.reduce((s, e) => s + e, 0) / 8;
          const past = ends.filter((e) => e > LIMITS.overrun).length;
          const weak = all.filter((e) => e.weak).length;
          if (weak > 2 || mean < (weak ? 0.7 : LIMITS.mean) || past > (weak ? LIMITS.ends : LIMITS.doubt)) continue;
          let c = [A.p, B.p, B.q, A.q];
          // Opposite sides that cross each other make no shape.
          const turn = (o, p, q) => (p[0] - o[0]) * (q[1] - p[1]) - (p[1] - o[1]) * (q[0] - p[0]);
          const turns = c.map((_, m) => turn(c[m], c[(m + 1) % 4], c[(m + 2) % 4]));
          if (!turns.every((t) => t > 0) && !turns.every((t) => t < 0)) continue;
          if (turns[0] < 0) c = [c[0], c[3], c[2], c[1]];
          const shape = cardShape(c, w, h);
          if (!shape) continue;
          const weakest = Math.min(...all.map((e) => e.share));
          (weak || past > LIMITS.ends ? doubts : shapes).push({
            corners: c,
            across: shape.across,
            area: areaOf(c),
            weak: weak > 0,
            score: mean + 0.5 * weakest - 0.45 * over - shape.off,
          });
        }
    }
  if (!shapes.length) return null;
  shapes.sort((a, b) => b.score - a.score);
  let best = shapes[0];
  // The printed frame inside the border is card-shaped too: take the outermost
  // shape that is nearly as clear.
  for (const s of shapes)
    if (s.area > best.area && s.score > shapes[0].score - 0.22 && holds(s.corners, best.corners))
      best = s;
  // Something larger around it may be the card, and this only its art box. Then
  // it is better to find nothing.
  if (
    doubts.some(
      (s) =>
        s.area > 1.12 * best.area &&
        (s.weak
          ? s.score > best.score - 0.55 && framed(upright(s.corners, s.across), best.corners)
          : s.score > best.score - 0.35 && holds(s.corners, best.corners)),
    )
  )
    return null;
  const settled = clearest(best, lines, w, h);
  // Several cards laid edge to edge, as in a binder page, are together the
  // shape of one card, but have lines right across them both ways.
  if (divided(settled.corners, lines)) return null;
  return {
    corners: upright(settled.corners, settled.across),
    score: +best.score.toFixed(3),
    fill: areaOf(settled.corners) / (w * h),
  };
}
// The same shape with each side moved to the clearest edge right beside it.
function clearest(shape, lines, w, h) {
  const c = shape.corners,
    near = Math.max(LIMITS.shadow, LIMITS.twin * Math.sqrt(shape.area / RATIO));
  const sides = c.map((a, k) => {
    const b = c[(k + 1) % 4];
    let best = null,
      power = 0;
    for (const l of lines) {
      // One end may be further off: a line can slip from one edge to the next.
      const off = [a, b].map(([x, y]) => Math.abs(x * l.c + y * l.s - l.r));
      if (Math.min(...off) > near / 2 || Math.max(...off) > 1.8 * near)
        if (Math.max(...off) > near) continue;
      const side = sideOf(l, along(l, a), along(l, b));
      if (side && !side.weak && side.power > power) [best, power] = [l, side.power];
    }
    return best;
  });
  if (!sides.every(Boolean)) return shape;
  const corners = c.map((_, k) => cross(sides[(k + 3) % 4], sides[k]));
  const fits = corners.every(Boolean) && cardShape(corners, w, h);
  return fits ? { corners, across: fits.across } : shape;
}
// Does the inner shape lie in the outer one as a printed box lies on a card:
// square to it, and in the middle from left to right?
function framed(outer, inner) {
  const flat = homography(outer, [[0, 0], [1, 0], [1, 1], [0, 1]]);
  if (!flat) return false;
  const points = inner.map((p) => project(flat, ...p)),
    [x, y] = [0, 1].map((k) => points.map((p) => p[k]).sort((a, b) => a - b));
  return (
    x[0] > -0.01 && x[0] < 0.2 && y[0] > -0.01 && y[3] < 1.01 &&
    [x, y].every((v) => v[1] - v[0] < 0.035 && v[3] - v[2] < 0.035) &&
    Math.abs(x[0] + x[3] - 1) < 0.045
  );
}
function holds(outer, inner) {
  return inner.every((p) =>
    outer.every((a, k) => {
      const b = outer[(k + 1) % 4];
      return ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) / far(a, b) > -2.5;
    }),
  );
}
function divided(c, lines) {
  const toCard = homography(c, [[0, 0], [1, 0], [1, 1], [0, 1]]);
  if (!toCard) return false;
  const seen = [false, false];
  for (const l of lines)
    for (const way of [0, 1]) {
      // Where the line meets the two sides it would run between.
      const [a, b, d, e] = way ? [c[0], c[1], c[3], c[2]] : [c[0], c[3], c[1], c[2]];
      const p = meets(l, a, b),
        q = meets(l, d, e);
      if (!p || !q) continue;
      const u = project(toCard, ...p)[way ? 0 : 1],
        v = project(toCard, ...q)[way ? 0 : 1];
      if (Math.min(u, v) < 0.25 || Math.max(u, v) > 0.75 || Math.abs(u - v) > 0.05) continue;
      if (cover(l, along(l, p), along(l, q)) > 0.88) seen[way] = true;
    }
  return seen[0] && seen[1];
}
function meets(l, a, b) {
  const u = a[0] * l.c + a[1] * l.s - l.r,
    v = b[0] * l.c + b[1] * l.s - l.r;
  if (u * v > 0 || u === v) return null;
  const t = u / (u - v);
  return [a[0] + t * (b[0] - a[0]), a[1] + t * (b[1] - a[1])];
}

// Corners found on a small copy, placed again on a larger one. `reach` is how
// many pixels they may be out. Falls back to the corners given.
export function refine({ data, width: w, height: h }, corners, reach) {
  const lines = [];
  for (let k = 0; k < 4; k++) {
    const a = corners[k],
      b = corners[(k + 1) % 4],
      long = far(a, b),
      ux = (b[0] - a[0]) / long,
      uy = (b[1] - a[1]) / long;
    const spots = [],
      steps = 48,
      span = Math.ceil(reach) + 2,
      line = new Float32Array(3 * (2 * span + 1));
    for (let n = 0; n < steps; n++) {
      const t = long * (0.08 + (0.84 * n) / (steps - 1));
      line.fill(0);
      // A few neighbours along the side together, against noise.
      for (let m = -span; m <= span; m++)
        for (let g = -2; g <= 2; g++) {
          const x = Math.round(a[0] + ux * (t + g) - uy * m),
            y = Math.round(a[1] + uy * (t + g) + ux * m);
          if (x < 0 || y < 0 || x >= w || y >= h) continue;
          for (let c = 0; c < 3; c++) line[3 * (m + span) + c] += data[4 * (y * w + x) + c] / 5;
        }
      const slope = (m) => {
        const i = 3 * (m + span);
        let top = 0;
        for (let c = 0; c < 3; c++) top = Math.max(top, Math.abs(line[i + 3 + c] - line[i - 3 + c]));
        return top;
      };
      let best = 0,
        at = null;
      for (let m = 1 - span; m <= span - 1; m++) {
        const v = slope(m) * (1 - (0.3 * Math.abs(m)) / span);
        if (v > best) [best, at] = [v, m];
      }
      if (at === null || best < 8) continue;
      const [p, q, r] = [at > 1 - span ? slope(at - 1) : 0, slope(at), at < span - 1 ? slope(at + 1) : 0];
      const bend = 2 * q - p - r;
      spots.push([t, at + (bend > 0 ? Math.max(-0.5, Math.min(0.5, (r - p) / (2 * bend))) : 0)]);
    }
    const fit = steady(spots);
    if (!fit) return corners;
    const [slope, base] = fit,
      p = [a[0] - uy * base, a[1] + ux * base],
      dx = ux - uy * slope,
      dy = uy + ux * slope,
      size = Math.hypot(dx, dy);
    lines.push({ c: -dy / size, s: dx / size, r: (-dy * p[0] + dx * p[1]) / size });
  }
  const next = corners.map((_, k) => cross(lines[(k + 3) % 4], lines[k]));
  return next.every((p, k) => p && far(p, corners[k]) <= 2.5 * reach + 2) ? next : corners;
}
// The straight line most of the points agree on, whatever the rest do.
function steady(spots) {
  if (spots.length < 16) return null;
  let best = [],
    n = spots.length;
  for (let i = 0; i < n; i += 2)
    for (let j = i + (n >> 2); j < n; j += 3) {
      const slope = (spots[j][1] - spots[i][1]) / (spots[j][0] - spots[i][0]),
        base = spots[i][1] - slope * spots[i][0];
      const near = spots.filter(([t, v]) => Math.abs(v - base - slope * t) < 1);
      if (near.length > best.length) best = near;
    }
  if (best.length < 0.45 * n) return null;
  let [st, sv, tt, tv] = [0, 0, 0, 0];
  n = best.length;
  for (const [t, v] of best) {
    st += t;
    sv += v;
    tt += t * t;
    tv += t * v;
  }
  const d = n * tt - st * st;
  if (!d) return null;
  const slope = (n * tv - st * sv) / d;
  return [slope, (sv - slope * st) / n];
}

// ---- Straightening --------------------------------------------------------
// The size to straighten to: a card's proportions, about as many pixels as it
// has in the picture, never more, and at most `longest` on the long side.
export function sizeOf(corners, longest) {
  const [a, b, c, d] = corners;
  const tall = Math.max(far(a, d), far(b, c), Math.max(far(a, b), far(d, c)) / RATIO),
    height = Math.max(8, Math.min(longest, Math.round(tall)));
  return { width: Math.round(height * RATIO), height };
}
// The card as an upright rectangle. `margin` leaves that share of its size
// around it, so a worn edge is not cut away.
export function warp({ data, width: w, height: h }, corners, { width, height }, margin = 0) {
  const mx = margin * width,
    my = margin * height;
  const m = homography(
    [
      [mx - 0.5, my - 0.5],
      [width - mx - 0.5, my - 0.5],
      [width - mx - 0.5, height - my - 0.5],
      [mx - 0.5, height - my - 0.5],
    ],
    corners,
  );
  if (!m) return null;
  const out = new Uint8ClampedArray(4 * width * height);
  // Shrinking by much: take more than one sample a pixel, or fine print flickers.
  const taps = Math.min(3, Math.max(1, Math.round(Math.sqrt(areaOf(corners) / (width * height))))),
    each = 1 / (taps * taps);
  for (let y = 0, o = 0; y < height; y++)
    for (let x = 0; x < width; x++, o += 4) {
      let red = 0,
        green = 0,
        blue = 0;
      for (let k = 0; k < taps * taps; k++) {
        const px = x + ((k % taps) + 0.5) / taps - 0.5,
          py = y + (Math.floor(k / taps) + 0.5) / taps - 0.5;
        const z = 1 / (m[6] * px + m[7] * py + 1);
        const u = Math.min(w - 1.001, Math.max(0, (m[0] * px + m[1] * py + m[2]) * z)),
          v = Math.min(h - 1.001, Math.max(0, (m[3] * px + m[4] * py + m[5]) * z));
        const iu = u | 0,
          iv = v | 0,
          fu = u - iu,
          fv = v - iv,
          i = 4 * (iv * w + iu),
          j = i + 4 * w;
        const a = (1 - fu) * (1 - fv),
          b = fu * (1 - fv),
          c = (1 - fu) * fv,
          d = fu * fv;
        red += a * data[i] + b * data[i + 4] + c * data[j] + d * data[j + 4];
        green += a * data[i + 1] + b * data[i + 5] + c * data[j + 1] + d * data[j + 5];
        blue += a * data[i + 2] + b * data[i + 6] + c * data[j + 2] + d * data[j + 6];
      }
      out[o] = red * each;
      out[o + 1] = green * each;
      out[o + 2] = blue * each;
      out[o + 3] = 255;
    }
  return { data: out, width, height };
}

// ---- Telling cards apart --------------------------------------------------
// A card, or the whole picture, as COLS x ROWS patches of colour, with overall
// brightness and contrast taken out. Enough to say whether this is still the
// card photographed a moment ago; it does not say which card it is.
const COLS = 12,
  ROWS = 16;
export function lookOf({ data, width: w, height: h }, corners) {
  const m = homography(
    [[0, 0], [COLS, 0], [COLS, ROWS], [0, ROWS]],
    corners || [[0, 0], [w - 1, 0], [w - 1, h - 1], [0, h - 1]],
  );
  const out = new Array(COLS * ROWS * 3).fill(0);
  if (!m) return out;
  for (let y = 0; y < ROWS; y++)
    for (let x = 0; x < COLS; x++)
      for (let k = 0; k < 16; k++) {
        const [u, v] = project(m, x + ((k & 3) + 0.5) / 4, y + ((k >> 2) + 0.5) / 4),
          i = 4 * (Math.min(h - 1, Math.max(0, Math.round(v))) * w + Math.min(w - 1, Math.max(0, Math.round(u))));
        for (let c = 0; c < 3; c++) out[3 * (y * COLS + x) + c] += data[i + c] / 16;
      }
  // Middle values rather than averages, so a reflection or a finger on part of
  // the card leaves the rest of its look as it was.
  const half = (list) => list.sort((p, q) => p - q)[list.length >> 1];
  const centre = [0, 1, 2].map((c) => half(out.filter((_, i) => i % 3 === c)));
  // A blank area has no look: noise must not be blown up into one.
  const spread = Math.max(6, 1.5 * half(out.map((v, i) => Math.abs(v - centre[i % 3]))));
  return out.map((v, i) => +((v - centre[i % 3]) / spread).toFixed(2));
}
// The share of patches that agree in some rows.
const AGREE = 0.55;
function agree(a, b, from, to, flip) {
  let same = 0;
  for (let p = from * COLS; p < to * COLS; p++) {
    const q = flip ? COLS * ROWS - 1 - p : p;
    let d = 0;
    for (let c = 0; c < 3; c++) d += (a[3 * p + c] - b[3 * q + c]) ** 2;
    // Strong colours may differ by more before they count as different.
    const size = Math.abs(a[3 * p]) + Math.abs(a[3 * p + 1]) + Math.abs(a[3 * p + 2]);
    if (Math.sqrt(d / 3) < AGREE + 0.08 * size) same++;
  }
  return same / ((to - from) * COLS);
}
// 1 for the same picture, much less for others, either way up. The upper half
// decides as well as the whole: cards of one series share their frame and text
// box, and differ in the art.
export function alike(a, b) {
  if (a?.length !== b?.length || !a?.length) return 0;
  return Math.max(
    ...[false, true].map((flip) =>
      Math.min(agree(a, b, 0, ROWS, flip), agree(a, b, 2, 8, flip)),
    ),
  );
}

// The level that only the lightest twentieth of the picture is above.
export function lightOf({ data }) {
  const counts = new Uint32Array(256);
  for (let i = 0; i < data.length; i += 4)
    counts[Math.round(0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2])]++;
  let light = 255;
  for (let over = counts[255]; light > 0 && over < (data.length / 4) * 0.05; ) over += counts[--light];
  return light;
}
