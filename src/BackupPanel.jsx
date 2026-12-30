import React, { useEffect, useRef, useState } from "react";
import { Eye, EyeOff, ShieldCheck } from "lucide-react";
import {
  exportBackup,
  stageBackup,
  commitRestore,
  discardStaged,
  kindOf,
  blobSink,
  backupName,
  MIN_PASSPHRASE,
  BackupError,
} from "./backup";
import { hasNative, inApp, nativeSink } from "./native";
import { db } from "./data";

const WHY = {
  passphrase: "Wrong passphrase, or the file is damaged.",
  corrupt: "This backup is incomplete or damaged.",
  "not-backup": "That file is not a HoloVault backup.",
  newer:
    "This backup was made by a newer HoloVault. Update the app, then try again.",
  invalid: "This backup contains data HoloVault cannot read.",
  "too-large": "This older backup is too large to read on this phone.",
  space: "Not enough free space on this phone.",
  exists:
    "That file already exists, so it was left as it is. Save this backup under a new name.",
  unavailable:
    "HoloVault cannot reach Android to save the file. Close the app fully, open it and try again.",
  busy: "Another backup is still finishing. Wait a moment, then try again.",
  unconfirmed:
    "The backup could not be confirmed. If a file was saved, do not rely on it. Export again.",
  cancelled: "Cancelled.",
  failed: "Something went wrong.",
};
const explain = (e) => WHY[e?.code] || WHY.failed;
const plural = (n, word) => n + " " + word + (n === 1 ? "" : "s");

function Secret({ label, value, on, seen, autoFocus }) {
  return (
    <label>
      {label}
      <input
        type={seen ? "text" : "password"}
        value={value}
        autoFocus={autoFocus}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onChange={(e) => on(e.target.value)}
      />
    </label>
  );
}

