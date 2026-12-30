// The camera, for as long as the live scanner shows it and not a moment longer.
// Loaded with the page, so that the Android shell always finds
// window.stopVaultCamera. The stream is only ever held together with the <video>
// it plays in: the shell's own fallback looks for tracks there.
let stream = null,
  screen = null,
  shooter = null,
  // Raised by every start and stop. A stream that arrives for an older turn is
  // stopped at once and never shown.
  turn = 0,
  waiting = null;
const told = new Set();

export class CameraError extends Error {
  // reason   "stopped"   told to stop before it had started
  //          "refused"   permission refused, now or before
  //          "none"      no camera, or no way to reach one
  //          "failed"    in use elsewhere, or no picture came
  constructor(reason) {
    super("Camera: " + reason);
    this.name = "CameraError";
    this.reason = reason;
  }
}
const REASONS = {
  NotAllowedError: "refused",
  SecurityError: "refused",
  NotFoundError: "none",
  OverconstrainedError: "none",
};
const end = (s) =>
  s.getTracks().forEach((t) => {
    t.onended = null;
    t.stop();
  });

function release() {
  turn++;
  const s = stream,
    el = screen;
  stream = screen = shooter = null;
  if (s) end(s);
  if (el) el.srcObject = null;
  waiting?.();
  waiting = null;
}
// Safe at any time, any number of times. Whoever shows the camera is told.
export function stopCamera() {
  release();
  for (const fn of [...told])
    try {
      fn("stopped");
    } catch (e) {
      console.error(e);
    }
}
window.stopVaultCamera = () => {
  try {
    stopCamera();
  } catch (e) {
    console.error(e);
  }
};
document.addEventListener("visibilitychange", () => document.hidden && stopCamera());
window.addEventListener("pagehide", stopCamera);

// fn("stopped") when the camera was told to stop, fn("failed") when it ended by
// itself. Returns a function that stops listening.
export function onCamera(fn) {
  told.add(fn);
  return () => told.delete(fn);
}

const FIRST = 8000;
// Plays the rear camera in `el`, a muted <video> in the document. Resolves once
// there is a picture, or rejects with a CameraError and nothing running.
export async function startCamera(el) {
  release();
  const mine = turn;
  if (!navigator.mediaDevices?.getUserMedia) throw new CameraError("none");
  let s;
  try {
    s = await navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 1920 },
        height: { ideal: 1440 },
      },
    });
  } catch (e) {
    throw new CameraError(mine !== turn ? "stopped" : REASONS[e?.name] || "failed");
  }
  if (mine !== turn || document.hidden || !el.isConnected) {
    end(s);
    throw new CameraError("stopped");
  }
  stream = s;
  screen = el;
  el.srcObject = s;
  const [track] = s.getVideoTracks();
  track.onended = () => {
    if (stream !== s) return;
    release();
    for (const fn of [...told]) fn("failed");
  };
  el.play()?.catch(() => {});
  let timer, ready;
  await new Promise((ok) => {
    waiting = ready = ok;
    el.addEventListener("loadeddata", ok, { once: true });
    timer = setTimeout(ok, FIRST);
    if (el.readyState >= 2) ok();
  });
  clearTimeout(timer);
  el.removeEventListener("loadeddata", ready);
  if (mine !== turn) throw new CameraError("stopped");
  waiting = null;
  if (el.readyState < 2) {
    release();
    throw new CameraError("failed");
  }
  prepare(track, s);
}

// A full-resolution still where the browser offers one: most phone cameras give
// far more pixels that way than in the video.
const LARGEST = 4096;
async function prepare(track, s) {
  if (typeof ImageCapture !== "function") return;
  try {
    const capture = new ImageCapture(track),
      can = await capture.getPhotoCapabilities().catch(() => ({})),
      options = {};
    if (can.fillLightMode?.includes("off")) options.fillLightMode = "off";
    const { max: w } = can.imageWidth || {},
      { max: h } = can.imageHeight || {};
    // A 50-megapixel photo would take 200 MB to open.
    if (Math.max(w, h) > LARGEST) {
      const k = LARGEST / Math.max(w, h);
      options.imageWidth = Math.round(w * k);
      options.imageHeight = Math.round(h * k);
    }
    if (stream === s) shooter = { capture, options };
  } catch {}
}
// Resolves with a photo file, or null if there is none within a moment. After
// one failure the video frame is used for as long as this stream runs.
export async function takeStill(ms = 2500) {
  const mine = shooter;
  if (!mine) return null;
  let timer;
  try {
    return await Promise.race([
      mine.capture.takePhoto(mine.options),
      new Promise((_, no) => (timer = setTimeout(() => no(Error("slow")), ms))),
    ]);
  } catch {
    if (shooter === mine) shooter = null;
    return null;
  } finally {
    clearTimeout(timer);
  }
}
