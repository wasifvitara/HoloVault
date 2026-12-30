// The live scanner: camera preview, the outline of the card it has found, the
// shutter, and the tray of what has been captured. What it decides is in
// live.js, the pictures are made in livework.js by the worker that bench.js
// keeps, the camera is in camera.js.
import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import {
  Camera,
  CameraOff,
  Check,
  Crop,
  Images,
  Maximize,
  RotateCcw,
  RotateCwSquare,
  ScanLine,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { ISSUES, STORED } from "./quality";
import { FRAME } from "./detect";
import { RULES, SAY, improves, mismatch, watcher } from "./live";
import { bench } from "./bench";
import { onCamera, onResume, startCamera } from "./camera";
import { encode } from "./media";
import {
  MAX_CAPTURES,
  addCapture,
  captureBlob,
  clearTray,
  improveCapture,
  listCaptures,
  removeCapture,
  retakeCapture,
  saveTray,
  turnCapture,
  turned,
  usePhotoOf,
} from "./tray";
import { Flag } from "./ScanParts";
import { post, hasPort } from "./native";
import "./live.css";

const newWorker = () =>
  new Worker(new URL("./live.worker.js", import.meta.url), { type: "module" });

// ---- What outlives a closed scanner ---------------------------------------
// Captures still being made or stored. A scanner opened meanwhile waits for them
// before it captures anything by itself.
const unfinished = new Set();
// A finished photo the database would not take: { shot, target }. It is kept
// here, over closing the scanner, until the owner stores or discards it.
let unkept = null;

// With no worker a photo is only made smaller: no outline, no checks.
async function plain(img) {
  const k = Math.min(1, STORED / Math.max(img.width, img.height));
  const draw = (scale) => {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.width * scale));
    canvas.height = Math.max(1, Math.round(img.height * scale));
    canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
    return canvas;
  };
  return {
    frame: {
      blob: await encode(draw(k), 0.84),
      thumb: await encode(draw(Math.min(k, 360 / Math.max(img.width, img.height))), 0.78),
      issues: [],
    },
    card: null,
    corners: null,
    look: null,
    scene: null,
  };
}

// ---- What was answered about the camera -----------------------------------
// "ok" once it has run, "refused" after a refusal: the scanner then waits for a
// tap instead of asking again on every visit.
const KEY = "liveCamera";
const answer = (value) => {
  try {
    if (value) localStorage.setItem(KEY, value);
    return localStorage.getItem(KEY);
  } catch {
    return null;
  }
};
// A short tap the owner can feel without looking at the screen. In the app the
// shell gives it, which needs no vibration permission; elsewhere the browser's.
const buzz = () => {
  try {
    if (hasPort()) post("haptic");
    else navigator.vibrate?.(35);
  } catch {}
};

const count = (n) => n + (n === 1 ? " capture" : " captures");

// The way in, on the Scan sheet.
export function LiveEntry({ open, disabled }) {
  const tray = useLiveQuery(() => listCaptures().then((a) => a.length)) || 0;
  return (
    <div className="liveEntry">
      <button className="primary wide" disabled={disabled} onClick={open}>
        <ScanLine />
        {tray ? "Continue live scan" : "Live scan"}
      </button>
      <small>
        {tray
          ? count(tray) + " waiting on this phone. Backups do not include them until you save them."
          : "Point the camera at one card after another."}
      </small>
    </div>
  );
}

// Object URLs for the tray's small pictures, released as captures go or change.
function useThumbs(tray) {
  const held = useRef(new Map());
  const [, redraw] = useState(0);
  useEffect(() => {
    const now = new Set();
    for (const r of tray) {
      const key = r.id + r.stamp;
      now.add(key);
      if (!held.current.has(key)) held.current.set(key, URL.createObjectURL(r.thumbs[r.use]));
    }
    for (const [key, url] of held.current)
      if (!now.has(key)) {
        URL.revokeObjectURL(url);
        held.current.delete(key);
      }
    redraw((n) => n + 1);
  }, [tray]);
  useEffect(
    () => () => {
      held.current.forEach((url) => URL.revokeObjectURL(url));
      held.current.clear();
    },
    [],
  );
  return (r) => held.current.get(r.id + r.stamp);
}

