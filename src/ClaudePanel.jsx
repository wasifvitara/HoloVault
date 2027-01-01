// The Claude section of Settings, and the part of "Identify card" that sends a
// photo. Both show what the shell last said about the key and the spending.
import React, {
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Check, KeyRound, Plus, Sparkles, TriangleAlert } from "lucide-react";
import {
  ask,
  ASKED,
  BUDGET_MAX,
  chooseModel,
  chosenModel,
  ClaudeError,
  claudeState,
  dollars,
  EDGE,
  editKey,
  explain,
  loadState,
  modelName,
  monthName,
  MODELS,
  onClaudeState,
  QUALITY,
  setBudget,
} from "./claude.js";
import { keepAnswer, keyOf, paidAnswer } from "./checks";
import { smaller } from "./media";
import { hasNative } from "./native";

const useClaude = () => useSyncExternalStore(onClaudeState, claudeState);

// ---- Settings ----------------------------------------------------------------
export function Claude({ say }) {
  const [native, setNative] = useState(hasNative),
    state = useClaude(),
    [error, setError] = useState(""),
    [model, setModel] = useState(chosenModel),
    [typed, setTyped] = useState(null),
    [busy, setBusy] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    const connected = () => setNative(true);
    window.addEventListener("connected", connected);
    return () => {
      live.current = false;
      window.removeEventListener("connected", connected);
    };
  }, []);
  useEffect(() => {
    if (!native) return;
    loadState().catch(
      () => live.current && setError("Claude settings could not be loaded."),
    );
  }, [native]);

  // One change at a time: the shell has one dialog.
  async function change(run, done) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const s = await run();
      if (live.current) done?.(s);
    } catch {
      if (live.current)
        setError(
          "Android did not confirm the change. Reopen Settings to check.",
        );
    } finally {
      if (live.current) setBusy(false);
    }
  }
  if (!native)
    return (
      <>
        <h2>Claude</h2>
        <p>Available in the Android app.</p>
      </>
    );
  const box = typed ?? (state ? String(state.budget / 1e9) : ""),
    amount = +box,
    good = !!box.trim() && amount >= 0 && amount <= BUDGET_MAX;
  return (
    <>
      <h2>Claude</h2>
      <p>
        Optional and paid. Claude, an online service from Anthropic, can read a
        card’s name and number from a photo and point out visible wear. You need
        your own Anthropic key, and Anthropic charges you for each photo.
      </p>
      <p>
        A photo leaves this phone only when you tap the button for that photo in
        Identify card. Nothing else about the item goes with it: no name, notes,
        prices or ids. An answer is kept on this phone, so the same photo is not
        sent to the same model twice.
      </p>
      {error && (
        <p className="down" role="alert">
          {error}
        </p>
      )}
      <div className="panel row">
        <KeyRound />
        <span className="grow" role="status">
          <b>
            {!state
              ? "Checking for a key"
              : state.key
                ? "Your key is set"
                : "No key is set"}
          </b>
          <small>
            The key is kept by Android on this phone. It is never in a backup or
            the cloud copy.
          </small>
        </span>
      </div>
      <button
        type="button"
        className="soft wide"
        disabled={!state || busy}
        onClick={() =>
          change(editKey, (s) => {
            if (s.key !== state.key)
              say(s.key ? "Claude key set" : "Claude key removed");
          })
        }
      >
        {state?.key ? "Replace or remove key" : "Enter key"}
      </button>
      <small>
        Copy your key before you open this. Leaving the app closes the box where
        you enter it.
      </small>
      <p id="claude-model">Model</p>
      <div className="panel" role="group" aria-labelledby="claude-model">
        {MODELS.map((m) => (
          <button
            type="button"
            key={m.id}
            className={"row" + (m === model ? " active" : "")}
            aria-pressed={m === model}
            onClick={() => {
              chooseModel(m.id);
              setModel(m);
            }}
          >
            <span className="grow">
              <b>{m.name}</b>
              <small>{m.cost}</small>
              {!m.wear && (
                <small>
                  Reads the card, but is not used for wear: in testing it
                  reported wear that was not there.
                </small>
              )}
            </span>
            {m === model && <Check />}
          </button>
        ))}
      </div>
      {model === MODELS[0] && (
        <p>
          Anthropic keeps what is sent to Opus 5.6 for 30 days. That is a
          condition of using this model.
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!good || !state) return;
          const want = Math.round(amount * 100) * 1e7;
          change(
            () => setBudget(amount),
            (s) => {
              setTyped(null);
              say(
                s.budget === want
                  ? "Claude budget saved"
                  : "Claude budget not changed",
              );
            },
          );
        }}
      >
        <label>
          Monthly budget in US dollars
          <input
            type="number"
            inputMode="decimal"
            min="0"
            max={BUDGET_MAX}
            step="0.01"
            value={box}
            disabled={!state || busy}
            aria-describedby="claude-budget"
            onChange={(e) => setTyped(e.target.value)}
          />
        </label>
        <small id="claude-budget">
          From 0 to {BUDGET_MAX}. When too little is left for a photo with the
          chosen model, that photo is not sent. Android asks you to confirm a
          higher budget.
        </small>
        <button
          type="submit"
          className="wide"
          disabled={!state || busy || !good || typed === null}
        >
          Save budget
        </button>
      </form>
      {state && (
        <p role="status">
          {monthName(state.month)}: {state.requests}{" "}
          {state.requests === 1 ? "request" : "requests"},{" "}
          {dollars(state.spent)} of {dollars(state.budget)} counted. This is the
          app’s own count and it errs on the high side. Your Anthropic account
          has the exact charges. The months follow this phone’s clock.
        </p>
      )}
    </>
  );
}

