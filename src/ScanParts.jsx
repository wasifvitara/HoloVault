// The parts of Scan and the photo strip that deal with photo quality and with
// binder pages in progress.
import React, { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Camera,
  Check,
  Droplet,
  ImagePlus,
  Minimize2,
  Moon,
  Repeat2,
  Shrink,
  Expand,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { ISSUES, idle, measureImage, measureBlob } from "./quality";
import {
  CUT,
  POCKET,
  RANGE,
  cutPocket,
  discardPage,
  editPage,
  getPage,
  isReplacing,
  listPages,
  nudge,
  onReplacing,
  partBlob,
  pocketArea,
  retakePocket,
  selected,
  togglePocket,
} from "./pages";
import "./scan.css";

const ICONS = { small: Minimize2, dark: Moon, blur: Droplet, glare: Sun };
export function Flag({ issues }) {
  const first = issues?.[0];
  if (!first) return null;
  const Icon = ICONS[first];
  return (
    <em className="flag">
      <Icon aria-hidden="true" />
      {ISSUES[first][0]}
    </em>
  );
}

// A real button that opens the camera or the picker for one photo. The input
// sits outside the sheet, so a screen reader meets only the button. It stays
// referenced while the camera or picker is open.
let input = null;
function choose(camera, on) {
  input?.remove();
  input = document.createElement("input");
  input.type = "file";
  input.accept = "image/*";
  input.hidden = true;
  if (camera) input.setAttribute("capture", "environment");
  input.onchange = (e) => {
    const file = e.target.files[0];
    e.target.remove();
    if (file) on(file);
  };
  document.body.append(input);
  input.click();
}
function Shoot({ camera, label, name, on, disabled }) {
  return (
    <button
      type="button"
      className="soft"
      aria-label={name}
      disabled={disabled}
      onClick={() => choose(camera, on)}
    >
      {camera ? <Camera /> : <ImagePlus />}
      {label}
    </button>
  );
}

// The same picker as Photo in main.jsx, for the one photo of a binder page.
export function PagePhoto({ on, disabled }) {
  return (
    <label className="soft file" style={disabled ? { opacity: 0.55 } : undefined}>
      <ImagePlus />
      Choose photo
      <input
        type="file"
        accept="image/*"
        disabled={disabled}
        onChange={(e) => {
          on([...e.target.files]);
          e.target.value = "";
        }}
      />
    </label>
  );
}

// What is wrong with one photo, and what can be done about that photo alone.
export function PhotoNotice({ name, issues, on, keep, disabled }) {
  const lower = name.toLowerCase();
  return (
    <div className="photoNotice" role="group" aria-label={name}>
      <p>{name + " " + ISSUES[issues[0]][1] + "."}</p>
      <div>
        <Shoot camera label="Retake" name={"Retake " + lower} {...{ on, disabled }} />
        <Shoot label="Choose another" name={"Choose another for " + lower} {...{ on, disabled }} />
        <button type="button" aria-label={"Keep " + lower} disabled={disabled} onClick={keep}>
          Keep
        </button>
      </div>
    </div>
  );
}

const pageName = (p) => p.grid + " × " + p.grid + " page";
const pocketCount = (n) => n + (n === 1 ? " pocket" : " pockets") + " selected";
const started = (time) => {
  const d = new Date(time),
    clock = d.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit" });
  return (
    "Started " +
    (d.toDateString() === new Date().toDateString()
      ? "today"
      : d.toLocaleDateString("en-AU", { day: "numeric", month: "short" })) +
    " at " +
    clock
  );
};

// undefined until loaded.
export const usePages = () => useLiveQuery(listPages);

// True while a replacement photo for a pocket of this page is being prepared.
export const useReplacing = (id) =>
  useSyncExternalStore(onReplacing, () => isReplacing(id));

export function PagesInProgress({ pages, open, say, disabled }) {
  const [urls, setUrls] = useState(() => new Map());
  useEffect(() => {
    const made = new Map(pages.map((p) => [p.id, URL.createObjectURL(p.thumb)]));
    setUrls(made);
    return () => made.forEach((u) => URL.revokeObjectURL(u));
  }, [pages.map((p) => p.id).join()]);
  if (!pages.length) return null;
  return (
    <section className="drafts">
      <h3>Pages in progress</h3>
      <ul className="panel">
        {pages.map((p) => (
          <li key={p.id}>
            <button className="row" disabled={disabled} onClick={() => open(p)}>
              {urls.has(p.id) ? (
                <img className="thumb" src={urls.get(p.id)} alt="" />
              ) : (
                <span className="thumb" />
              )}
              <span className="grow">
                <b>Resume {pageName(p)}</b>
                <small>{started(p.created)}</small>
                <small>{pocketCount(selected(p).length)}</small>
              </span>
            </button>
            <button
              className="bin"
              disabled={disabled}
              aria-label={"Discard " + pageName(p) + ", " + started(p.created).toLowerCase()}
              onClick={() => discard(p.id, say)}
            >
              <Trash2 />
            </button>
          </li>
        ))}
      </ul>
      <small>
        Kept on this phone until you save or discard them. Backups do not include
        pages in progress.
      </small>
    </section>
  );
}
async function discard(id, say) {
  if (!confirm("Discard this page? Its photo and your changes to it will be deleted.")) return;
  try {
    await discardPage(id);
  } catch {
    say("Could not discard this page");
  }
}

// What a pocket's picture is made from: it is drawn and measured again only
// when this changes.
const source = (page, i) => page.retakes[i] || [page.cut.margin, page.cut.x, page.cut.y].join("/");

// Pictures and issues for every pocket of an open page. The page photo stays
// decoded while the page is open, so the previews keep up with the cut.
function usePockets(page) {
  const [views, setViews] = useState([]),
    [issues, setIssues] = useState({}),
    [failed, fail] = useState(false);
  const photo = useRef(null),
    drawn = useRef([]),
    run = useRef(0);
  useEffect(
    () => () => {
      run.current = -1;
      photo.current?.then((img) => img.close()).catch(() => {});
      drawn.current.forEach((v) => URL.revokeObjectURL(v.url));
    },
    [],
  );
  const wanted = page && Array.from({ length: page.grid ** 2 }, (_, i) => source(page, i));
  useEffect(() => {
    if (!page) return;
    const mine = ++run.current,
      stale = () => run.current !== mine;
    const work = async () => {
      photo.current ||= partBlob(page.id).then(createImageBitmap);
      const img = await photo.current;
      const next = [],
        fresh = [];
      let whole = false;
      try {
        for (const [i, from] of wanted.entries()) {
          const was = drawn.current[i];
          if (was?.from === from) {
            next.push(was);
            continue;
          }
          const blob = page.retakes[i]
            ? await partBlob(page.id, page.retakes[i])
            : await cutPocket(img, page, i, 600, 0.8);
          if (stale()) return;
          const view = { from, blob: page.retakes[i] && blob, url: URL.createObjectURL(blob) };
          fresh.push(view);
          next.push(view);
        }
        whole = !stale();
      } finally {
        // Overtaken, closed or failed part way: none of these will be shown.
        if (!whole) fresh.forEach((v) => URL.revokeObjectURL(v.url));
      }
      if (!whole) return;
      const old = drawn.current.filter((v) => !next.includes(v));
      drawn.current = next;
      setViews(next);
      fail(false);
      old.forEach((v) => URL.revokeObjectURL(v.url));
      // Measuring waits until the owner stops adjusting, and lets taps through.
      for (const [i, view] of next.entries()) {
        if (!i) await new Promise((ok) => setTimeout(ok, 200));
        await idle();
        if (stale()) return;
        if (view.issues) continue;
        try {
          view.issues =
            (view.blob
              ? await measureBlob(view.blob)
              : measureImage(img, pocketArea(img.width, img.height, page, i), POCKET)
            )?.issues || [];
        } catch {
          view.issues = [];
        }
        if (stale()) return;
        setIssues((all) => ({ ...all, [i + ":" + view.from]: view.issues }));
      }
    };
    work().catch(() => stale() || fail(true));
  }, [page?.id, wanted?.join()]);
  const found = (wanted || []).map((from, i) => issues[i + ":" + from]);
  // On one photo of a page, a dark pocket beside a well lit one is an empty
  // pocket or a dark card. Only a page that is dark all over is too dark.
  const cut = found.filter((_, i) => !page.retakes[i]);
  const dim = cut.every((a) => a?.includes("dark"));
  return {
    views,
    failed,
    issues: found.map((a, i) =>
      (a || []).filter((k) => k !== "dark" || page.retakes[i] || dim),
    ),
  };
}

const NOTICES = 3;
export function BinderPage({ id, close, save, busy, say }) {
  const stored = useLiveQuery(() => getPage(id).then((p) => p || null), [id]);
  // Saving removes the page. Its pockets stay in view while the sheet closes.
  const last = useRef(null);
  if (stored) last.current = stored;
  const page = stored || last.current;
  const { views, issues, failed } = usePockets(page);
  const [tool, setTool] = useState(""),
    [pocket, setPocket] = useState(0);
  // The cut controls sit right above the pockets, and both are brought into view
  // together, so the effect of a tap can be seen.
  const cutting = tool === "cut",
    cutter = useRef(null);
  useEffect(() => {
    if (!cutting) return;
    cutter.current?.scrollIntoView({ block: "start" });
    cutter.current?.focus({ preventScroll: true });
  }, [cutting]);
  const taking = useReplacing(id);
  useEffect(() => {
    if (stored === null && !busy) close();
  }, [stored, busy]);
  if (!page) return null;
  const change = (work) =>
    work.catch(() => say("Could not keep this change. Check device space."));
  const retake = async (i, file) => {
    try {
      if (!(await retakePocket(id, i, file)))
        say(
          "This page was already saved or discarded, so the new photo of pocket " +
            (i + 1) +
            " was not used",
        );
    } catch {
      say("Unable to open image");
    }
  };
  const chosen = selected(page),
    frozen = busy || taking;
  const flagged = (i) => (page.skip.includes(i) || page.keep.includes(i) ? [] : issues[i]);
  const notices = chosen.filter((i) => flagged(i).length);
  const { margin, x, y } = page.cut;
  const moved = [
    x && Math.abs(x) + "% " + (x < 0 ? "left" : "right"),
    y && Math.abs(y) + "% " + (y < 0 ? "up" : "down"),
  ].filter(Boolean);
  const step = (label, Icon, key, by) => (
    <button
      type="button"
      className="soft"
      disabled={busy || page.cut[key] === RANGE[key][by < 0 ? 0 : 1]}
      onClick={() => change(nudge(id, key, by))}
    >
      <Icon />
      {label}
    </button>
  );
  const toggle = (name, label) => (
    <button
      type="button"
      className="soft"
      aria-expanded={tool === name}
      onClick={() => setTool(tool === name ? "" : name)}
    >
      {label}
    </button>
  );
  const target = "Pocket " + (pocket + 1);
  return (
    <>
      {failed && <p role="alert">This page's photo cannot be read. Discard it and take it again.</p>}
      {cutting && (
        <div className="cutter" role="group" aria-label="Adjust the cut" tabIndex={-1} ref={cutter}>
          <div className="steps">
            <div role="group" aria-label="Margin around each pocket">
              <small aria-hidden="true">Margin</small>
              {step("Looser", Expand, "margin", -1)}
              {step("Tighter", Shrink, "margin", 1)}
            </div>
            <div role="group" aria-label="Move the whole grid">
              <small aria-hidden="true">Move the grid</small>
              {step("Left", ArrowLeft, "x", -1)}
              {step("Right", ArrowRight, "x", 1)}
              {step("Up", ArrowUp, "y", -1)}
              {step("Down", ArrowDown, "y", 1)}
            </div>
          </div>
          <div className="cutState">
            <p role="status">
              Margin {margin}% · {moved.length ? "Moved " + moved.join(" and ") : "Not moved"}
            </p>
            <button
              type="button"
              aria-label="Reset the cut"
              disabled={busy || (margin === CUT.margin && !moved.length)}
              onClick={() => change(editPage(id, () => ({ cut: CUT })))}
            >
              Reset
            </button>
            <button type="button" onClick={() => setTool("")}>
              Done
            </button>
          </div>
        </div>
      )}
      <div
        className={"pockets page" + (cutting ? " cutting" : "")}
        style={{
          gridTemplateColumns: "repeat(" + page.grid + ",1fr)",
          "--rows": page.grid,
        }}
      >
        {Array.from({ length: page.grid ** 2 }, (_, i) => {
          const v = views[i],
            skipped = page.skip.includes(i),
            mine = flagged(i);
          // Empty frames hold the layout still until the pictures are drawn.
          return (
            <button
              key={i}
              aria-label={[
                "Pocket " + (i + 1),
                page.retakes[i] && "replaced",
                mine.length && ISSUES[mine[0]][0].toLowerCase(),
              ]
                .filter(Boolean)
                .join(", ")}
              aria-pressed={!skipped}
              disabled={busy}
              onClick={() => change(togglePocket(id, i))}
            >
              {v ? <img alt="" src={v.url} /> : <s />}
              <span>{skipped ? <X /> : <Check />}</span>
              <b>{i + 1}</b>
              <i>
                {page.retakes[i] && (
                  <em className="flag swapped">
                    <Repeat2 aria-hidden="true" />
                    Replaced
                  </em>
                )}
                <Flag issues={mine} />
              </i>
            </button>
          );
        })}
      </div>
      {/* Above the notices, which arrive a moment later and must not push it
          out from under a thumb. */}
      <button
        className="primary wide"
        disabled={frozen || failed || !chosen.length}
        onClick={() => save(id)}
      >
        Save {chosen.length} for review
      </button>
      {taking && <p role="status">Replacing the pocket…</p>}
      {notices.slice(0, NOTICES).map((i) => (
        <PhotoNotice
          key={i}
          name={"Pocket " + (i + 1)}
          issues={flagged(i)}
          disabled={frozen}
          on={(file) => retake(i, file)}
          keep={() => change(editPage(id, ({ keep }) => ({ keep: [...new Set([...keep, i])] })))}
        />
      ))}
      {notices.length > NOTICES && (
        <p>
          {notices.length - NOTICES} more marked above. One new photo of the whole
          page may be quicker.
        </p>
      )}
      <div className="links tools">
        {toggle("cut", "Adjust the cut")}
        {toggle("swap", "Replace a pocket")}
      </div>
      {cutting && Object.keys(page.retakes).length > 0 && (
        <small>Pockets you replaced keep their own photo.</small>
      )}
      {tool === "swap" && (
        <div className="panel tool" role="group" aria-label="Replace a pocket">
          <label>
            Pocket to replace
            <select value={pocket} onChange={(e) => setPocket(+e.target.value)}>
              {Array.from({ length: page.grid ** 2 }, (_, i) => (
                <option key={i} value={i}>
                  Pocket {i + 1}
                </option>
              ))}
            </select>
          </label>
          <div className="links">
            <Shoot
              camera
              label="Camera"
              name={"Camera for " + target.toLowerCase()}
              disabled={frozen}
              on={(file) => retake(pocket, file)}
            />
            <Shoot
              label="Choose photo"
              name={"Choose photo for " + target.toLowerCase()}
              disabled={frozen}
              on={(file) => retake(pocket, file)}
            />
          </div>
        </div>
      )}
      <div className="links">
        <button type="button" disabled={frozen} onClick={close}>
          Leave for later
        </button>
        <button type="button" disabled={frozen} onClick={() => discard(id, say)}>
          Discard page
        </button>
      </div>
    </>
  );
}
