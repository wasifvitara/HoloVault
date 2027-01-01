// "Identify cards": every Pokémon card with a photo and no printing yet, worked
// through together. The phone reads them all, Claude is asked only about the rest and
// only for a stated number of photos, and nothing is applied without a tap. The work
// itself is in many.js.
import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Check,
  Globe,
  Layers,
  Pause,
  Play,
  Sparkles,
  TriangleAlert,
  Undo2,
} from "lucide-react";
import { art } from "./data";
import { failureOf, spentOn } from "./ask.js";
import { useAsk } from "./ClaudePanel";
import { costOf } from "./claude.js";
import { setName } from "./identify.js";
import { Picture } from "./Identify.jsx";
import { openMany, settledBefore } from "./many.js";
import "./many.css";

const count = (n, one, more = one + "s") => n + " " + (n === 1 ? one : more);
// How long the next Confirm stays shut: a confirmed card leaves the list, and the one
// that moves up under the finger must not take a second tap meant for the first.
const SHUT = 350;
const PAUSES = {
  away: "Waiting until HoloVault is open",
  backup: "Waiting for the backup to finish",
  pace: "Asked to slow down. Waiting, then carrying on by itself",
};
const WHO = {
  claude: "read by Claude",
  owner: "as you entered it",
  phone: "read on this phone",
};
// "Name and number read on this phone", "Name as you entered it, number read by Claude".
const source = ({ nameBy, numberBy }) =>
  !nameBy && !numberBy
    ? ""
    : nameBy === numberBy
      ? "Name and number " + WHO[nameBy]
      : [nameBy && "name " + WHO[nameBy], numberBy && "number " + WHO[numberBy]]
          .filter(Boolean)
          .join(", ")
          .replace(/^n/, "N");

