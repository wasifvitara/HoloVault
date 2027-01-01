// The Claude section of Settings, and the part of "Identify card" that sends a
// photo. Both show what the keeper of the key last said about it and the spending:
// the shell, or the owner's server.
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
import {
  askServer,
  choosePlace,
  chosenPlace,
  configured,
  loadTotals,
  setServerBudget,
  signIn,
  signOut,
  useAccount,
  useTotals,
} from "./claudeserver.js";
import { hasNative } from "./native";
import { Field, Reveal } from "./SyncPanel";

const useClaude = () => useSyncExternalStore(onClaudeState, claudeState);

// ---- Settings ----------------------------------------------------------------
export function Claude({ say }) {
  const [native, setNative] = useState(hasNative),
    [place, setPlace] = useState(chosenPlace),
    hasKey = !!useClaude()?.key;
  useEffect(() => {
    const connected = () => setNative(true);
    window.addEventListener("connected", connected);
    return () => window.removeEventListener("connected", connected);
  }, []);
  const choose = (at) => {
    choosePlace(at);
    setPlace(at);
  };
  // Nothing chosen: a key from before there was a choice is one. With the server
  // chosen, one may still be here, and the shell would still use it.
  useEffect(() => {
    if (native && place !== "phone") loadState().catch(() => {});
  }, [native, place]);
  useEffect(() => {
    if (!place && hasKey) choose("phone");
  }, [place, hasKey]);
  if (!native)
    return (
      <>
        <h2>Claude</h2>
        <p>Available in the Android app.</p>
      </>
    );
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
      {configured && (
        <>
          <p id="claude-place">Where your Anthropic key is kept</p>
          <div className="panel" role="group" aria-labelledby="claude-place">
            {PLACES.map(([id, name, means]) => (
              <button
                type="button"
                key={id}
                className={"row" + (id === place ? " active" : "")}
                aria-pressed={id === place}
                onClick={() => choose(id)}
              >
                <span className="grow">
                  <b>{name}</b>
                  <small>{means}</small>
                </span>
                {id === place && <Check />}
              </button>
            ))}
          </div>
        </>
      )}
      {place === "phone" && <OnPhone say={say} />}
      {place === "server" && (
        <>
          {hasKey && <LeftBehind say={say} />}
          <OnServer say={say} />
        </>
      )}
    </>
  );
}
const PLACES = [
  [
    "server",
    "On your server",
    "Ask Claude uses the key kept on your server. A photo passes through your own Supabase project on its way to Anthropic, and is not kept there.",
  ],
  [
    "phone",
    "On this phone",
    "The key is sealed on this phone, and a photo goes straight to Anthropic.",
  ],
];

// A key that is still on the phone though the server's is used. Only the shell's own
// dialog can remove it.
function LeftBehind({ say }) {
  const [busy, setBusy] = useState(false),
    [error, setError] = useState("");
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  async function remove() {
    setBusy(true);
    setError("");
    try {
      if (!(await editKey()).key) say("Claude key removed");
    } catch {
      if (live.current)
        setError(
          "Android did not confirm the change. Reopen Settings to check.",
        );
    } finally {
      if (live.current) setBusy(false);
    }
  }
  return (
    <>
      <p>
        An Anthropic key is still kept on this phone as well. It is not used
        while “On your server” is chosen.
      </p>
      {error && (
        <p className="down" role="alert">
          {error}
        </p>
      )}
      <button
        type="button"
        className="soft wide"
        disabled={busy}
        onClick={remove}
      >
        Remove the key from this phone
      </button>
    </>
  );
}

function Models() {
  const [model, setModel] = useState(chosenModel);
  return (
    <>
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
    </>
  );
}
// typed: what is in the box, or null while it only shows the budget in force.
// save(dollars)   does the saving, and sets `typed` back to null once it is done
function Budget({ state, typed, setTyped, busy, save, children }) {
  const box = typed ?? (state ? String(state.budget / 1e9) : ""),
    amount = +box,
    good = !!box.trim() && amount >= 0 && amount <= BUDGET_MAX;
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (good && state) save(amount);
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
        chosen model, that photo is not sent. {children}
      </small>
      <button
        type="submit"
        className="wide"
        disabled={!state || busy || !good || typed === null}
      >
        Save budget
      </button>
    </form>
  );
}
const savedOrNot = (s, amount) =>
  s.budget === Math.round(amount * 100) * 1e7
    ? "Claude budget saved"
    : "Claude budget not changed";

