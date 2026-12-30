// Decides when the live scanner takes a photo by itself, and what it tells the
// owner meanwhile. No camera and no page in here: it is given what was seen in
// each small frame and when, so all of it runs in Node.
import { alike, areaOf } from "./detect.js";

// Times in milliseconds. Set with generated frames and PROVISIONAL until tried
// in the hand.
export const RULES = {
  // The outline must keep still this long: no corner further from where it was
  // than this share of the card's own size.
  steady: 500,
  still: 0.025,
  // ... in at least this many frames with the card in them, none of them this
  // long after the one before: two glimpses with a gap between them are not a card held still.
  frames: 3,
  gap: 1000,
  // Share of the frame the card must fill.
  fill: 0.24,
  // An outline this close to the edge of the frame, as a share of it, may be of
  // a card that is partly outside.
  edge: 0.02,
  // Brightness (0 to 255) only the lightest 5% of the frame exceeds. Low, as a
  // black mat with nothing on it is not a dark room.
  dark: 45,
  // A frame or two without a card changes nothing.
  blink: 350,
  // After a photo that was not good enough, wait before trying again.
  retry: 900,
  // How alike two looks are (see alike()) while they count as the same card:
  // while it stays in view, and once it has been away. In between, one that has
  // been in view all along is given the benefit of the doubt.
  stays: 0.48,
  returns: 0.52,
  // The photo just made against the frame that was judged, and a sharper photo
  // against the one it would replace.
  taken: 0.7,
  better: 0.8,
  // How far the card may have shifted between the two, as a share of its size.
  shift: 0.12,
  // How long the card must have gone from its place, or been another one.
  gone: 500,
};

export const SAY = {
  start: "Starting the camera…",
  none: "No card found. The shutter still works",
  dark: "Too dark. Turn on a light",
  far: "Move closer",
  edge: "Move the whole card into view",
  hold: "Hold steady",
  blur: "Blurred. Hold steady or move back a little",
  glare: "Glare on the card. Tilt it or move the light",
  small: "Move closer",
  ready: "Card found. Tap the shutter",
  busy: "Hold steady, taking the photo",
  taken: "Captured. Show the next card",
  again: "Same card as the last one. Tap the shutter to add another copy",
  better: "Captured. Hold steady for a sharper photo",
  wait: "Finishing the last photo…",
  manual: "Automatic scanning is not available. The shutter still works",
  full: "The tray is full. Save it for review to scan more",
  retake: "Line up the card, then tap the shutter",
};

const middle = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export function moved(a, b) {
  const size = Math.max(middle(b[0], b[2]), middle(b[1], b[3])) || 1;
  // A card seen as lying on its side can change which corner comes first.
  return Math.min(...[0, 2].map((t) => Math.max(...b.map((p, k) => middle(p, a[(k + t) % 4]))))) / size;
}

// Whether all of the card is in the frame. Corners are shares of the frame.
export const whole = ({ corners, cut }, rules = RULES) =>
  !cut && corners.every((p) => p.every((v) => v >= rules.edge && v <= 1 - rules.edge));
// Whether the photo made from a judged frame may be stored without a tap: it must
// show the card that was judged, about where it was, filling enough of the frame.
// Corners are shares of the frame. Returns an issue, or null.
export function mismatch(judged, shot, rules = RULES) {
  if (!shot?.card || !shot.corners) return "hold";
  if (alike(shot.look, judged.look) < rules.taken) return "hold";
  if (moved(shot.corners, judged.corners) > rules.shift) return "hold";
  if (!whole(shot, rules)) return "edge";
  if (areaOf(shot.corners) < rules.fill) return "far";
  return shot.card.issues[0] || null;
}
// Whether a sharper photo may replace a stored one. Both have been stored or
// could be, so in any doubt the first one stays.
export const improves = (shot, better, rules = RULES) =>
  !!better?.card &&
  !!better.corners &&
  whole(better, rules) &&
  areaOf(better.corners) >= rules.fill &&
  !!shot.card &&
  better.card.height > shot.card.height &&
  better.card.issues.length <= shot.card.issues.length &&
  alike(better.look, shot.look) >= rules.better;