// swap(true) holds the whole app while the vault is replaced, swap(false)
// releases it, and swap(false, text) restarts the app and then shows text.
export function Backup({ say, swap }) {
  const [step, setStep] = useState(null),
    [pass, setPass] = useState(""),
    [again, setAgain] = useState(""),
    [seen, setSeen] = useState(false),
    [progress, setProgress] = useState(null),
    [error, setError] = useState(""),
    [summary, setSummary] = useState(null),
    [owned, setOwned] = useState(0);
  const file = useRef(null),
    abort = useRef(null),
    current = useRef(null);
  current.current = step;
  useEffect(
    () => () => {
      // Closing Settings cancels anything still in flight. A swap that has
      // already started is left to finish: it is all or nothing.
      abort.current?.abort();
      if (current.current === "confirm") discardStaged().catch(() => {});
    },
    [],
  );
  const reset = () => {
    setStep(null);
    setPass("");
    setAgain("");
    setSeen(false);
    setProgress(null);
    setSummary(null);
    file.current = null;
  };
  const begin = (next) => {
    abort.current = new AbortController();
    setError("");
    setProgress(null);
    setStep(next);
    return abort.current.signal;
  };

  async function runExport(e) {
    e.preventDefault();
    if (pass.length < MIN_PASSPHRASE)
      return setError("Use at least " + MIN_PASSPHRASE + " characters.");
    if (pass !== again) return setError("The two passphrases do not match.");
    const signal = begin("exporting");
    try {
      const name = backupName();
      // The browser download is only for the test harness. In the app a missing
      // bridge is an error, never a silent change of destination.
      const sink =
        inApp() || hasNative() ? await nativeSink(name, { signal }) : blobSink();
      const r = await exportBackup(pass, sink, {
        signal,
        onProgress: (p) => {
          // Too late to cancel, even for a tap before the button disappears.
          if (p.phase === "verify") abort.current = null;
          setProgress(p);
        },
      });
      if (r.blob) {
        const a = document.createElement("a");
        a.download = name;
        a.href = URL.createObjectURL(r.blob);
        a.click();
        setTimeout(() => URL.revokeObjectURL(a.href), 60000);
      }
      say(
        "Backup saved" +
          (r.verified ? " and verified" : "") +
          " · " +
          plural(r.counts.items, "item") +
          " · " +
          plural(r.counts.photos, "photo") +
          (r.missing ? " · " + plural(r.missing, "photo") + " not on this phone left out" : "") +
          (r.damaged ? " · " + plural(r.damaged, "photo") + " may be damaged" : "") +
          (r.repaired ? " · " + plural(r.repaired, "photo link") + " repaired" : "") +
          (r.left
            ? " · " + r.left + " unusable guide or alert " + (r.left === 1 ? "entry" : "entries") + " left out"
            : ""),
      );
      reset();
    } catch (err) {
      setError(
        explain(err) +
          (err.code === "invalid" && err.message ? " " + err.message + "." : "") +
          // Unconfirmed: the file may be complete, incomplete or gone.
          (err.code === "cancelled" || err.code === "unconfirmed"
            ? ""
            : " No backup was saved.") +
          (err.left && err.code !== "unconfirmed"
            ? " An incomplete file may remain in the folder you chose. Delete it."
            : ""),
      );
      setStep("form");
    }
  }

  async function check(passphrase) {
    const signal = begin("checking");
    try {
      const s = await stageBackup(file.current, passphrase, {
        signal,
        onProgress: setProgress,
      });
      const count = await db.items.count();
      // Cancelled, or Settings closed, after the last check inside the engine.
      if (signal.aborted) {
        await discardStaged();
        throw new BackupError("cancelled");
      }
      setOwned(count);
      setSummary(s);
      setProgress(null);
      setStep("confirm");
    } catch (err) {
      setError(explain(err) + " Nothing was changed.");
      setStep(err.code === "passphrase" ? "unlock" : null);
      if (err.code !== "passphrase") reset();
    }
  }

  async function picked(f) {
    if (!f) return;
    setError("");
    file.current = f;
    let kind = null;
    try {
      kind = await kindOf(f);
    } catch {}
    if (!kind) {
      file.current = null;
      return setError(WHY["not-backup"] + " Nothing was changed.");
    }
    setPass("");
    if (kind === "hvb") setStep("unlock");
    else check("");
  }

  async function replace() {
    setError("");
    setProgress(null);
    setStep("replacing");
    const s = summary;
    swap(true);
    try {
      await commitRestore({ session: s.session, onProgress: setProgress });
      swap(false, "Restored · " + plural(s.counts.items, "item"));
    } catch (err) {
      swap(false);
      setError(explain(err) + " Nothing was changed.");
      reset();
    }
  }

  const pct = progress?.total
    ? Math.min(100, Math.round((100 * progress.done) / progress.total))
    : 0;
  const working =
    step === "exporting" || step === "checking" || step === "replacing";
  const verifying = step === "exporting" && progress?.phase === "verify";
  const status = verifying
    ? "Checking the saved file"
    : step === "exporting"
      ? progress
        ? "Encrypting " + progress.done + " of " + plural(progress.total, "item")
        : "Preparing backup…"
      : step === "checking"
        ? "Checking backup · " + pct + "%"
        : "Restoring · " + pct + "%";

  return (
    <>
      <h2>Backup</h2>
      <p>
        HoloVault stores your collection on this phone. Uninstalling or clearing
        storage deletes it. Backups are encrypted with a passphrase you choose
        and include photos and values.
      </p>
      {error &&
        (error.startsWith(WHY.cancelled) ? (
          // The owner's own choice, not a failure.
          <p role="status">{error}</p>
        ) : (
          <p className="down" role="alert">
            {error}
          </p>
        ))}
      {working && (
        <>
          <div
            className="meter"
            role="progressbar"
            aria-label={status}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={pct}
          >
            <i style={{ width: pct + "%" }} />
          </div>
          <p role="status">{status}</p>
          {step !== "replacing" && !verifying && (
            <button className="wide" onClick={() => abort.current?.abort()}>
              Cancel
            </button>
          )}
        </>
      )}
      {step === null && (
        <>
          <button className="soft wide" onClick={() => setStep("form")}>
            <ShieldCheck /> Export encrypted backup
          </button>
          <label className="file soft wide">
            Restore backup
            <input
              type="file"
              accept=".hvault,.json,application/json,application/octet-stream"
              onChange={(e) => {
                const f = e.target.files[0];
                e.target.value = "";
                picked(f);
              }}
            />
          </label>
        </>
      )}
      {step === "form" && (
        <form onSubmit={runExport}>
          <Secret label="Passphrase" value={pass} on={setPass} seen={seen} autoFocus />
          <Secret label="Repeat passphrase" value={again} on={setAgain} seen={seen} />
          <button type="button" aria-pressed={seen} onClick={() => setSeen(!seen)}>
            {seen ? <EyeOff /> : <Eye />}
            {seen ? "Hide passphrase" : "Show passphrase"}
          </button>
          <p>
            Use at least {MIN_PASSPHRASE} characters. Four unrelated words work
            well. HoloVault cannot recover a forgotten passphrase, so keep it
            somewhere safe.
          </p>
          <div className="links">
            <button className="primary">Create backup</button>
            <button type="button" onClick={reset}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {step === "unlock" && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (pass) check(pass);
          }}
        >
          <Secret
            label="Passphrase for this backup"
            value={pass}
            on={setPass}
            seen={seen}
            autoFocus
          />
          <button type="button" aria-pressed={seen} onClick={() => setSeen(!seen)}>
            {seen ? <EyeOff /> : <Eye />}
            {seen ? "Hide passphrase" : "Show passphrase"}
          </button>
          <div className="links">
            <button className="primary">Check backup</button>
            <button type="button" onClick={reset}>
              Cancel
            </button>
          </div>
        </form>
      )}
      {step === "confirm" && summary && (
        <>
          <div className="panel row">
            <ShieldCheck />
            <span className="grow">
              <b>
                {summary.created
                  ? "Backup from " +
                    new Date(summary.created).toLocaleDateString("en-AU", {
                      day: "numeric",
                      month: "short",
                      year: "numeric",
                    })
                  : "Earlier unencrypted backup"}
              </b>
              <small>
                {plural(summary.counts.items, "item")} ·{" "}
                {plural(summary.counts.photos, "photo")} · checked and complete
                {summary.left
                  ? " · " +
                    summary.left +
                    " saved guide, watch or alert " +
                    (summary.left === 1 ? "entry" : "entries") +
                    " could not be read and will be left out"
                  : ""}
              </small>
            </span>
          </div>
          <p>
            Restoring replaces the {plural(owned, "item")} on this phone with
            this backup. This cannot be undone.
          </p>
          <div className="links">
            <button className="primary" onClick={replace}>
              Replace my vault
            </button>
            <button
              onClick={() => {
                discardStaged().catch(() => {});
                reset();
              }}
            >
              Keep current vault
            </button>
          </div>
        </>
      )}
    </>
  );
}