function OnPhone({ say }) {
  const state = useClaude(),
    [error, setError] = useState(""),
    [typed, setTyped] = useState(null),
    [busy, setBusy] = useState(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    loadState().catch(
      () => live.current && setError("Claude settings could not be loaded."),
    );
    return () => {
      live.current = false;
    };
  }, []);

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
  return (
    <>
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
      <Models />
      <Budget
        state={state}
        typed={typed}
        setTyped={setTyped}
        busy={busy}
        save={(amount) =>
          change(
            () => setBudget(amount),
            (s) => {
              setTyped(null);
              say(savedOrNot(s, amount));
            },
          )
        }
      >
        Android asks you to confirm a higher budget.
      </Budget>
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

// What went wrong with the account or the budget, where no photo is concerned.
const TROUBLE = {
  unloaded: "This part of the app could not be loaded. Try again.",
  offline: "Your server could not be reached. Check your connection.",
  credentials: "That email and password were not accepted.",
  "not-owner":
    "This account is not the owner of your server, so it is of no use here.",
  "other-account":
    "That is a different account from the one cloud sync uses on this phone. Sign in with that one, or disconnect this phone from cloud sync first.",
  "rate-limited":
    "Supabase is limiting requests to your server. Wait a few minutes and try again.",
  asleep: "Your Supabase project is paused. Wake it in the Supabase dashboard.",
  payment:
    "Your Supabase project has reached a limit of its plan. Check it in the Supabase dashboard.",
  // The database function is not there.
  "bad-request":
    "Your server is not set up for Claude yet, or does not match this version of the app.",
};
const trouble = (e) =>
  TROUBLE[e?.code] || "Your server had a problem. Try again later.";

// Stays in place when a session ends, so what was typed is still there afterwards.
function OnServer({ say }) {
  const account = useAccount(),
    state = useTotals(),
    [error, setError] = useState(""),
    [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [seen, setSeen] = useState(false),
    [typed, setTyped] = useState(null),
    [lost, setLost] = useState(false),
    [leaving, setLeaving] = useState(false),
    // "in", "out" or "save" while that is going on.
    [busy, setBusy] = useState("");
  const live = useRef(true),
    was = useRef(false),
    known = useRef(false);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  // A session that is stored but not yet found to be the owner's does not count.
  const inside = account.signedIn && busy !== "in";
  useEffect(() => {
    if (account.email) setEmail((v) => v || account.email);
  }, [account.email]);
  const failed = (e) => {
    // That the session has ended is said by the form that takes its place.
    if (live.current && e?.code !== "signed-out") setError(trouble(e));
  };
  useEffect(() => {
    if (inside) {
      was.current = true;
      setLost(false);
      if (!known.current) loadTotals().catch(failed);
      known.current = false;
    } else if (was.current) {
      was.current = false;
      setLost(true);
      setLeaving(false);
      setError("");
    }
  }, [inside]);

  async function act(name, run) {
    if (busy) return;
    setBusy(name);
    setError("");
    try {
      await run();
    } catch (e) {
      failed(e);
    } finally {
      if (live.current) setBusy("");
    }
  }
  const alert = error && (
    <p className="down" role="alert">
      {error}
    </p>
  );
  if (!account.ready) return null;
  if (!inside)
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          act("in", async () => {
            known.current = await signIn(email.trim(), password);
            if (live.current) {
              setPassword("");
              setSeen(false);
            }
          });
        }}
      >
        {(lost || account.ended) && (
          <p className="down" role="alert">
            You have been signed out of your server. Sign in again to use
            Claude.
          </p>
        )}
        {alert}
        <p>
          Sign in to your server with the email and password of its owner.{" "}
          {account.sync === "on"
            ? "Cloud sync uses the same sign-in and carries on with it."
            : "This does not turn cloud sync on, and nothing in your collection is uploaded."}
        </p>
        <Field
          label="Email"
          type="email"
          autoComplete="username"
          value={email}
          on={setEmail}
          required
        />
        <Field
          label="Password"
          type={seen ? "text" : "password"}
          autoComplete="current-password"
          value={password}
          on={setPassword}
          required
        />
        <Reveal seen={seen} set={setSeen} what="password" />
        <button type="submit" className="soft wide" disabled={!!busy}>
          {busy === "in" ? "Signing in" : "Sign in to your server"}
        </button>
      </form>
    );
  return (
    <>
      {alert}
      <div className="panel row">
        <KeyRound />
        <span className="grow" role="status">
          <b>Signed in to your server</b>
          <small>{account.email}</small>
          <small>
            Ask Claude uses the key kept on your server. If none is set there
            yet, the first photo you send will say so.
          </small>
        </span>
      </div>
      {leaving ? (
        <>
          <p>
            Claude and cloud sync use the same sign-in, so this signs this phone
            out of both.{" "}
            {account.sync === "on"
              ? "Cloud sync stops until you sign in again. Your changes wait on this phone."
              : account.sync === "paused"
                ? "Cloud sync is off and stays off, and keeps its place."
                : "Your collection is not affected."}
          </p>
          <div className="links">
            <button
              type="button"
              className="down"
              disabled={!!busy}
              onClick={() =>
                act("out", async () => {
                  // Asked for, so it is not reported as having happened to them.
                  was.current = false;
                  await signOut();
                  if (!live.current) return;
                  setLeaving(false);
                  say("Signed out of your server");
                })
              }
            >
              Sign out of both
            </button>
            <button type="button" onClick={() => setLeaving(false)}>
              Stay signed in
            </button>
          </div>
        </>
      ) : (
        <button
          type="button"
          className="wide"
          disabled={!!busy}
          onClick={() => setLeaving(true)}
        >
          Sign out of your server
        </button>
      )}
      <Models />
      <Budget
        state={state}
        typed={typed}
        setTyped={setTyped}
        busy={!!busy}
        save={(amount) =>
          act("save", async () => {
            const s = await setServerBudget(amount);
            if (!live.current) return;
            setTyped(null);
            say(savedOrNot(s, amount));
          })
        }
      >
        Your server keeps to it, whatever this phone asks.
      </Budget>
      {state && (
        <p role="status">
          {monthName(state.month)}: {state.requests}{" "}
          {state.requests === 1 ? "request" : "requests"},{" "}
          {dollars(state.spent)} of {dollars(state.budget)} counted. This is
          your server’s own count and it errs on the high side. Your Anthropic
          account has the exact charges. The months are in UTC.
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
  const had = held(photo)[model];
  if (had || !stored(photo)) return had || null;
  try {
    return await paidAnswer(photo.id, model, ASKED);
  } catch (e) {
    throw new ClaudeError("unchecked", e);
  }
}
// What was wrong then and plainly is not any more, once there is someone to ask and
// the kept answers have been looked through.
const OVER = ["no-key", "server:signed-out", "unchecked"];
// server: ask through the owner's server rather than the shell. A request or an
// answer serves both, since the question is the same.
function send(photo, model, server) {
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
      const reading = await (server ? askServer : ask)(model, jpeg);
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
      // The server's answer brings its own count.
      if (!server) loadState().catch(() => {});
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
    { signedIn } = useAccount(),
    [server] = useState(() => chosenPlace() === "server"),
    [model] = useState(chosenModel),
    [reading, setReading] = useState(null),
    [checked, setChecked] = useState(false),
    [asking, setAsking] = useState(false),
    [error, setError] = useState("");
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    if (!server && hasNative()) loadState().catch(() => {});
    return () => {
      live.current = false;
    };
  }, []);
  // Whether there is anyone to ask, and the refusal that says there is not.
  const key = server ? signedIn : !!state?.key,
    nobody = server ? "server:signed-out" : "no-key";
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
      show(await send(photo, model.id, server), still, asked);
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
      if (was?.code === nobody) setError(was.text);
      return;
    }
    // Signed in again with the answer still on screen, and perhaps corrected since.
    if (server && reading) return;
    if (underWay(photo, model.id)) {
      setChecked(true);
      go(false);
      return;
    }
    const still = begin();
    known(photo, model.id).then(
      (r) => {
        if (r) show(r, still, false);
        if (!live.current) return;
        if (!r && was && !OVER.includes(was.code)) setError(was.text);
        setChecked(true);
      },
      (e) => {
        if (!live.current) return;
        setError(explain(e));
        setChecked(true);
      },
    );
  }, [key]);
  // The shell can find there is no usable key only when a photo is to be sent. What
  // it said then stays on screen, though there is nothing left to tap.
  if (!key && !asking && !(server && reading))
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
            : (server
                ? "Sends this photo through your own server to Anthropic"
                : "Sends this photo to Anthropic under your key") +
              ", and nothing else about the item. " +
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