// step() takes one frame:
//   time    when it was taken
//   found   { corners, fill, cut, look } or null, corners as shares of the frame
//   light   lightOf() of the frame
//   scene   lookOf() of the whole frame
//   there   the look of the place where the last photographed card was
// and returns { say, shoot }: which line of SAY to show, and whether to take a
// photo now. taken() tells it what was photographed, by itself or by hand.
export function watcher(rules = RULES) {
  // The card photographed last: { look, corners, scene, left, goneAt, otherAt }.
  // Only another photo replaces it: whatever is seen and turned down meanwhile,
  // it is not photographed again without the shutter.
  let last = null;
  // Where the outline has been since it stopped moving, and in how many frames.
  let anchor = null,
    seenAt = -Infinity,
    stepAt = -Infinity,
    refused = null;
  const longer = (key, now, on) => {
    if (!on) last[key] = null;
    else last[key] ??= now;
    return on && now - last[key] >= rules.gone;
  };
  // Nothing timed goes on counting while nobody was looking.
  function pause() {
    anchor = refused = null;
    seenAt = stepAt = -Infinity;
    if (last) last.goneAt = last.otherAt = null;
  }
  const isLast = (look) =>
    !!last?.look && alike(look, last.look) >= (last.left ? rules.returns : rules.stays);
  // True while the card in view must not be photographed again.
  function known(f) {
    if (!last) return false;
    if (!last.look) {
      // Photographed whole, without an outline. The first card found while the
      // picture is still much the same is that one.
      const other = alike(f.scene, last.scene) < rules.stays;
      if (longer("goneAt", f.time, other)) return false;
      if (f.found && !other) Object.assign(last, { look: f.found.look, corners: f.found.corners });
      return true;
    }
    if (!f.found) {
      if (longer("goneAt", f.time, alike(f.there, last.look) < rules.stays)) last.left = true;
      last.otherAt = null;
      return !last.left;
    }
    const same = isLast(f.found.look);
    if (same) {
      last.corners = f.found.corners;
      last.goneAt = null;
    }
    return !longer("otherAt", f.time, !same);
  }
  return {
    get last() {
      return last;
    },
    pause,
    isLast,
    // look and corners are null for a photo taken without an outline.
    taken({ look = null, corners = null, scene = null }) {
      last = { look, corners, scene, left: false, goneAt: null, otherAt: null };
      anchor = refused = null;
    },
    // The photo was not good enough, or not of what was judged.
    refuse(issue, time) {
      refused = { issue, time };
      anchor = null;
    },
    step(f, auto = true) {
      const { time, found } = f;
      if (time - stepAt > rules.gap) pause();
      stepAt = time;
      const same = known(f);
      if (!found) {
        if (time - seenAt > rules.blink) anchor = refused = null;
        else if (anchor && !same) return { say: "hold", shoot: false };
        if (same) return { say: "taken", shoot: false };
        return { say: f.light < rules.dark ? "dark" : "none", shoot: false };
      }
      // Frames without the card do not bridge the time it was not seen.
      if (time - seenAt > rules.gap) anchor = null;
      seenAt = time;
      if (
        !anchor ||
        moved(found.corners, anchor.corners) > rules.still ||
        alike(found.look, anchor.look) < rules.returns
      )
        anchor = { corners: found.corners, look: found.look, time, frames: 0 };
      anchor.frames++;
      if (same) return { say: last.left ? "again" : "taken", shoot: false };
      if (!whole(found, rules)) return { say: "edge", shoot: false };
      if (found.fill < rules.fill) return { say: "far", shoot: false };
      const steady = time - anchor.time >= rules.steady && anchor.frames >= rules.frames;
      if (!auto) return { say: "ready", shoot: false };
      if (refused) {
        // The reason stays on show until another photo has been tried.
        const wait = time - refused.time < rules.retry || !steady;
        return { say: refused.issue, shoot: !wait };
      }
      return { say: steady ? "busy" : "hold", shoot: steady };
    },
  };
}
