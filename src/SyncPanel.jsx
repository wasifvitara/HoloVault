import React, { useEffect, useState } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { Cloud, CloudOff, Eye, EyeOff, RefreshCw } from "lucide-react";
import { db } from "./data";

const READY = typeof __CLOUD__ !== "undefined" && !!__CLOUD__;
// The sync code is fetched only when it is on, or being set up.
const load = () => import("./sync");
if (READY)
  db.syncstate
    .get("config")
    .then((c) => c?.enabled && load().then((s) => s.start()))
    .catch((e) => console.error("Sync could not start", e?.name));

const WHY = {
  offline: "No connection to the cloud. Your changes are safe on this phone.",
  "signed-out": "You have been signed out. Sign in again to continue.",
  credentials: "That email and password were not accepted.",
  "not-owner": "This account does not own the vault, so it was not used.",
  "other-account":
    "That is a different account from the one this phone syncs with. Sign in with the original account, or turn sync off.",
  "rate-limited": "The cloud asked HoloVault to slow down. It will try again shortly.",
  asleep:
    "The cloud project is paused. Wake it from the Supabase website. HoloVault will keep checking.",
  payment:
    "The cloud plan has reached its limit. Check the project on the Supabase website, then choose Sync now.",
  server: "The cloud had a problem. HoloVault will try again.",
  "cloud-reset":
    "The cloud copy was reset or replaced. Nothing on this phone was changed. Turn sync off, then set it up again if you still want it.",
  "cloud-changed":
    "The cloud copy’s passphrase details changed unexpectedly. Sync has stopped and nothing on this phone was changed. Turn sync off to start again.",
  "needs-passphrase": "Enter your sync passphrase to continue on this phone.",
  "phone-full": "This phone is out of space. Free some space to continue.",
  passphrase: "Wrong passphrase. Nothing was sent.",
  invalid: "The cloud copy’s passphrase details are not safe to use. Nothing was sent.",
  failed: "Sync did not finish. HoloVault will try again.",
};
const explain = (e) =>
  WHY[e?.code] || "Something went wrong. Nothing on this phone was changed.";
const LIMITS = {
  items:
    "The cloud copy has reached its item limit. New items stay on this phone only until you delete some.",
  rows: "The cloud copy has no room for more entries. New items stay on this phone only.",
  photos:
    "Cloud photo storage is full. New photos stay on this phone only until you delete some.",
  downloads:
    "This month’s download allowance is used up. Remaining photos will arrive next month.",
};
const STEPS = {
  pull: "Checking the cloud",
  push: "Sending changes",
  download: "Receiving photos",
};
const plural = (n, word, words = word + "s") => n + " " + (n === 1 ? word : words);
const size = (n) =>
  n >= 1073741824
    ? (n / 1073741824).toFixed(1) + " GB"
    : Math.round(n / 1048576) + " MB";
const when = (t) =>
  new Date(t).toLocaleString("en-AU", {
    day: "numeric",
    month: "short",
    hour: "numeric",
    minute: "2-digit",
  });

function Field({ label, on, ...rest }) {
  return (
    <label>
      {label}
      <input
        autoCapitalize="none"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => on(e.target.value)}
        {...rest}
      />
    </label>
  );
}
function Reveal({ seen, set, what }) {
  return (
    <button type="button" aria-pressed={seen} onClick={() => set(!seen)}>
      {seen ? <EyeOff /> : <Eye />}
      {(seen ? "Hide " : "Show ") + what}
    </button>
  );
}

export function Sync({ say }) {
  return (
    <>
      <h2>Cloud sync</h2>
      {READY ? <Panel say={say} /> : <p>Cloud sync is not set up in this build.</p>}
    </>
  );
}

