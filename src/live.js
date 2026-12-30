// Decides when the live scanner takes a photo by itself, and what it tells the
// owner meanwhile. No camera and no page in here: it is given what was seen in
// each small frame and when, so all of it runs in Node.
import { alike } from "./detect.js";

// Times in milliseconds. Set with generated frames and PROVISIONAL until tried
// in the hand.
export const RULES = {
  // The outline must keep still this long: no corner further from where it was
  // than this share of the card's own size.
  steady: 500,
  still: 0.025,
  // Share of the frame the card must fill.
  fill: 0.24,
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
  stays: 0.42,
  returns: 0.45,
  // How long the card must have gone from its place, or been another one.
  gone: 500,
};

export const SAY = {
  start: "Starting the camera…",
  none: "No card found. The shutter still works",
  dark: "Too dark. Turn on a light",
  far: "Move closer",
  hold: "Hold steady",
  blur: "Blurred. Hold steady or move back a little",
  glare: "Glare on the card. Tilt it or move the light",
  small: "Move closer",
  ready: "Card found. Tap the shutter",
  busy: "Hold steady, taking the photo",
  taken: "Captured. Show the next card",
  again: "Same card as the last one. Tap the shutter to add another copy",
  full: "The tray is full. Save it for review to scan more",
  retake: "Line up the card, then tap the shutter",
};

const middle = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
export function moved(a, b) {
  const size = Math.max(middle(b[0], b[2]), middle(b[1], b[3])) || 1;
  // A card seen as lying on its side can change which corner comes first.
  return Math.min(...[0, 2].map((t) => Math.max(...b.map((p, k) => middle(p, a[(k + t) % 4]))))) / size;
}

// step() takes one frame:
//   time    when it was taken
//   found   { corners, fill, look } or null
//   light   lightOf() of the frame
//   scene   lookOf() of the whole frame
//   there   the look of the place where the last photographed card was
// and returns { say, shoot }: which line of SAY to show, and whether to take a
// photo now. taken() tells it what was photographed, by itself or by hand.
export function watcher(rules = RULES) {
  // The card photographed last: { look, corners, scene, left, goneAt }. While it
  // is there, or comes back, no photo is taken without the shutter.
  let last = null;
  // Where the outline has been since it stopped moving.
  let anchor = null,
    seenAt = -Infinity,
    refused = null;
  const longer = (key, now, on) => {
    if (!on) last[key] = null;
    else last[key] ??= now;
    return on && now - last[key] >= rules.gone;
  };
  // True while the card in view must not be photographed again.
  function known(f) {
    if (!last) return false;
    if (!last.look) {
      // Photographed whole, without an outline. The first card found while the
      // picture is still much the same is that one.
      if (longer("goneAt", f.time, alike(f.scene, last.scene) < rules.stays)) {
        last = null;
        return false;
      }
      if (f.found && !last.goneAt) Object.assign(last, { look: f.found.look, corners: f.found.corners });
      return true;
    }
    if (!f.found) {
      if (longer("goneAt", f.time, alike(f.there, last.look) < rules.stays)) last.left = true;
      last.otherAt = null;
      return !last.left;
    }
    const same = alike(f.found.look, last.look) >= (last.left ? rules.returns : rules.stays);
    if (same) {
      last.corners = f.found.corners;
      last.goneAt = null;
    }
    if (longer("otherAt", f.time, !same)) {
      last = null;
      return false;
    }
    return true;
  }
  return {
    get last() {
      return last;
    },
    // look and corners are null for a photo taken without an outline.
    taken({ look = null, corners = null, scene = null }) {
      last = { look, corners, scene, left: false, goneAt: null, otherAt: null };
      anchor = refused = null;
    },
    refuse(issue, time) {
      refused = { issue, time };
    },
    step(f, auto = true) {
      const { time, found } = f;
      const same = known(f);
      if (!found) {
        if (time - seenAt > rules.blink) anchor = refused = null;
        else if (anchor && !same) return { say: "hold", shoot: false };
        if (same) return { say: "taken", shoot: false };
        return { say: f.light < rules.dark ? "dark" : "none", shoot: false };
      }
      seenAt = time;
      if (
        !anchor ||
        moved(found.corners, anchor.corners) > rules.still ||
        alike(found.look, anchor.look) < rules.returns
      )
        anchor = { corners: found.corners, look: found.look, time };
      if (same) return { say: last.left ? "again" : "taken", shoot: false };
      if (found.fill < rules.fill) return { say: "far", shoot: false };
      const steady = time - anchor.time >= rules.steady;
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