// ---- One photo -----------------------------------------------------------------
// Answers and requests by photo, so one photo is never sent twice at once, and an
// answer that arrives after the panel has closed is still there next time.
const answers = new Map(),
  inline = new WeakMap();
const running = new Map();
const held = (photo) => {
  const key = keyOf(photo),
    map = typeof key === "string" ? answers : inline;
  if (!map.has(key)) map.set(key, {});
  return map.get(key);
};
// Why the last request for a photo gave nothing, { code, text }, by photo and model.
// It may have been charged, so it is said even if the panel had closed by then.
// Gone with the next request for it, or when the app closes.
const failures = new Map();
const failureOf = (photo, model) => failures.get(keyOf(photo))?.[model];
function forget(key, model) {
  const { [model]: _, ...others } = failures.get(key) || {};
  if (Object.keys(others).length) failures.set(key, others);
  else failures.delete(key);
}
const underWay = (photo, model) => running.get(keyOf(photo))?.[model];
const stored = (photo) => typeof keyOf(photo) === "string";
async function known(photo, model) {
  return (
    held(photo)[model] ||
    (stored(photo) && (await paidAnswer(photo.id, model, ASKED))) ||
    null
  );
}
function send(photo, model) {
  const key = keyOf(photo);
  if (!running.has(key)) running.set(key, {});
  const mine = running.get(key);
  return (mine[model] ??= (async () => {
    forget(key, model);
    try {
      const had = await known(photo, model);
      if (had) return had;
      let jpeg;
      try {
        jpeg = await smaller(photo.blob, EDGE, QUALITY);
      } catch (e) {
        throw new ClaudeError("photo", e);
      }
      const reading = await ask(model, jpeg);
      held(photo)[model] = reading;
      // `unkept`: paid for, but only in memory until the app closes.
      const kept =
        stored(photo) &&
        (await keepAnswer(photo.id, model, ASKED, reading).then(
          () => true,
          () => false,
        ));
      if (!kept) held(photo)[model] = { ...reading, unkept: true };
      return held(photo)[model];
    } catch (e) {
      failures.set(key, {
        ...failures.get(key),
        [model]: { code: e.code, text: explain(e) },
      });
      throw e;
    } finally {
      // Only now that the answer is held and stored.
      delete mine[model];
      if (!Object.keys(mine).length) running.delete(key);
      // The shell counts the most it could cost, then what it did cost.
      loadState().catch(() => {});
    }
  })());
}

const NOTES_MAX = 5000;
const withNote = (notes, line) =>
  notes?.trim() ? notes.trimEnd() + "; " + line : line;

const Warning = ({ children }) => (
  <p className="idWarn" role="alert">
    <TriangleAlert /> <span>{children}</span>
  </p>
);