function Panel({ say }) {
  const [step, setStep] = useState(null),
    [busy, setBusy] = useState(""),
    [error, setError] = useState(""),
    [email, setEmail] = useState(""),
    [password, setPassword] = useState(""),
    [pass, setPass] = useState(""),
    [again, setAgain] = useState(""),
    [seen, setSeen] = useState(false),
    [code, setCode] = useState(false),
    [stored, setStored] = useState(false),
    [plan, setPlan] = useState(null),
    [typed, setTyped] = useState(""),
    // The cloud vault on show when a reset was asked for.
    [doomed, setDoomed] = useState(null);
  const live = useLiveQuery(async () => {
    const [config, status, usage, egress] = await db.syncstate.bulkGet([
      "config",
      "status",
      "usage",
      "egress",
    ]);
    const notes = await db.synclog.filter((r) => !r.seen).toArray();
    const queued = await db.outbox.count();
    return { config, status, usage, egress, notes: notes.reverse(), queued };
  });
  useEffect(() => {
    if (step === "signin" && live?.config?.email)
      setEmail((v) => v || live.config.email);
  }, [step, live?.config?.email]);
  const go = (next) => {
    setError("");
    setPassword("");
    setPass("");
    setAgain("");
    setSeen(false);
    setCode(false);
    setStored(false);
    setTyped("");
    setStep(next);
  };
  // Runs one action with a progress line, and explains a failure in place.
  async function act(text, fn) {
    setError("");
    setBusy(text);
    try {
      await fn(await load());
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy("");
    }
  }
  if (!live) return null;
  const { config, status, usage, egress, notes, queued } = live;
  const on = config?.enabled === true;
  const reason = on && status?.state === "blocked" ? status.reason : null;
  const ended = reason === "cloud-reset" || reason === "cloud-changed";

  const NEXT = { new: "create", exists: "unlock", bound: null };
  const found = (r) => go(r ? NEXT[r.vault] : "signin");
  const askReset = (epoch) => {
    setDoomed(epoch);
    go("reset");
  };
  const showPlan = async (s) => {
    setBusy("Comparing this phone with the cloud…");
    setPlan(await s.preview());
    go("confirm");
  };

  const alert = error && (
    <p className="down" role="alert">
      {error}
    </p>
  );
  const cancel = (
    <button type="button" onClick={() => go(null)}>
      Cancel
    </button>
  );
  const kind = seen ? "text" : "password";
  if (busy) return <p role="status">{busy}</p>;

  if (step === "signin")
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          act("Signing in…", async (s) =>
            found(await s.connect(email.trim(), password)),
          );
        }}
      >
        {alert}
        <Field label="Email" type="email" autoComplete="username" value={email} on={setEmail} required />
        <Field label="Password" type={kind} autoComplete="current-password" value={password} on={setPassword} required />
        <Reveal seen={seen} set={setSeen} what="password" />
        <div className="links">
          <button className="primary">Sign in</button>
          {cancel}
        </div>
      </form>
    );

  if (step === "create")
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (pass.length < 12) return setError("Use at least 12 characters.");
          if (pass !== again) return setError("The two passphrases do not match.");
          if (code && !stored)
            return setError("Store the passphrase first, then tick the box.");
          act("Preparing encryption…", async (s) => {
            try {
              await s.createVault(pass);
            } catch (err) {
              if (err.code !== "passphrase") throw err;
              go("unlock");
              return setError(
                "Another phone has already set up the cloud copy. Enter its passphrase.",
              );
            }
            await showPlan(s);
          });
        }}
      >
        {alert}
        <p>
          Choose a sync passphrase. It encrypts everything before it leaves this
          phone, and you will need it on any other phone. It cannot be recovered
          if you forget it.
        </p>
        <Field
          label="Sync passphrase"
          type={kind}
          value={pass}
          on={(v) => {
            setPass(v);
            setCode(false);
          }}
        />
        <Field label="Repeat sync passphrase" type={kind} value={again} on={setAgain} />
        <Reveal seen={seen} set={setSeen} what="passphrase" />
        <button
          type="button"
          className="soft wide"
          onClick={async () => {
            const made = (await load()).generatePassphrase();
            setPass(made);
            setAgain(made);
            setSeen(true);
            setCode(true);
            setStored(false);
          }}
        >
          Generate one for me
        </button>
        {code && (
          <label className="tick">
            <input
              type="checkbox"
              checked={stored}
              onChange={(e) => setStored(e.target.checked)}
            />
            I have stored this passphrase somewhere safe
          </label>
        )}
        <div className="links">
          <button className="primary">Continue</button>
          {cancel}
        </div>
      </form>
    );

  if (step === "unlock")
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!pass) return;
          act("Checking the passphrase…", async (s) => {
            if (on) {
              await s.unlock(pass);
              return go(null);
            }
            await s.openVault(pass);
            await showPlan(s);
          });
        }}
      >
        {alert}
        {!on && (
          <p>This account already has a cloud copy. Enter its sync passphrase.</p>
        )}
        <Field label="Sync passphrase" type={kind} value={pass} on={setPass} />
        <Reveal seen={seen} set={setSeen} what="passphrase" />
        <div className="links">
          <button className="primary">Continue</button>
          {cancel}
        </div>
        <button
          type="button"
          className="wide"
          onClick={() => act("One moment…", async (s) => askReset(on ? config.epoch : s.shownEpoch()))}
        >
          Forgotten it? Reset cloud copy
        </button>
      </form>
    );

  if (step === "confirm" && plan)
    return (
      <>
        {alert}
        <table className="merge">
          <thead>
            <tr>
              <td />
              <th scope="col">Items</th>
              <th scope="col">Photos</th>
            </tr>
          </thead>
          <tbody>
            {[
              ["Only on this phone", "phone"],
              ["Only in the cloud", "cloud"],
              ["On both, the same", "same"],
              ["On both, different", "different"],
            ].map(([label, k]) => (
              <tr key={k}>
                <th scope="row">{label}</th>
                <td>{plan.items[k]}</td>
                <td>{plan.photos[k]}</td>
              </tr>
            ))}
          </tbody>
        </table>
        {plan.unreadable > 0 && (
          <p>
            {plural(plan.unreadable, "cloud entry", "cloud entries")} could not be
            read. If this phone has the same items, its versions will be sent
            instead.
          </p>
        )}
        <p>
          Turning sync on keeps the items from both sides. Where the same item
          differs, both versions are kept and one is marked for review.
        </p>
        <div className="links">
          <button
            className="primary"
            onClick={() =>
              act("Turning sync on…", async (s) => {
                await s.enable();
                go(null);
                say("Cloud sync is on");
              })
            }
          >
            Merge and turn on
          </button>
          {cancel}
        </div>
      </>
    );

  if (step === "reset")
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (typed.trim().toUpperCase() !== "RESET")
            return setError("Type RESET to confirm.");
          act("Deleting the cloud copy…", async (s) => {
            await s.resetCloud(doomed, (n) =>
              setBusy("Deleting the cloud copy · " + plural(n, "photo")),
            );
            go(null);
            say("Cloud copy deleted. Sync is off.");
          });
        }}
      >
        {alert}
        <p>
          This permanently deletes every item and photo in the cloud copy and
          turns sync off. This phone keeps everything it has. Anything that is
          only in the cloud will be lost.
        </p>
        <Field label="Type RESET to confirm" value={typed} on={setTyped} />
        <div className="links">
          <button className="down">Delete cloud copy</button>
          {cancel}
        </div>
      </form>
    );

  const review = notes.length > 0 && (
    <details className="notes">
      <summary>{plural(notes.length, "sync note")} to look at</summary>
      <ul>
        {notes.slice(0, 50).map((r) => (
          <li key={r.n}>
            {r.text} <small>{when(r.time)}</small>
          </li>
        ))}
      </ul>
      <button className="wide" onClick={() => act("Saving…", (s) => s.markSeen())}>
        Mark all as seen
      </button>
    </details>
  );

  if (!on)
    return (
      <>
        {alert}
        <p>
          Off. HoloVault works fully without it. If you turn it on, your items
          and photos are encrypted on this phone with a passphrase only you
          know, then copied to your private cloud project. The cloud can see how
          many items and photos there are, their sizes and when they change, but
          not what they are. Prices, watched cards and history are not copied.
        </p>
        <button
          className="soft wide"
          onClick={() => act("Connecting…", async (s) => found(await s.resume()))}
        >
          <Cloud /> Set up cloud sync
        </button>
        {review}
      </>
    );

  const working = status?.state === "syncing";
  const paused = status?.state === "blocked" || status?.state === "waiting";
  const line = working
    ? (STEPS[status.step] || "Syncing") +
      (status.total
        ? " · " + status.done + " of " + status.total
        : status.done
          ? " · " + status.done
          : "…")
    : paused
      ? "Paused"
      : queued
        ? plural(queued, "change") + " waiting"
        : status?.at
          ? "Up to date"
          : "Starting…";
  return (
    <>
      {alert}
      <div className="panel row" role="status">
        {paused ? <CloudOff /> : <Cloud />}
        <span className="grow">
          <b>{line}</b>
          <small>
            {status?.at ? "Last synced " + when(status.at) : "First sync not finished"}
            {paused && queued ? " · " + plural(queued, "change") + " waiting" : ""}
          </small>
        </span>
      </div>
      {paused && (
        <p className="down" role="alert">
          {WHY[status.reason] || WHY.failed}
          {status.next > Date.now() && " Next try after " + when(status.next) + "."}
        </p>
      )}
      {(status?.limits || []).map((l) => (
        <p key={l} className="down" role="alert">
          {LIMITS[l]}
        </p>
      ))}
      {["signed-out", "not-owner", "other-account"].includes(reason) && (
        <button className="primary wide" onClick={() => go("signin")}>
          Sign in again
        </button>
      )}
      {reason === "needs-passphrase" && (
        <button className="primary wide" onClick={() => go("unlock")}>
          Enter passphrase
        </button>
      )}
      {review}
      {usage && (
        <p>
          Cloud storage: {usage.items} of {usage.max_items} items ·{" "}
          {size(usage.photo_bytes)} of {size(usage.photo_budget)} photos ·{" "}
          {size(
            egress?.month === new Date().toISOString().slice(0, 7) ? egress.bytes : 0,
          )}{" "}
          downloaded this month by this phone
        </p>
      )}
      <p>
        Syncs while HoloVault is open. Nothing runs when the app is closed. Keep
        making backups: a deletion on one phone reaches the others.
      </p>
      <div className="links">
        {!ended && (
          <button
            className="soft"
            disabled={working}
            onClick={() => load().then((s) => s.syncNow())}
          >
            <RefreshCw /> Sync now
          </button>
        )}
        <button
          onClick={() =>
            act("Turning sync off…", async (s) => {
              const n = await s.turnOff();
              say(
                "Sync is off" +
                  (n ? " · " + plural(n, "change") + " not sent, kept on this phone" : ""),
              );
            })
          }
        >
          Turn sync off
        </button>
      </div>
      {!ended && !["not-owner", "other-account"].includes(reason) && (
        <button className="wide down" onClick={() => askReset(config.epoch)}>
          Reset cloud copy
        </button>
      )}
    </>
  );
}
