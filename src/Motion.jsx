import React, { useRef, useLayoutEffect, useState } from "react";
import { X, Layers } from "lucide-react";
import { DAY } from "./data";

const reduce = () =>
  matchMedia("(prefers-reduced-motion: reduce)").matches ||
  document.documentElement.dataset.motion === "off";
export function Sheet({ title, close, children, kind }) {
  const sheet = useRef(null),
    start = useRef(null);
  useLayoutEffect(() => {
    const restore = document.activeElement;
    const node = sheet.current;
    node.focus({ preventScroll: true });
    return () => restore?.focus({ preventScroll: true });
  }, []);
  function finish(e) {
    if (start.current === null) return;
    const distance = e.clientY - start.current;
    start.current = null;
    const el = sheet.current;
    // A refused close leaves the sheet open, so it must not stay dragged down.
    if (distance > 84 && e.type === "pointerup" && close() !== false) return;
    el.style.translate = "";
    if (!reduce())
      el.animate(
        [
          { translate: "0 " + Math.max(0, distance) + "px" },
          { translate: "0 0" },
        ],
        { duration: 180, easing: "ease-out" },
      );
  }
  return (
    <section
      className={"sheet " + kind}
      role="dialog"
      ref={sheet}
      aria-labelledby="dialog-title"
      aria-modal="true"
      tabIndex={-1}
    >
      <div
        className="heading"
        onPointerDown={(e) => {
          if (e.target.closest("button") || kind === "item") return;
          e.currentTarget.setPointerCapture(e.pointerId);
          start.current = e.clientY;
        }}
        onPointerMove={(e) => {
          if (start.current !== null && !reduce())
            sheet.current.style.translate =
              "0 " + Math.max(0, e.clientY - start.current) + "px";
        }}
        onPointerUp={finish}
        onPointerCancel={finish}
      >
        <h2 id="dialog-title">{title}</h2>
        <button aria-label="Close" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </section>
  );
}

export function CaptureGuide({ mode, busy }) {
  const n = mode === "Single" ? 1 : parseInt(mode);
  return (
    <div className="captureHint" aria-hidden="true">
      <div
        className={"frame " + (busy ? "processing" : "")}
        key={n}
        style={{ "--columns": n }}
      >
        {Array.from({ length: n * n }, (_, i) => (
          <span key={i}>{n === 1 && <Layers />}</span>
        ))}
      </div>
    </div>
  );
}

export function Chart({ history, money }) {
  const [range, set] = useState("30D"),
    [index, point] = useState(null);
  const list = history.filter(
    (h) => range === "All" || Date.now() - h.time < parseInt(range) * DAY,
  );
  const a = list.map((h) => h.total);
  // A loop: spreading a very long history into Math.min overflows the stack.
  let min = Infinity,
    max = -Infinity;
  for (const n of a) {
    if (n < min) min = n;
    if (n > max) max = n;
  }
  const span = max - min || 1;
  const last = a.length - 1,
    selected = Math.min(index ?? last, last);
  const x = (i) => 5 + (310 * i) / Math.max(1, last);
  const y = (i) => 72 - ((a[i] - min) * 62) / span;
  const d = a.map((_, i) => (i ? "L" : "M") + x(i) + " " + y(i)).join(" ");
  function sample(e) {
    const rect = e.currentTarget.getBoundingClientRect();
    point(
      Math.max(
        0,
        Math.min(
          last,
          Math.round(
            ((((e.clientX - rect.left) / rect.width) * 320 - 5) / 310) * last,
          ),
        ),
      ),
    );
  }
  return (
    <section className="history">
      <div className="ranges">
        {["7D", "30D", "365D", "All"].map((r) => (
          <button
            key={r}
            aria-pressed={range === r}
            onClick={() => {
              set(r);
              point(null);
            }}
          >
            {r}
          </button>
        ))}
      </div>
      {last > 0 ? (
        <>
          <div className="readout">
            <small>
              {new Date(list[selected].time).toLocaleDateString("en-AU", {
                day: "numeric",
                month: "short",
                year: "numeric",
              })}
            </small>
            <b>{money(a[selected])}</b>
          </div>
          <svg
            viewBox="0 0 320 85"
            key={range}
            role="slider"
            aria-label="Saved portfolio values"
            tabIndex={0}
            aria-valuemin={0}
            aria-valuemax={last}
            aria-valuenow={selected}
            aria-valuetext={list[selected].id + " " + money(a[selected])}
            onKeyDown={(e) => {
              if (e.key === "ArrowLeft") point(Math.max(0, selected - 1));
              if (e.key === "ArrowRight") point(Math.min(last, selected + 1));
            }}
            onPointerDown={(e) => {
              e.currentTarget.setPointerCapture(e.pointerId);
              sample(e);
            }}
            onPointerMove={(e) => {
              if (e.buttons) sample(e);
            }}
          >
            <defs>
              <linearGradient id="wash" x2="0" y2="1">
                <stop stopColor="var(--mint)" stopOpacity=".25" />
                <stop offset="1" stopColor="var(--mint)" stopOpacity="0" />
              </linearGradient>
            </defs>
            <path d={d + " L315 85 L5 85 Z"} fill="url(#wash)" />
            <path
              d={d}
              className="trace"
              pathLength="1"
              fill="none"
              stroke="var(--mint)"
              strokeWidth="2"
              strokeLinejoin="round"
            />
            <path
              d={"M" + x(selected) + " 0v85"}
              stroke="#fff6"
              strokeDasharray="3 4"
            />
            <circle
              cx={x(selected)}
              cy={y(selected)}
              r="4"
              fill="var(--mint)"
              stroke="#142434"
              strokeWidth="2"
            />
          </svg>
          <small>Saved days · Includes purchases and sales</small>
        </>
      ) : (
        <small>Two saved days needed for this range.</small>
      )}
    </section>
  );
}