// begin()   called when an answer is asked for. Returns a function that says
//           whether the boxes are still as they were: a late answer overwrites
//           nothing the owner has typed since
// onReading(reading, asked)   puts the reading in the boxes. asked: the owner has
//           just tapped for it. `used` is true while it is in them
export function AskClaude({
  photo,
  notes,
  onNotes,
  begin,
  onReading,
  used,
  disabled,
}) {
  const state = useClaude(),
    [model] = useState(chosenModel),
    [reading, setReading] = useState(null),
    [checked, setChecked] = useState(false),
    [asking, setAsking] = useState(false),
    [error, setError] = useState("");
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    if (hasNative()) loadState().catch(() => {});
    return () => {
      live.current = false;
    };
  }, []);
  const key = !!state?.key;
  const show = (r, still, asked) => {
    if (!live.current) return;
    setReading(r);
    if (still()) onReading(r, asked);
  };
  // asked: the owner has just tapped, rather than come back to a request.
  async function go(asked) {
    const still = begin();
    setAsking(true);
    setError("");
    try {
      show(await send(photo, model.id), still, asked);
    } catch (e) {
      if (live.current) setError(explain(e));
    } finally {
      if (live.current) setAsking(false);
    }
  }
  // An answer from earlier, or one still on its way, needs no new request.
  useEffect(() => {
    const was = failureOf(photo, model.id);
    // Said without a key only if that was the trouble, and not once there is one.
    if (!key) {
      if (was?.code === "no-key") setError(was.text);
      return;
    }
    if (underWay(photo, model.id)) {
      setChecked(true);
      go(false);
      return;
    }
    const still = begin();
    known(photo, model.id).then((r) => {
      if (r) show(r, still, false);
      if (!live.current) return;
      if (!r && was && was.code !== "no-key") setError(was.text);
      setChecked(true);
    });
  }, [key]);
  // The shell can find there is no usable key only when a photo is to be sent. What
  // it said then stays on screen, though there is nothing left to tap.
  if (!key && !asking)
    return error ? (
      <div className="askClaude">
        <Warning>{error}</Warning>
      </div>
    ) : null;
  if (!checked) return null;
  if (!reading)
    return (
      <div className="askClaude">
        <button
          type="button"
          className="soft wide"
          disabled={asking || disabled}
          onClick={() => go(true)}
        >
          <Sparkles />
          <span className="grow">
            {asking
              ? "Claude is reading the photo"
              : "Send this photo to Claude"}
          </span>
        </button>
        <small role="status">
          {asking
            ? "This can take a little while. You can keep typing."
            : "Sends this photo to Anthropic under your key, and nothing else about the item. " +
              model.cost +
              " with " +
              model.name +
              "."}
        </small>
        {error && <Warning>{error}</Warning>}
      </div>
    );
  const facts = [
    ["Name", reading.name],
    ["Number", reading.number],
    ["Set", reading.set],
  ];
  return (
    <section className="askClaude" aria-label="What Claude read">
      <h3>Read by {modelName(reading.model)}</h3>
      <dl>
        {facts.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v || "Nothing read"}</dd>
          </div>
        ))}
        <div>
          <dt>Confidence</dt>
          <dd>{reading.confidence}</dd>
        </div>
      </dl>
      <small>
        A suggestion. Check it against the card.
        {!reading.unkept &&
          " This answer is kept on this phone, so the photo is not sent to this model again."}
      </small>
      {reading.unkept && (
        <Warning>
          This answer could not be kept on this phone. Once HoloVault has
          closed, asking again for this photo would be charged again.
        </Warning>
      )}
      {!used && (reading.name || reading.number) && (
        <button
          type="button"
          className="wide"
          disabled={disabled}
          onClick={() => onReading(reading, true)}
        >
          Use what Claude read
        </button>
      )}
      {model.wear && reading.wear && (
        <>
          <h3>Wear Claude saw</h3>
          {reading.wear.length ? (
            <>
              <small>
                These are observations from one photo, not a grade and not proof
                of authenticity.
              </small>
              <ul>
                {reading.wear.map((w) => {
                  const has = (notes || "").includes(w),
                    full = withNote(notes, w).length > NOTES_MAX;
                  return (
                    <li key={w}>
                      <span className="grow">{w}</span>
                      <button
                        type="button"
                        disabled={has || full || disabled}
                        aria-label={
                          (has ? "Added to notes: " : "Add to notes: ") + w
                        }
                        onClick={() => onNotes(withNote(notes, w))}
                      >
                        {has ? <Check /> : <Plus />}
                        {has
                          ? "Added"
                          : full
                            ? "Notes are full"
                            : "Add to notes"}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </>
          ) : (
            <small>
              None pointed out in this photo. That is not a grade, and wear may
              still be there.
            </small>
          )}
        </>
      )}
    </section>
  );
}
