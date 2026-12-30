// The live scanner's heavy work: looking for a card in a small frame, and
// making the photos of a capture. Runs in live.worker.js.
import { FRAME, findCard, inverted, lightOf, lookOf, refine, sizeOf, warp } from "./detect.js";
import { STORED, measureImage } from "./quality.js";

// Longest side a frame is worked on at. A card that fills half of it still has
// the pixels it is stored with.
const WORK = 3000;
const THUMB = 360;
// Left around a straightened card, as a share of its size, so that a corner
// placed a little inside does not cut off the edge being judged.
const MARGIN = 0.012;

function drawn(img, longest) {
  const k = Math.min(1, longest / Math.max(img.width, img.height));
  const canvas = new OffscreenCanvas(
    Math.max(1, Math.round(img.width * k)),
    Math.max(1, Math.round(img.height * k)),
  );
  const g = canvas.getContext("2d", { willReadFrequently: true });
  g.imageSmoothingQuality = "high";
  g.drawImage(img, 0, 0, canvas.width, canvas.height);
  return canvas;
}
const pixels = (canvas) =>
  canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
const jpeg = (canvas, quality) => canvas.convertToBlob({ type: "image/jpeg", quality });
// Encoding a canvas leaves out everything the camera wrote into the file.
async function photo(canvas) {
  const stored = drawn(canvas, STORED);
  return {
    blob: await jpeg(stored, 0.84),
    thumb: await jpeg(drawn(stored, THUMB), 0.78),
    issues: measureImage(stored).issues,
    width: stored.width,
    height: stored.height,
  };
}

// Corners travel as shares of the frame, so they fit a copy of any size.
const share = (corners, { width, height }) =>
  corners.map(([x, y]) => [(x + 0.5) / width, (y + 0.5) / height]);
const place = (corners, { width, height }) =>
  corners.map(([x, y]) => [x * width - 0.5, y * height - 0.5]);

const work = {
  // was: where the last photographed card was.
  look({ image, was }) {
    const begin = performance.now(),
      found = findCard(image);
    return {
      found: found && {
        corners: share(found.corners, image),
        fill: found.fill,
        cut: found.cut,
        look: lookOf(image, found.corners),
      },
      light: lightOf(image),
      scene: lookOf(image),
      there: was && lookOf(image, place(was, image)),
      ms: performance.now() - begin,
    };
  },
  // img: an ImageBitmap of a video frame, or a photo file. like: the look of the
  // card it should show, which decides which way up it goes.
  async develop({ img, like }) {
    const own = img instanceof Blob ? await createImageBitmap(img) : null;
    try {
      const whole = drawn(own || img, WORK),
        image = pixels(drawn(whole, FRAME)),
        found = findCard(image);
      const out = {
        frame: await photo(whole),
        card: null,
        corners: null,
        look: null,
        scene: lookOf(image),
      };
      if (!found) return out;
      if (like && inverted(like, lookOf(image, found.corners)))
        found.corners = [2, 3, 0, 1].map((k) => found.corners[k]);
      const full = pixels(whole),
        k = whole.width / image.width,
        corners = refine(full, place(share(found.corners, image), full), 1.5 * k);
      const begin = performance.now();
      const size = sizeOf(corners, Math.floor(STORED * (1 - 2 * MARGIN)));
      for (const side of ["width", "height"]) size[side] = Math.round(size[side] / (1 - 2 * MARGIN));
      const flat = warp(full, corners, size, MARGIN);
      const canvas = new OffscreenCanvas(size.width, size.height);
      canvas
        .getContext("2d", { willReadFrequently: true })
        .putImageData(new ImageData(flat.data, size.width, size.height), 0, 0);
      const ms = performance.now() - begin;
      return {
        ...out,
        card: await photo(canvas),
        corners: share(corners, full),
        cut: found.cut,
        look: lookOf(image, found.corners),
        ms,
      };
    } finally {
      own?.close();
    }
  },
};
export const handle = (message) => work[message.type](message);