// saved rows first, as the single-card panel has them
// closing: the sheet is on its way out, and everything stops with the tap that closed it
export function Many({
  items,
  catalog,
  shot,
  say,
  open,
  near,
  ready,
  closing,
}) {
  const ask = useAsk();
  const engine = useRef(null);
  // Made in an effect, which is also where it ends: it holds a worker.
  const [, made] = useState(false);
  useEffect(() => {
    const e = openMany([...catalog.values()]);
    engine.current = e;
    made(true);
    return () => e.close();
  }, []);
  useLayoutEffect(() => {
    if (closing) engine.current?.close();
  }, [closing]);
  // Whether there is anyone to ask is known a moment after opening. Waiting for it, but
  // not for long, saves working everything out twice.
  const [late, setLate] = useState(false);
  useEffect(() => {
    const t = setTimeout(() => setLate(true), 500);
    return () => clearTimeout(t);
  }, []);
  const go = ask.settled || late;
  const { server, model } = ask;
  useEffect(() => {
    if (ask.ready) engine.current.asking({ server, model });
  }, [ask.ready]);
  useEffect(() => {
    if (ready && go) engine.current.update(items);
  }, [items, ready, go]);
  const view = useSyncExternalStore(
    useCallback(
      (fn) => engine.current?.watch(fn) || (() => {}),
      [engine.current],
    ),
    () => engine.current?.get() || EMPTY,
  );
  const { cards, claude } = view;
  const [only, show] = useState("All");

  const has = (i) => cards.get(i.id);
  const sure = items.filter((i) => has(i)?.found?.certain),
    together = sure.filter((i) => !settledBefore(i)),
    rest = items.filter((i) => has(i)?.found && !has(i).found.certain),
    read = items.filter((i) => has(i) && has(i).read !== "no").length,
    reading = read < items.length,
    matching = items.some(
      (i) => has(i) && has(i).read !== "no" && !has(i).found,
    ),
    away = items.filter((i) => has(i)?.read === "absent").length;
  const shown = only === "Certain" ? sure : only === "To settle" ? rest : items;
  // Offered once the phone has done what it can, so the number does not change under
  // the finger that taps it.
  const offer =
    ask.ready && !claude?.on && !matching && (!reading || view.paused)
      ? items.filter((i) => engine.current.sendable(i))
      : [];

  // Back from the single-card panel: to the card that was opened, or the next one.
  const list = useRef(null);
  useLayoutEffect(() => {
    const id = near?.find((id) => items.some((i) => i.id === id));
    if (id)
      list.current
        .querySelector('[data-id="' + CSS.escape(id) + '"]')
        ?.scrollIntoView({ block: "center" });
  }, []);

  const latest = useRef();
  latest.current = { shown, open, say };
  const shut = useRef(0);
  const apply = async (some, all) => {
    try {
      const n = await engine.current.confirm(some, all);
      if (n < some.length)
        latest.current.say(
          count(some.length - n, "card") +
            " changed meanwhile and " +
            (some.length - n === 1 ? "was" : "were") +
            " left as " +
            (some.length - n === 1 ? "it is" : "they are"),
        );
    } catch {
      latest.current.say("Could not be stored. Check device space.");
    }
  };
  const one = useCallback((item, found) => {
    if (Date.now() < shut.current) return;
    shut.current = Date.now() + SHUT;
    apply([{ item, found }]);
  }, []);
  const look = useCallback((i) => {
    const { shown, open } = latest.current,
      at = shown.findIndex((x) => x.id === i.id);
    open(
      i,
      [i, shown[at + 1], shown[at - 1]].filter(Boolean).map((x) => x.id),
    );
  }, []);
  const picture = useCallback((id) => engine.current.picture(id), []);

  if (ready && !items.length)
    return (
      <>
        <div className="empty">
          <Check />
          <p>Every card with a photo has a printing.</p>
        </div>
        {view.undo > 0 && <Foot {...{ view, engine, say }} />}
      </>
    );
  return (
    <div className="many">
      <div className="panel manyWork">
        <div className="row">
          <span className="grow" role="status">
            <b>
              {reading
                ? "Read " + read + " of " + items.length + " on this phone"
                : matching
                  ? "Looking for the printings"
                  : "All " + items.length + " read on this phone"}
            </b>
            <small>
              {view.paused
                ? "Paused"
                : reading && view.waiting
                  ? PAUSES[view.waiting]
                  : reading
                    ? "Free, and the photos stay here. You can confirm cards meanwhile."
                    : away
                      ? count(away, "photo") + " not on this phone yet"
                      : sure.length + " certain, " + rest.length + " to settle"}
            </small>
          </span>
          {reading && (
            <button
              type="button"
              className="manyPause"
              onClick={() => engine.current.pause(!view.paused)}
            >
              {view.paused ? <Play /> : <Pause />}
              {view.paused ? "Resume" : "Pause"}
            </button>
          )}
        </div>
        {reading && (
          <div className="meter" aria-hidden="true">
            <i style={{ width: (100 * read) / items.length + "%" }} />
          </div>
        )}
      </div>

      {(claude || offer.length > 0) && (
        <div className="panel manyAsk" role="group" aria-label="Ask Claude">
          {claude?.on ? (
            <>
              <b role="status">
                {claude.stopping
                  ? "Stopping after this photo"
                  : "Claude is reading photo " +
                    Math.min(claude.done + 1, claude.total) +
                    " of " +
                    claude.total}
              </b>
              <small>
                {PAUSES[claude.waiting] ||
                  "You can confirm cards meanwhile. Leaving this screen stops it after the photo it is on."}
              </small>
              <button
                type="button"
                className="soft wide"
                disabled={claude.stopping}
                onClick={() => engine.current.stopAsking()}
              >
                Stop after this photo
              </button>
            </>
          ) : (
            claude && (
              <b role="status">
                {claude.said || claude.stopped
                  ? "Stopped after " +
                    claude.done +
                    " of " +
                    count(claude.total, "photo")
                  : "Claude has been through " + count(claude.total, "photo")}
              </b>
            )
          )}
          {claude?.said && (
            <p className="idWarn" role="alert">
              <TriangleAlert /> <span>{claude.said}</span>
            </p>
          )}
          {claude?.unkept && (
            <p className="idWarn" role="alert">
              <TriangleAlert />{" "}
              <span>
                Some answers could not be kept on this phone. Once HoloVault has
                closed, asking again for those photos would be charged again.
              </span>
            </p>
          )}
          {offer.length > 0 && (
            <>
              <p id="many-offer">
                This phone could not settle {count(offer.length, "card")}.
                Claude can read{" "}
                {offer.length === 1 ? "its photo" : "their photos"}:{" "}
                {count(offer.length, "photo")},{" "}
                {server
                  ? "sent through your own server to Anthropic"
                  : "sent to Anthropic under your key"}{" "}
                one at a time, and nothing else about the items. That is{" "}
                {costOf(model, offer.length)} in all with {model.name}.
              </p>
              <button
                type="button"
                className="soft wide"
                aria-describedby="many-offer"
                onClick={() =>
                  engine.current.ask(
                    offer.map((i) => ({ id: i.id, photo: i.photoIds[0] })),
                  )
                }
              >
                <Sparkles />
                <span className="grow">
                  Send {count(offer.length, "photo")} to Claude
                </span>
              </button>
            </>
          )}
        </div>
      )}

      <div className="tabs choices" role="group" aria-label="Show">
        {[
          ["All", items.length],
          ["Certain", sure.length],
          ["To settle", rest.length],
        ].map(([name, n]) => (
          <button
            type="button"
            key={name}
            className={name === only ? "active" : ""}
            aria-pressed={name === only}
            onClick={() => show(name)}
          >
            {name} · {n}
          </button>
        ))}
      </div>
      <p className="manyHint">
        Suggestions only. Compare the name, set and number with your card before
        you confirm. They say nothing about whether a card is genuine.
      </p>
      {!view.pictures && (sure.length > 0 || rest.length > 0) && (
        <>
          <button
            type="button"
            className="soft wide"
            onClick={() => engine.current.showPictures()}
          >
            <Globe />
            <span className="grow">Show catalogue pictures</span>
          </button>
          <small>
            Gets the suggested cards you scroll to from the public TCGdex
            catalogue. It sees their card numbers, not your photos.
          </small>
        </>
      )}

      <ul className="manyList" ref={list}>
        {shown.map((i) => {
          const c = has(i),
            best = c?.found?.best?.card;
          return (
            <Row
              key={i.id}
              {...{ i, c, one, look, picture }}
              src={shot(i)}
              now={view.now === i.id}
              asking={claude?.now === i.id}
              full={
                best &&
                (view.fetched.get(best.id) || catalog.get(best.id) || best)
              }
              online={view.pictures}
              failure={
                !c?.told && ask.ready && c
                  ? (
                      spentOn({ id: c.photo }) ||
                      failureOf({ id: c.photo }, model.id)
                    )?.text
                  : ""
              }
            />
          );
        })}
      </ul>
      {!shown.length && items.length > 0 && (
        <p className="manyHint">
          {only === "Certain" ? "None yet." : "Nothing left to settle."}
        </p>
      )}
      <Foot {...{ view, engine, say }}>
        {together.length > 0 && (
          <button
            type="button"
            className="primary wide"
            onClick={() => {
              if (
                confirm(
                  "Confirm " +
                    (together.length === 1
                      ? "the 1 certain printing"
                      : "all " + together.length + " certain printings") +
                    "? You can undo it straight afterwards.",
                )
              )
                apply(
                  together.map((item) => ({ item, found: has(item).found })),
                  true,
                );
            }}
          >
            <Check /> Confirm all {together.length} certain
          </button>
        )}
      </Foot>
    </div>
  );
}
const EMPTY = {
  cards: new Map(),
  fetched: new Map(),
  claude: null,
  undo: 0,
  now: "",
  waiting: "",
  paused: false,
  pictures: false,
};

