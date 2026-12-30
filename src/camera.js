// The camera, for as long as the live scanner shows it and not a moment longer.
// Loaded with the page, so that the Android shell always finds
// window.stopVaultCamera and window.resumeVaultCamera. The stream is only ever
// held together with the <video> it plays in: the shell's own fallback looks for
// tracks there.
let stream = null,
  screen = null,
  // Raised by every start and stop. A stream that arrives for an older turn is
  // stopped at once and never shown.
  turn = 0,
  waiting = null,
  // The request not answered yet, if any: resolves once it has been, and a stream
  // nobody wants any more has been stopped. There is never more than one.
  outstanding = null,
  // Between the shell's resume and its next stop.
  inUse = false;
const told = new Set(),
  back = new Set();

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
  stream = screen = null;
  if (s) end(s);
  if (el) el.srcObject = null;
  waiting?.();
  waiting = null;
}
// Safe at any time, any number of times. Whoever shows the camera is told.
export function stopCamera() {
  const allowed = !!stream;
  release();
  for (const fn of [...told])
    try {
      fn("stopped", allowed);
    } catch (e) {
      console.error(e);
    }
}
window.stopVaultCamera = () => {
  inUse = false;
  try {
    stopCamera();
  } catch (e) {
    console.error(e);
  }
};
// The shell calls this whenever the app is on screen, unlocked and resumed, also
// after the owner was in a file picker. It holds until the shell says stop: after
// a real stop it comes a moment before the page itself becomes visible. Only an
// open scanner listens, and it goes on only if its camera was stopped from outside.
export const appInUse = () => inUse;
window.resumeVaultCamera = () => {
  inUse = true;
  for (const fn of [...back])
    try {
      fn();
    } catch (e) {
      console.error(e);
    }
};
export function onResume(fn) {
  back.add(fn);
  return () => back.delete(fn);
}
document.addEventListener("visibilitychange", () => document.hidden && stopCamera());
window.addEventListener("pagehide", stopCamera);

// fn("stopped", allowed) when the camera was told to stop: allowed if there was a
// stream already, and not only a request for one; fn("failed") when it ended by
// itself. Returns a function that stops listening.
export function onCamera(fn) {
  told.add(fn);
  return () => told.delete(fn);
}

const FIRST = 8000;
// Plays the rear camera in `el`, a muted <video> in the document. Rejects with a
// CameraError and nothing running, or resolves once there is a picture, with
// this session:
//   running()   whether it still is
//   still()     see below. Only ever asks this session's own camera
export async function startCamera(el) {
  release();
  const mine = turn;
  if (!navigator.mediaDevices?.getUserMedia) throw new CameraError("none");
  while (outstanding) await outstanding;
  const unwanted = () => mine !== turn || document.hidden || !el.isConnected;
  if (unwanted()) throw new CameraError("stopped");
  let s, answered;
  outstanding = new Promise((ok) => (answered = ok));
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
  } finally {
    if (s && unwanted()) {
      end(s);
      s = null;
    }
    outstanding = null;
    answered();
  }
  if (!s) throw new CameraError("stopped");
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
  let shooter = null,
    asking = false;
  prepare(track).then((found) => (shooter = found));
  const running = () => stream === s;
  return {
    running,
    // Whether still() is worth asking for.
    sharper: () => !!shooter && !asking && running(),
    // Resolves with a photo file, or null if there is none within a moment.
    // After one failure the video frame is used for the rest of the session.
    async still(ms = 2500) {
      const mine = shooter;
      if (!mine || asking || !running()) return null;
      let timer;
      asking = true;
      try {
        const file = await Promise.race([
          mine.capture.takePhoto(mine.options),
          new Promise((_, no) => (timer = setTimeout(() => no(Error("slow")), ms))),
        ]);
        return running() ? file : null;
      } catch {
        shooter = null;
        return null;
      } finally {
        clearTimeout(timer);
        asking = false;
      }
    },
  };
}

// A full-resolution still where the browser offers one: most phone cameras give
// far more pixels that way than in the video.
const LARGEST = 4096;
async function prepare(track) {
  if (typeof ImageCapture !== "function") return null;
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
    return { capture, options };
  } catch {
    return null;
  }
}
