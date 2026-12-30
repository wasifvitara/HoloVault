// The live scanner: camera preview, the outline of the card it has found, the
// shutter, and the tray of what has been captured. What it decides is in
// live.js, the pictures are made in livework.js, the camera is in camera.js.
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
  ScanLine,
  Trash2,
  TriangleAlert,
  X,
} from "lucide-react";
import { ISSUES } from "./quality";
import { FRAME, alike } from "./detect";
import { RULES, SAY, watcher } from "./live";
import { handle, place } from "./livework";
import { onCamera, startCamera, takeStill } from "./camera";
import {
  MAX_CAPTURES,
  addCapture,
  captureBlob,
  clearTray,
  listCaptures,
  removeCapture,
  retakeCapture,
  saveTray,
  usePhotoOf,
} from "./tray";
import { Flag } from "./ScanParts";
import { post, hasPort } from "./native";
import "./live.css";

// ---- Work off the page ----------------------------------------------------
// One worker per open scanner. If it cannot start, the page does the work.
const PATIENCE = 20000;
function helper() {
  const open = new Map();
  let worker = null,
    n = 0,
    up;
  const down = () => {
    worker?.terminate();
    worker = null;
    up = Promise.resolve();
    for (const { no } of open.values()) no(Error("Worker stopped"));
    open.clear();
  };
  const send = (message, transfer, ms) =>
    new Promise((ok, no) => {
      const id = ++n,
        timer = setTimeout(down, ms);
      const over = (fn) => (v) => {
        clearTimeout(timer);
        open.delete(id);
        fn(v);
      };
      open.set(id, { ok: over(ok), no: over(no) });
      worker.postMessage({ ...message, id }, transfer);
    });
  try {
    worker = new Worker(new URL("./live.worker.js", import.meta.url), { type: "module" });
    worker.onerror = down;
    worker.onmessage = ({ data }) => {
      const asked = open.get(data.id);
      if (data.error) asked?.no(Error(data.error));
      else asked?.ok(data.result);
    };
    up = send({ type: "hello" }, [], 5000).catch(() => {});
  } catch {
    up = Promise.resolve();
  }
  return {
    async ask(message, transfer = []) {
      await up;
      return worker ? send(message, transfer, PATIENCE) : handle(message);
    },
    quit: down,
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
function Capture({ row, at, close, retake, removed, say, busy }) {
  const [url, show] = useState("");
  const panel = useRef(null);
  useEffect(() => {
    let made = "",
      live = true;
    captureBlob(row.id, row.use)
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
        <button
          className="soft"
          disabled={busy}
          onClick={() => {
            close();
            change(removeCapture(row.id).then(removed));
          }}
        >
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
  paused: ["Camera paused", "It is off while HoloVault is locked or out of view."],
};
// Lines shown as something to put right, with a sign beside the words.
const AMBER = new Set(["dark", "far", "blur", "glare", "small", "full"]);
const EVERY = 125;

export function LiveScan({ say, go, blank, back, closing }) {
  const stored = useLiveQuery(listCaptures);
  const last = useRef([]);
  if (stored) last.current = stored;
  const tray = last.current,
    full = tray.length >= MAX_CAPTURES;
  const thumb = useThumbs(tray);
  // intro, starting, on, paused, refused, none or failed
  const [cam, showCam] = useState(() =>
      ({ ok: "starting", refused: "refused" })[answer()] || "intro",
    ),
    [auto, setAuto] = useState(true),
    [line, setLine] = useState("start"),
    [outline, setOutline] = useState(null),
    [frame, setFrame] = useState([3, 4]),
    [chosen, choose] = useState(null),
    [retaking, setRetaking] = useState(null),
    [taking, setTaking] = useState(false),
    [saving, setSaving] = useState(false),
    [done, setDone] = useState(null);
  const video = useRef(null),
    strip = useRef(null),
    watch = useRef(null),
    work = useRef(null),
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
  now.current = { auto, chosen, retaking, saving, closing, full, tray };

  useEffect(() => {
    live.current = true;
    const mine = (work.current = helper());
    return () => {
      live.current = false;
      // A capture on its way is still finished and stored.
      Promise.resolve(job.current?.over).finally(() => mine.quit());
    };
  }, []);

  // ---- The camera ----
  const tries = useRef(0);
  const start = async () => {
    const mine = ++tries.current;
    setCam("starting");
    setLine("start");
    try {
      await startCamera(video.current);
      answer("ok");
      setFrame([video.current.videoWidth || 3, video.current.videoHeight || 4]);
      setCam("on");
    } catch (e) {
      // Overtaken by a newer start, which speaks for itself.
      if (mine !== tries.current) return;
      const reason = e?.reason || "failed";
      if (reason === "refused") answer("refused");
      // Told to stop: the listener below has already said so.
      if (reason !== "stopped") setCam(reason);
      else if (phase.current === "starting") setCam("paused");
    }
  };
  useLayoutEffect(() => {
    const running = () => ["starting", "on"].includes(phase.current);
    const off = onCamera((why) => {
      if (running()) setCam(why === "failed" ? "failed" : "paused");
    });
    // Back at an open scanner. Only a camera that was paused starts by itself:
    // after a refusal or a failure it takes a tap.
    const seen = () => {
      if (!document.hidden && phase.current === "paused" && !now.current.closing) start();
    };
    document.addEventListener("visibilitychange", seen);
    if (phase.current === "starting") {
      if (document.hidden) setCam("paused");
      else start();
    }
    return () => {
      off();
      document.removeEventListener("visibilitychange", seen);
      window.stopVaultCamera();
    };
  }, []);
  // The sheet takes a moment to slide away. The camera does not wait for it.
  useLayoutEffect(() => {
    if (closing) window.stopVaultCamera();
  }, [closing]);

  // The card captured last is known again after a restart, so that one still
  // lying under the camera is not captured twice.
  const loaded = !!stored;
  useEffect(() => {
    if (!loaded || watch.current.last) return;
    const latest = tray.reduce((a, r) => (!a || r.taken > a.taken ? r : a), null);
    if (latest) watch.current.taken(latest);
  }, [loaded]);

  // ---- Watching ----
  useEffect(() => {
    if (cam !== "on" || !loaded) return;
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
        { chosen, saving, closing } = now.current;
      try {
        if (el?.videoWidth && !job.current && !chosen && !saving && !closing) {
          const k = FRAME / Math.max(el.videoWidth, el.videoHeight);
          const w = Math.max(1, Math.round(el.videoWidth * k)),
            h = Math.max(1, Math.round(el.videoHeight * k));
          if (canvas.width !== w || canvas.height !== h) [canvas.width, canvas.height] = [w, h];
          setFrame((was) =>
            was[0] === el.videoWidth && was[1] === el.videoHeight ? was : [el.videoWidth, el.videoHeight],
          );
          g.drawImage(el, 0, 0, w, h);
          const { data } = g.getImageData(0, 0, w, h);
          const seen = await work.current.ask(
            { type: "look", image: { data, width: w, height: h }, was: watch.current.last?.corners },
            [data.buffer],
          );
          if (stop) return;
          el.dataset.ms = seen.ms.toFixed(1);
          const { auto, retaking, full, chosen, saving } = now.current;
          if (!job.current && !chosen && !saving) {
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
            if (take) shoot(false);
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
  }, [cam, loaded]);

  // ---- Capturing ----
  function shoot(sure) {
    if (job.current) {
      // A tap while it is taking one by itself means: keep that one.
      if (sure) job.current.sure = true;
      return;
    }
    const { retaking, full, saving, closing, chosen } = now.current;
    if (phase.current !== "on" || saving || closing || chosen || (full && !retaking)) return;
    const mine = (job.current = { sure });
    setTaking(true);
    if (sure) setLine("busy");
    mine.over = capture(mine, retaking)
      .catch((e) => {
        console.error("Capture failed", e?.name || e);
        // Not over and over by itself.
        setAuto(false);
        say(
          e?.name === "TrayFullError"
            ? SAY.full
            : /Quota/.test(e?.name + e?.inner?.name)
              ? "Could not keep this photo. Check device space."
              : "Could not take this photo. Try the shutter again.",
        );
      })
      .finally(() => {
        job.current = null;
        if (live.current) setTaking(false);
      });
  }
  async function capture(mine, target) {
    const begin = performance.now();
    const img = await createImageBitmap(video.current);
    let shot, seen;
    try {
      seen = shot = await work.current.ask({ type: "develop", img });
    } finally {
      img.close();
    }
    if (!mine.sure) {
      const issue = shot.card ? shot.card.issues[0] : "hold";
      if (issue || !live.current || now.current.closing) {
        watch.current.refuse(issue || "hold", performance.now());
        return;
      }
    }
    // A still has more pixels, but is taken a moment later and may be framed
    // differently: it is used only if it shows the same card, no worse.
    if (shot.card && shot.card.height < 1400) {
      const file = await takeStill();
      const better = file && (await work.current.ask({ type: "develop", img: file }).catch(() => null));
      if (
        better?.card &&
        better.card.height > shot.card.height &&
        better.card.issues.length <= shot.card.issues.length &&
        alike(better.look, shot.look) >= RULES.returns
      )
        shot = better;
    }
    // Known by how it looked in the preview, which is what comes next.
    const { look, corners, scene } = seen,
      row = { ...shot, look, corners, scene };
    const at = target ? await retakeCapture(target, row) : await addCapture(row);
    watch.current.taken(seen);
    if (!live.current) return;
    buzz();
    setLine("taken");
    setRetaking(null);
    setDone({ at, text: (target ? "Replaced " : "Captured ") + at, key: performance.now() });
    if (video.current) video.current.dataset.took = Math.round(performance.now() - begin);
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
      const n = await saveTray((i) => ({
        ...blank(),
        name: "Card " + (i + 1),
        created: time - i,
        auth: "Needs review",
      }));
      // Still marked as saving while the sheet closes.
      if (n) return go("Collection", "Review");
      say("These captures were already saved");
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
  const trouble = TROUBLE[cam],
    amber = AMBER.has(line),
    [w, h] = frame;
  return (
    <>
      <div className="liveView">
        {/* Always in the page: the Android shell finds the camera's tracks here. */}
        <video ref={video} muted playsInline aria-label="Camera preview" className={cam === "on" ? "" : "off"} />
        {cam === "on" && outline && (
          <svg className="liveOutline" viewBox={"0 0 " + w + " " + h} aria-hidden="true">
            <polygon
              className={amber ? "amber" : ""}
              points={outline.map(([x, y]) => (x * w).toFixed(1) + "," + (y * h).toFixed(1)).join(" ")}
            />
          </svg>
        )}
        {cam === "on" && (
          <p className={"liveLine" + (amber ? " amber" : "")} role="status">
            {amber && <TriangleAlert aria-hidden="true" />}
            {line === "taken" && <Check aria-hidden="true" />}
            {again >= 0 && line === "retake" ? "Retaking capture " + (again + 1) + ". " + SAY.retake : SAY[line]}
          </p>
        )}
        {done && (
          <p className="liveDone" key={done.key} role="status">
            <Check aria-hidden="true" />
            {done.text}
          </p>
        )}
        {cam === "starting" && (
          <p className="liveLine" role="status">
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
            <button className="primary" onClick={start}>
              Turn on the camera
            </button>
          </div>
        )}
        {trouble && (
          <div className="liveCard" role={cam === "paused" ? "status" : "alert"}>
            <CameraOff aria-hidden="true" />
            <h3>{trouble[0]}</h3>
            <p>{trouble[1]}</p>
            <button className="primary" onClick={start}>
              {cam === "paused" ? "Start the camera" : "Try again"}
            </button>
            {cam !== "paused" && (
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
            busy={saving || taking}
            close={() => choose(null)}
            removed={() => setDone({ text: "Removed " + (open + 1), key: performance.now() })}
            retake={() => {
              setRetaking(chosen);
              choose(null);
            }}
          />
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
                    disabled={saving}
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
          className="soft"
          role="switch"
          aria-checked={auto}
          aria-label="Auto capture"
          onClick={() => setAuto(!auto)}
        >
          <span>Auto</span>
          <b>{auto ? "On" : "Off"}</b>
        </button>
        <button
          className="liveShutter"
          aria-label={again >= 0 ? "Retake capture " + (again + 1) : "Take photo"}
          disabled={cam !== "on" || saving || !!chosen || (full && !retaking)}
          onClick={() => shoot(true)}
        >
          <i className={taking ? "busy" : ""} />
        </button>
        {again >= 0 ? (
          <button className="soft" onClick={() => setRetaking(null)}>
            Cancel retake
          </button>
        ) : (
          <button className="primary" disabled={!tray.length || taking || saving} onClick={save}>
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
            disabled={saving || taking}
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