// Stays in reach at the bottom of the sheet.
function Foot({ view, engine, say, children }) {
  if (!view.undo && !children) return null;
  return (
    <div className="manyFoot">
      {view.undo > 0 && (
        <div className="row" role="status">
          <span className="grow">
            {count(view.undo, "printing")} confirmed
            <small>Undo is here until you leave this screen.</small>
          </span>
          <button
            type="button"
            onClick={async () => {
              const had = view.undo;
              try {
                const n = await engine.current.undo();
                if (n === null) return;
                say(
                  n === had
                    ? "Undone"
                    : n +
                        " undone. The rest had changed since, so they were left.",
                );
              } catch {
                say("Could not be undone. Try again.");
              }
            }}
          >
            <Undo2 /> Undo
          </button>
        </div>
      )}
      {children}
    </div>
  );
}

const Row = memo(function Row({
  i,
  c,
  src,
  now,
  asking,
  full,
  online,
  failure,
  one,
  look,
  picture,
}) {
  const f = c?.found,
    best = f?.best;
  // Its picture is fetched when the card comes near the screen, not before.
  const box = useRef(null),
    id = best?.card.id;
  useEffect(() => {
    if (!online || !id) return;
    const near = new IntersectionObserver(
      (list) =>
        list.some((e) => e.isIntersecting) && (picture(id), near.disconnect()),
      { rootMargin: "400px" },
    );
    near.observe(box.current);
    return () => near.disconnect();
  }, [online, id]);
  const url = full && art(full),
    pictured = !!url && (online || url.startsWith("/"));
  const words =
    f && [f.name && "“" + f.name + "”", f.number].filter(Boolean).join(" ");
  const state = asking
    ? "Claude is reading the photo"
    : now
      ? "Reading the photo"
      : !c
        ? "Checking"
        : c.read === "absent"
          ? "The photo is not on this phone yet"
          : !f
            ? c.read === "no"
              ? "Waiting to be read"
              : "Looking for the printing"
            : "";
  const head = best
    ? f.certain
      ? ""
      : f.kind === "loose"
        ? "Only the number fits: check the name"
        : f.kind === "name"
          ? "The number is needed to tell printings apart"
          : f.tied > 1
            ? f.tied + " printings fit equally well"
            : "Possible match"
    : !state
      ? words
        ? "Nothing on this phone fits " + words
        : c.read === "failed"
          ? "This photo could not be read"
          : "No name or number could be read"
      : "";
  return (
    <li className="manyCard" data-id={i.id} ref={box}>
      <div className={"manyPics" + (pictured ? " two" : "")}>
        {src ? (
          <img src={src} alt="Your photo" loading="lazy" decoding="async" />
        ) : (
          <span className="idBlank">
            <Layers />
          </span>
        )}
        {pictured && (
          <Picture
            c={full}
            online={online}
            alt={"Catalogue picture of " + full.name}
          />
        )}
      </div>
      <div className="manyText">
        <small className="manyName">{i.name}</small>
        {state && (
          <span role={now || asking ? "status" : undefined}>{state}</span>
        )}
        {head && <b className={best ? "manyCheck" : ""}>{head}</b>}
        {best && (
          <>
            <b className="idName">{best.card.name}</b>
            <small>
              {setName(best.card)} · #{best.card.localId}
            </small>
            <ul className="idFacts" aria-label="Why this was suggested">
              {best.evidence.map((e) => (
                <li key={e.text} className={e.ok ? "ok" : "check"}>
                  {e.ok ? <Check /> : <TriangleAlert />} {e.text}
                </li>
              ))}
              {f.doubts.map((text) => (
                <li key={text} className="check">
                  <TriangleAlert /> {text}
                </li>
              ))}
            </ul>
            <small>{source(f)}</small>
          </>
        )}
        {failure && (
          <p className="idWarn">
            <TriangleAlert /> <span>{failure}</span>
          </p>
        )}
        {best && settledBefore(i) && (
          <p className="idWarn">
            <TriangleAlert />{" "}
            <span>
              {i.auth === "Accepted" || i.auth === "Replica"
                ? "You marked this " +
                  i.auth +
                  ". Confirming sets it to Needs review."
                : "It has recorded sales. Check that they are for this printing."}
            </span>
          </p>
        )}
      </div>
      <div className="links">
        {best && (
          <button
            type="button"
            className="soft"
            aria-label={
              "Confirm " +
              best.card.name +
              ", " +
              setName(best.card) +
              " #" +
              best.card.localId
            }
            onClick={() => one(i, f)}
          >
            <Check /> Confirm
          </button>
        )}
        <button
          type="button"
          aria-label={"Open " + i.name}
          onClick={() => look(i)}
        >
          {best ? "Something else" : "Identify it myself"}
        </button>
      </div>
    </li>
  );
});
