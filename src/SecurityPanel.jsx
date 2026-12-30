import React, { useEffect, useState } from "react";
import { ShieldCheck, ShieldOff } from "lucide-react";
import { hasNative, security } from "./native";

const LOCKS = [
  [0, "Immediately"],
  [60, "1 minute"],
  [300, "5 minutes"],
  [-1, "Only at start"],
];

export function Security({ say }) {
  const [native, setNative] = useState(hasNative),
    [state, setState] = useState(null),
    [error, setError] = useState("");
  useEffect(() => {
    const connected = () => setNative(true);
    window.addEventListener("connected", connected);
    return () => window.removeEventListener("connected", connected);
  }, []);
  useEffect(() => {
    if (!native) return;
    let live = true;
    security().then(
      (s) => live && setState(s),
      () => live && setError("Security settings could not be loaded."),
    );
    return () => {
      live = false;
    };
  }, [native]);

  async function apply(change) {
    setError("");
    try {
      const s = await security(change);
      setState(s);
      if (Object.keys(change).some((k) => s[k] !== change[k]))
        say("Security setting not changed");
    } catch {
      setError("Android did not confirm the change. Reopen Settings to check.");
    }
  }

  if (!native)
    return (
      <>
        <h2>Security</h2>
        <p>Available in the Android app.</p>
      </>
    );
  const blocked = !!state && !state.screenshots;
  return (
    <>
      <h2>Security</h2>
      {error && (
        <p className="down" role="alert">
          {error}
        </p>
      )}
      {state?.secure === false && (
        <p>
          Set a screen lock in Android settings so HoloVault can lock your
          collection.
        </p>
      )}
      <p id="lock-after">Lock after</p>
      <div className="tabs choices" role="group" aria-labelledby="lock-after">
        {LOCKS.map(([lock, label]) => (
          <button
            key={lock}
            className={state?.lock === lock ? "active" : ""}
            aria-pressed={state?.lock === lock}
            disabled={!state}
            onClick={() => apply({ lock })}
          >
            {label}
          </button>
        ))}
      </div>
      <button
        className="panel row"
        aria-pressed={blocked}
        disabled={!state}
        onClick={() => apply({ screenshots: blocked })}
      >
        {blocked ? <ShieldCheck /> : <ShieldOff />}
        <span className="grow">Block screenshots and screen recording</span>
        {state && <small aria-hidden="true">{blocked ? "On" : "Off"}</small>}
      </button>
    </>
  );
}