// One capture up close, over the preview.
function Capture({ row, at, close, remove, retake, say, busy }) {
  const [url, show] = useState("");
  const panel = useRef(null);
  useEffect(() => {
    let made = "",
      live = true;
    captureBlob(row.id, row.use)
      .then((blob) => blob && turned(blob, row.turn?.[row.use]))
      .then((blob) => {
        if (!live || !blob) return;
        made = URL.createObjectURL(blob);
        show(made);
      })
      .catch(() => {});
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [row.id, row.stamp]);
  useEffect(() => panel.current?.focus({ preventScroll: true }), [row.id]);
  const issue = row.issues[row.use][0];
  const change = (work) => work.catch(() => say("Could not keep this change. Check device space."));
  return (
    <div className="liveOne" role="group" aria-label={"Capture " + at} tabIndex={-1} ref={panel}>
      <div className="liveOneHead">
        <h3>Capture {at}</h3>
        <button aria-label="Back to the camera" onClick={close}>
          <X />
        </button>
      </div>
      <div className="liveOnePhoto">
        {url && <img src={url} alt={"Capture " + at + (row.use === "card" ? ", straightened" : ", whole photo")} />}
      </div>
      {issue && <p className="liveWarn">{"This photo " + ISSUES[issue][1] + "."}</p>}
      <div className="liveOneButtons">
        <button className="soft" disabled={busy} onClick={retake}>
          <RotateCcw />
          Retake
        </button>
        <button
          className="soft"
          aria-label="Turn a quarter turn"
          disabled={busy}
          onClick={() => change(turnCapture(row.id))}
        >
          <RotateCwSquare />
          Turn
        </button>
        {row.thumbs.card &&
          (row.use === "card" ? (
            <button className="soft" disabled={busy} onClick={() => change(usePhotoOf(row.id, "frame"))}>
              <Maximize />
              Use whole photo
            </button>
          ) : (
            <button className="soft" disabled={busy} onClick={() => change(usePhotoOf(row.id, "card"))}>
              <Crop />
              Use straightened
            </button>
          ))}
        <button className="soft" disabled={busy} onClick={() => change(remove())}>
          <Trash2 />
          Remove
        </button>
      </div>
    </div>
  );
}

const TROUBLE = {
  refused: [
    "Camera access is off for HoloVault",
    "Allow it when Android asks. If Android no longer asks, turn on Camera for HoloVault in Android's app settings, under Permissions. Taking photos with Android's own camera from here needs the same permission. Choosing photos you already have still works.",
  ],
  none: [
    "No camera found",
    "This device has no camera HoloVault can use. You can still choose photos you already have, or enter items by hand.",
  ],
  failed: [
    "The camera did not start",
    "Another app may be using it. Close that app and try again. Choosing photos still works.",
  ],
  stopped: ["Camera paused", "It did not start. Tap to start it."],
  paused: ["Camera paused", "It is off while HoloVault is locked or out of view."],
};
// Lines shown as something to put right, with a sign beside the words.
const AMBER = new Set(["dark", "far", "edge", "blur", "glare", "small", "full", "manual"]);
const EVERY = 125;

export function LiveScan({ say, go, blank, back, closing }) {
  const stored = useLiveQuery(listCaptures);
  const last = useRef([]);
  if (stored) last.current = stored;
  const tray = last.current,
    full = tray.length >= MAX_CAPTURES;
  const thumb = useThumbs(tray);
  // intro, starting, stopped, on, paused, refused, none or failed
  const [cam, showCam] = useState(() =>
      ({ ok: "starting", refused: "refused" })[answer()] || "intro",
    ),
    [auto, setAuto] = useState(true),
    [line, setLine] = useState("start"),
    [outline, setOutline] = useState(null),
    [frame, setFrame] = useState([3, 4]),
    [chosen, choose] = useState(null),
    [retaking, setRetaking] = useState(null),
    // "new" or "again" while a photo is being made
    [taking, setTaking] = useState(""),
    [ready, setReady] = useState(false),
    [manual, setManual] = useState(false),
    [stuck, setStuck] = useState(null),
    [saving, setSaving] = useState(false),
    [done, setDone] = useState(null);
  const video = useRef(null),
    strip = useRef(null),
    watch = useRef(null),
    work = useRef(null),
    session = useRef(null),
    // The capture being made: { sure }, sure once the shutter was tapped.
    job = useRef(null),
    live = useRef(true);
  watch.current ||= watcher();
  // What the loop and a capture in progress need as it is now, not as it was
  // when they started.
  const now = useRef({});
  // Known at once and not only after the next render: the page can be hidden and
  // shown again faster than that.
  const phase = useRef(cam);
  const setCam = (next) => {
    phase.current = next;
    showCam(next);
  };
  now.current = { auto, chosen, retaking, saving, closing, full, tray, stuck };

  useEffect(() => {
    live.current = true;
    const mine = (work.current = bench(newWorker, { onGone: () => live.current && setManual(true) }));
    return () => {
      live.current = false;
      // A capture on its way is still finished and stored.
      Promise.resolve(job.current?.over).finally(() => mine.close());
    };
  }, []);
  // Captures of a scanner closed a moment ago come first. Then the card captured
  // last is known, also after a restart, so that one still lying under the camera
  // is not captured twice.
  useEffect(() => {
    let open = true;
    (async () => {
      while (unfinished.size) await Promise.allSettled([...unfinished]);
      const latest = (await listCaptures()).reduce((a, r) => (!a || r.taken > a.taken ? r : a), null);
      if (!open) return;
      if (unkept) watch.current.taken(unkept.shot);
      else if (latest && !watch.current.last) watch.current.taken(latest);
    })()
      .catch(() => open && setAuto(false))
      .finally(() => {
        if (!open) return;
        setStuck(unkept);
        setReady(true);
      });
    return () => {
      open = false;
    };
  }, []);

  // ---- The camera ----
  const tries = useRef(0);
  // tapped: the owner asked for it. Only then can a refusal be the owner's own;
  // a start by itself can be refused because the app is locked.
  const start = async (tapped = true) => {
    const mine = ++tries.current;
    setCam("starting");
    setLine("start");
    try {
      session.current = await startCamera(video.current);
      answer("ok");
      setFrame([video.current.videoWidth || 3, video.current.videoHeight || 4]);
      setCam("on");
    } catch (e) {
      // Overtaken by a newer start, which speaks for itself.
      if (mine !== tries.current) return;
      const reason = e?.reason || "failed";
      // Told to stop: the listener below has already said so.
      if (reason === "stopped" && phase.current !== "starting") return;
      if (reason === "stopped" || !tapped) return setCam("stopped");
      if (reason === "refused") answer("refused");
      setCam(reason);
    }
  };
  // Only a camera that was paused starts by itself. If that fails it is left to
  // the owner.
  const resume = () => {
    if (live.current && phase.current === "paused" && !document.hidden && !now.current.closing)
      start(false);
  };
  useLayoutEffect(() => {
    // A request cut short may have been Android's question, or a refusal, so it is
    // not repeated without a tap. In the app, once the camera has been allowed,
    // there is no question to repeat.
    const off = onCamera((why, allowed) => {
      const starting = phase.current === "starting";
      if (!starting && phase.current !== "on") return;
      if (why === "failed") return setCam("failed");
      const known = !starting || allowed || (hasPort() && answer() === "ok");
      setCam(known ? "paused" : "stopped");
    });
    // In the app the page can be visible under the lock cover, so the shell says
    // when to go on. In a browser, being visible again is all there is.
    const seen = () => !hasPort() && resume();
    const stopResume = onResume(resume);
    document.addEventListener("visibilitychange", seen);
    if (phase.current === "starting") {
      if (document.hidden) setCam("stopped");
      else start();
    }
    return () => {
      off();
      stopResume();
      document.removeEventListener("visibilitychange", seen);
      window.stopVaultCamera();
    };
  }, []);
  // The sheet takes a moment to slide away. The camera does not wait for it.
  useLayoutEffect(() => {
    if (closing) window.stopVaultCamera();
  }, [closing]);

  // ---- Watching ----
  useEffect(() => {
    if (cam !== "on" || !ready || manual) return;
    // However long nobody was looking, it does not count as holding still.
    watch.current.pause();
    let stop = false,
      timer,
      shown = "",
      seenAt = 0;
    const canvas = document.createElement("canvas"),
      g = canvas.getContext("2d", { willReadFrequently: true });
    // One small frame at a time: the next is drawn only once this one is done,
    // so nothing ever queues up behind a slow one.
    const tick = async () => {
      const begin = performance.now(),
        el = video.current,
        { chosen, saving, closing, stuck } = now.current;
      try {
        if (el?.videoWidth && !job.current && !chosen && !saving && !closing && !stuck) {
          const k = FRAME / Math.max(el.videoWidth, el.videoHeight);
          const w = Math.max(1, Math.round(el.videoWidth * k)),
            h = Math.max(1, Math.round(el.videoHeight * k));
          if (canvas.width !== w || canvas.height !== h) [canvas.width, canvas.height] = [w, h];
          setFrame((was) =>
            was[0] === el.videoWidth && was[1] === el.videoHeight ? was : [el.videoWidth, el.videoHeight],
          );
          g.drawImage(el, 0, 0, w, h);
          const { data } = g.getImageData(0, 0, w, h);
          const seen = await work.current.look(
            { image: { data, width: w, height: h }, was: watch.current.last?.corners },
            [data.buffer],
          );
          if (stop) return;
          if (seen) el.dataset.ms = seen.ms.toFixed(1);
          const { auto, retaking, full, chosen, saving } = now.current;
          if (seen && !job.current && !chosen && !saving) {
            const alone = auto && !retaking && !full;
            const { say: next, shoot: take } = watch.current.step({ time: begin, ...seen }, alone);
            if (seen.found) {
              seenAt = begin;
              setOutline(seen.found.corners);
            } else if (begin - seenAt > RULES.blink) setOutline(null);
            const text = full && !retaking ? "full" : retaking && next !== "dark" ? "retake" : next;
            // Twice in a row, so that one odd frame does not flash up.
            if (text === shown || take) setLine(text);
            shown = text;
            if (take) shoot(false, seen.found);
          }
        }
      } catch (e) {
        // One frame that could not be looked at. The next may be.
        if (!stop) console.error("Frame not analysed", e?.name || e);
      }
      if (!stop) timer = setTimeout(tick, Math.max(40, EVERY - (performance.now() - begin)));
    };
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
      setOutline(null);
    };
  }, [cam, ready, manual]);

  // ---- Capturing ----
  // judged: the card in the frame that was good enough, for a photo by itself.
  function shoot(sure, judged = null) {
    if (job.current) {
      // A tap while it is taking one by itself means: keep that one.
      if (sure) job.current.sure = true;
      return;
    }
    const { retaking, full, saving, closing, chosen, stuck } = now.current;
    if (phase.current !== "on" || saving || closing || chosen || stuck || (full && !retaking)) return;
    const mine = (job.current = { sure });
    // From here on a retake can no longer be cancelled.
    setTaking(retaking ? "again" : "new");
    if (sure) setLine("busy");
    const over = (mine.over = capture(mine, retaking, judged)
      .catch((e) => {
        console.error("Capture failed", e?.name || e);
        // Not over and over by itself.
        if (live.current) setAuto(false);
        say("Could not take this photo. Try the shutter again.");
      })
      .finally(() => {
        unfinished.delete(over);
        job.current = null;
        if (live.current) setTaking("");
      }));
    unfinished.add(over);
  }
  // The photos made from a frame. A photo by hand is tried twice, and is then kept
  // as it is; one by itself is simply tried again later.
  async function develop(mine, img, like) {
    for (let tries = 0; ; tries++)
      try {
        return await work.current.develop({ img, like });
      } catch (e) {
        console.error("Photo not worked on", e?.name || e);
        if (!mine.sure) return null;
        if (tries) return plain(img);
      }
  }
  const put = (shot, target) => (target ? retakeCapture(target, shot) : addCapture(shot));
  async function capture(mine, target, judged) {
    const begin = performance.now(),
      watching = watch.current,
      // This camera session and no later one.
      from = session.current;
    const img = await createImageBitmap(video.current);
    let shot;
    try {
      shot = await develop(mine, img, judged?.look);
    } finally {
      img.close();
    }
    if (!mine.sure) {
      const here = live.current && !now.current.closing && from.running();
      const issue = !here || watching.isLast(shot?.look) ? "hold" : mismatch(judged, shot);
      if (issue) return watching.refuse(issue, performance.now());
    }
    // Stored before anything else is tried with it.
    let stored;
    try {
      stored = await put(shot, target).catch(() => put(shot, target));
    } catch (e) {
      unkept = { shot, target, full: e?.name === "TrayFullError" };
      watching.taken(shot);
      if (live.current) setStuck(unkept);
      return;
    }
    watching.taken(shot);
    if (live.current) {
      buzz();
      announce(stored.at, target);
      if (video.current) video.current.dataset.took = Math.round(performance.now() - begin);
    }
    // A still has more pixels, but is taken a moment later and may be framed
    // differently: it is used only if it surely shows the same card, no worse.
    if (!shot.card || shot.card.height >= 1400 || !from.sharper()) return;
    if (live.current) setLine("better");
    const file = await from.still();
    const better =
      file && (await work.current.develop({ img: file, like: shot.look }).catch(() => null));
    if (improves(shot, better)) {
      const { look, corners, scene } = shot;
      // The first photo stays if this one cannot be stored.
      await improveCapture(stored, { ...better, look, corners, scene }).catch(() => {});
    }
    if (live.current) setLine("taken");
  }
  function announce(at, again) {
    setLine("taken");
    setRetaking(null);
    setDone({ at, text: (again ? "Replaced " : "Captured ") + at, key: performance.now() });
  }
  // A photo the database would not take the first time.
  async function keep() {
    const { shot, target } = unkept;
    setSaving(true);
    try {
      const { at } = await put(shot, target);
      unkept = null;
      if (live.current) {
        setStuck(null);
        announce(at, target);
      }
    } catch (e) {
      say(e?.name === "TrayFullError" ? SAY.full : "Still not stored. Check device space.");
    }
    if (live.current) setSaving(false);
  }
  useEffect(() => {
    if (!done) return;
    if (done.at) strip.current?.children[done.at - 1]?.scrollIntoView({ block: "nearest", inline: "nearest" });
    const timer = setTimeout(() => setDone(null), 1600);
    return () => clearTimeout(timer);
  }, [done]);

  async function save() {
    if (job.current || saving) return;
    now.current.saving = true;
    setSaving(true);
    try {
      // The list is newest first, so Card 1 gets the latest time.
      const time = Date.now();
      const { saved, why } = await saveTray(now.current.tray, (i) => ({
        ...blank(),
        name: "Card " + (i + 1),
        created: time - i,
        auth: "Needs review",
      }));
      // Still marked as saving while the sheet closes.
      if (saved) return go("Collection", "Review");
      say(
        why === "gone"
          ? "These captures were already saved or discarded"
          : "The tray changed while saving, so nothing was saved. Save it again.",
      );
    } catch (e) {
      say(
        e?.capture
          ? "Capture " + e.capture + " cannot be read. Remove or retake it, then save again."
          : "Could not save. Your captures are still here.",
      );
    }
    if (live.current) setSaving(false);
  }

  const open = tray.findIndex((r) => r.id === chosen),
    again = tray.findIndex((r) => r.id === retaking);
  useEffect(() => {
    if (chosen && open < 0) choose(null);
    if (retaking && again < 0) setRetaking(null);
  }, [open, again, chosen, retaking]);
  // Where the keyboard and the screen reader go once a capture closes: the first
  // of these that is there and can be used.
  const aim = useRef(null);
  useEffect(() => {
    if (!aim.current) return;
    const sheet = video.current.closest(".sheet");
    const to = [aim.current, ".liveShutter", ".liveAuto", ".heading button"]
      .map((q) => sheet.querySelector(q))
      .find((el) => el && !el.disabled);
    aim.current = null;
    to?.focus({ preventScroll: true });
  });
  const leave = (to) => {
    aim.current = to;
    choose(null);
  };
  const trouble = TROUBLE[cam],
    shown = manual ? "manual" : ready ? line : "wait",
    told =
      again >= 0 && (manual || shown === "retake")
        ? "Retaking capture " + (again + 1) + ". " + SAY.retake
        : SAY[shown],
    amber = AMBER.has(shown),
    quiet = cam === "paused" || cam === "stopped",
    [w, h] = frame;
  return (
    <>
      {/* One line for screen readers that is always here, so changes are read. */}
      <p className="liveSpoken" role="status">
        {done
          ? done.text
          : trouble
            ? trouble[0] + "."
            : cam === "starting"
              ? SAY.start
              : cam === "on"
                ? told
                : "The camera is off."}
      </p>
      <div className="liveView" role="group" aria-label="Camera">
        {/* Always in the page: the Android shell finds the camera's tracks here. */}
        <video ref={video} muted playsInline aria-hidden="true" className={cam === "on" ? "" : "off"} />
        {cam === "on" && outline && (
          <svg className="liveOutline" viewBox={"0 0 " + w + " " + h} aria-hidden="true">
            <polygon
              className={amber ? "amber" : ""}
              points={outline.map(([x, y]) => (x * w).toFixed(1) + "," + (y * h).toFixed(1)).join(" ")}
            />
          </svg>
        )}
        {cam === "on" && (
          <p className={"liveLine" + (amber ? " amber" : "")}>
            {amber && <TriangleAlert aria-hidden="true" />}
            {shown === "taken" && <Check aria-hidden="true" />}
            {told}
          </p>
        )}
        {done && (
          <p className="liveDone" key={done.key}>
            <Check aria-hidden="true" />
            {done.text}
          </p>
        )}
        {cam === "starting" && (
          <p className="liveLine">
            {SAY.start}
          </p>
        )}
        {cam === "intro" && (
          <div className="liveCard">
            <Camera aria-hidden="true" />
            <p>
              The camera finds and photographs your cards. The pictures are processed on this phone
              and not sent anywhere.
            </p>
            <button className="primary" onClick={() => start()}>
              Turn on the camera
            </button>
          </div>
        )}
        {trouble && (
          <div className="liveCard">
            <CameraOff aria-hidden="true" />
            <h3>{trouble[0]}</h3>
            <p>{trouble[1]}</p>
            <button className="primary" onClick={() => start()}>
              {quiet ? "Start the camera" : "Try again"}
            </button>
            {!quiet && (
              <button className="soft" onClick={back}>
                <Images />
                Add photos another way
              </button>
            )}
          </div>
        )}
        {open >= 0 && (
          <Capture
            row={tray[open]}
            at={open + 1}
            say={say}
            busy={saving || !!taking}
            close={() => leave(".liveTray li:nth-child(" + (open + 1) + ") button")}
            remove={() => {
              leave(".liveShutter");
              return removeCapture(chosen).then(() =>
                setDone({ text: "Removed " + (open + 1), key: performance.now() }),
              );
            }}
            retake={() => {
              setRetaking(chosen);
              leave(".liveShutter");
            }}
          />
        )}
        {stuck && open < 0 && (
          <div className="liveCard solid" role="alert">
            <TriangleAlert aria-hidden="true" />
            <h3>The last photo is not stored yet</h3>
            <p>
              {stuck.full
                ? "The tray is full. Remove a capture or save the tray, then try again."
                : "The phone may be out of space. Free some, then try again. The photo is lost if the app closes first."}
            </p>
            <button className="primary" disabled={saving} onClick={keep}>
              Store the photo
            </button>
            <button
              className="soft"
              disabled={saving}
              onClick={() => {
                unkept = null;
                setStuck(null);
              }}
            >
              Discard it
            </button>
          </div>
        )}
      </div>
      <div className="liveTray">
        {tray.length ? (
          <ol ref={strip} aria-label="Captured so far">
            {tray.map((r, i) => {
              const issues = r.issues[r.use];
              return (
                <li key={r.id}>
                  <button
                    aria-label={
                      "Capture " + (i + 1) + (issues[0] ? ", " + ISSUES[issues[0]][0].toLowerCase() : "")
                    }
                    aria-pressed={r.id === chosen || r.id === retaking}
                    disabled={saving || taking === "again"}
                    onClick={() => {
                      setRetaking(null);
                      choose(r.id === chosen ? null : r.id);
                    }}
                  >
                    {thumb(r) ? <img src={thumb(r)} alt="" /> : <s />}
                    <b>{i + 1}</b>
                    <Flag issues={issues} />
                  </button>
                </li>
              );
            })}
          </ol>
        ) : (
          <p>Captures appear here and stay on this phone until you save them.</p>
        )}
      </div>
      <div className="liveBar">
        <button
          className="soft liveAuto"
          role="switch"
          aria-checked={auto && !manual}
          aria-label="Auto capture"
          disabled={manual}
          onClick={() => setAuto(!auto)}
        >
          <span>Auto</span>
          <b>{auto && !manual ? "On" : "Off"}</b>
        </button>
        <button
          className="liveShutter"
          aria-label={again >= 0 ? "Retake capture " + (again + 1) : "Take photo"}
          disabled={cam !== "on" || saving || !!chosen || !!stuck || (full && !retaking)}
          onClick={() => shoot(true)}
        >
          <i className={taking ? "busy" : ""} />
        </button>
        {again >= 0 ? (
          <button className="soft" disabled={!!taking} onClick={() => setRetaking(null)}>
            Cancel retake
          </button>
        ) : (
          <button className="primary" disabled={!tray.length || !ready || !!taking || saving} onClick={save}>
            {saving ? "Saving…" : "Save " + tray.length + " for review"}
          </button>
        )}
      </div>
      <div className="liveFoot">
        <small>
          {tray.length} of {MAX_CAPTURES} captures. Backups do not include them until you save them.
        </small>
        {tray.length > 0 && (
          <button
            disabled={saving || !!taking || !ready}
            onClick={() => {
              if (!confirm("Discard " + count(tray.length) + "? The photos will be deleted.")) return;
              choose(null);
              setRetaking(null);
              clearTray().catch(() => say("Could not discard the captures"));
            }}
          >
            Discard all
          </button>
        )}
      </div>
    </>
  );
}
