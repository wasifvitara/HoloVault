// Message channel to the Android shell. Absent in the browser test harness.
//
// Export protocol. Strings only. <sid> is 32 lowercase hex characters that JS
// picks at random for each export; every command and reply carries it.
//   -> export:<sid>:begin:<file name>    <- export:<sid>:ready
//                                        <- export:<sid>:cancelled
//   -> export:<sid>:chunk:<n>:<base64>   <- export:<sid>:ack:<n>
//   -> export:<sid>:end:<bytes>          <- export:<sid>:done:<bytes>:<sha256>
//   -> export:<sid>:abort                <- export:<sid>:aborted[:left]
//   any step                             <- export:<sid>:error:<reason>[:left]
// n counts from 0 and each chunk waits for its ack. cancelled, done, aborted
// and error end the session. ":left" means a file this export created could not
// be deleted, so an incomplete one may remain in the chosen folder. Only that
// reply sets `left` on an error or an abort() result.
// If the end or an abort goes unanswered, or Android's done is not the answer
// expected, JS cannot tell whether a complete file was saved. That is
// BackupError("unconfirmed"), never "failed" and never with `left`.
// Reasons: name, busy, open, exists (the chosen file already has content and
// was not touched), bad, sequence, data, size, queue, space, io, verify.
// Android ignores commands for a session that is not current, except a begin,
// which it refuses with "busy" while another export is open.
//
// Security settings:
//   -> security:get:<rid>            <- security:state:<rid>:<json>
//   -> security:set:<rid>:<json>     <- security:state:<rid>:<json>
// <rid> is 16 lowercase hex characters that JS picks at random for each
// request. Only the reply with the same one answers it, so a late reply to a
// request that timed out is ignored. Android ignores a request without one.
// State is {"lock":60,"screenshots":false,"secure":true}. lock is in seconds:
// 0, 60, 300, or -1 for only on a fresh start. An invalid change is ignored
// and still answered with the state in force.
//
// Claude, the optional paid card reader (src/claude.js). The key is never in the
// page: the shell holds it, makes the one HTTPS request and keeps the total.
//   -> claude:state:<rid>            <- claude:state:<rid>:<state>
//   -> claude:key:<rid>              <- claude:key:<rid>:<state>
//   -> claude:budget:<rid>:<n>       <- claude:budget:<rid>:<state>
//   -> claude:send:<rid>:<json>      <- claude:send:<rid>:<json>
// key opens the shell's own dialog and is answered once that has closed. So is a
// budget above the present one, which the owner confirms there. A change that is
// refused is answered with the state as it was. State is
// {"key":true,"month":"2027-01","spent":0,"requests":0,"budget":5000000000},
// money in whole nano-dollars (1e-9 US dollars).
// The shell sends only the one request this app makes and refuses any other with
// "failed". test/claude.mjs pins what it accepts.
//   send     {"beta":false,"version":"...","betas":"","body":"<request body>"}
//   answer   {"status":200,"requestId":"","retryAfter":"","body":"","state":{}}
//            With any status but 200 the shell writes the body itself,
//            {"type":"error","error":{"type":"...","message":"..."}}. message is
//            Anthropic's own if that is safe to show (plain, at most 300
//            characters, nothing like a key), else empty. retryAfter is empty, and
//            so is requestId unless it looks like one.
//            or, when no answer came from Anthropic, {"status":0,"error":...,
//            "state":{}} with no-key, budget, offline, locked, busy, too-large
//            or failed
//
// One-way messages with no answer:
//   -> haptic                        a short confirmation the owner can feel
import { BackupError } from "./hvb.js";

let port = null;
const listeners = new Set();
window.addEventListener("message", (e) => {
  if (e.data !== "vault" || !e.ports.length || port) return;
  port = e.ports[0];
  port.onmessage = (m) => {
    for (const fn of [...listeners]) fn(String(m.data));
  };
  window.dispatchEvent(new Event("connected"));
});

export const hasNative = () => !!port;
export const post = (message) => port?.postMessage(message);
// Whether the Android shell is listening.
export const hasPort = () => !!port;

// Calls fn with every message from Android. Returns a function that stops it.
// A listener that throws cannot disturb the others, including an export.
export function subscribe(fn) {
  const listen = (text) => {
    try {
      fn(text);
    } catch (e) {
      console.error(e);
    }
  };
  listeners.add(listen);
  return () => listeners.delete(listen);
}

const randomHex = (bytes) =>
  Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");

// Posts one message that carries a new <rid> and resolves with the JSON of the
// reply that carries the same one. `to` and `from` are the words before the id.
function request(to, from, rest, ms, signal) {
  return new Promise((resolve, reject) => {
    if (!port) return reject(new Error("Android bridge unavailable"));
    if (signal?.aborted) return reject(signal.reason);
    const id = randomHex(8);
    const head = from + ":" + id + ":";
    const end = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      stop();
    };
    const cancel = () => {
      end();
      reject(signal.reason);
    };
    const stop = subscribe((text) => {
      if (!text.startsWith(head)) return;
      end();
      try {
        resolve(JSON.parse(text.slice(head.length)));
      } catch (e) {
        reject(e);
      }
    });
    const timer = setTimeout(() => {
      end();
      reject(new Error("Android did not respond"));
    }, ms);
    signal?.addEventListener("abort", cancel);
    post(to + ":" + id + (rest === undefined ? "" : ":" + rest));
  });
}

// Reads the security settings, or applies `change` ({ lock, screenshots })
// first, and resolves with the state Android replies with.
export const security = (change, ms = 5000) =>
  request(
    change ? "security:set" : "security:get",
    "security:state",
    change && JSON.stringify(change),
    ms,
  );

// verb: "state", "key", "budget" or "send", with what follows the id, if anything.
export const claude = (verb, rest, { ms = 5000, signal } = {}) =>
  request("claude:" + verb, "claude:" + verb, rest, ms, signal);

export function base64(bytes) {
  let s = "";
  for (let o = 0; o < bytes.length; o += 32768)
    s += String.fromCharCode.apply(null, bytes.subarray(o, o + 32768));
  return btoa(s);
}

// True on the app's own origin, where an export must go through Android.
export const inApp = () =>
  globalThis.location?.hostname === "appassets.androidplatform.net";

// The reply that ends a session early, as an error.
function failure(text) {
  if (text === "cancelled") return new BackupError("cancelled");
  const [, reason, left] = /^error:([a-z]+)(:left)?$/.exec(text) || [];
  const e = new BackupError(
    reason === "space" || reason === "exists" ? reason : "failed",
    "Android: " + (reason || text.slice(0, 40)),
  );
  if (left) e.left = true;
  return e;
}

const unconfirmed = (message) => new BackupError("unconfirmed", message);

let exporting = false;

// A backup sink that streams to a document the owner picks in the system
// file dialog. Android re-reads the finished file and compares hashes.
// abort() resolves with { left }, true when Android says an incomplete file may
// remain, and rejects with "unconfirmed" when the outcome is not known.
export async function nativeSink(
  name,
  { signal, openMs = 600000, ackMs = 60000, doneMs = 300000, abortMs = 10000 } = {},
) {
  if (!port) throw new BackupError("unavailable", "Android bridge unavailable");
  if (exporting) throw new BackupError("busy", "Another export is still running");
  if (signal?.aborted) throw new BackupError("cancelled");
  exporting = true;
  const head = "export:" + randomHex(16) + ":";
  let waiting = null, // the one reply expected next
    fault = null, // a failure that arrived while nothing was waiting
    over = false,
    aborting = null,
    answered = null,
    n = 0,
    bytes = 0;

  const finish = () => {
    over = true;
    exporting = false;
    stop();
  };
  const settle = (error, value) => {
    const w = waiting;
    waiting = null;
    if (w) {
      clearTimeout(w.timer);
      if (error) w.reject(error);
      else w.resolve(value);
    } else if (error) fault ||= error;
  };
  const stop = subscribe((all) => {
    if (over || !all.startsWith(head)) return;
    const text = all.slice(head.length);
    if (/^(cancelled$|aborted|error:)/.test(text)) {
      finish();
      if (answered) answered({ left: text.endsWith(":left") });
      else settle(failure(text));
    } else if (text.startsWith("done:")) {
      // Android has let go of the file, so nothing can delete it any more.
      finish();
      if (answered) return answered(null);
      try {
        settle(null, waiting.match(text));
      } catch {
        settle(unconfirmed("Android's confirmation was not the one expected"));
      }
    } else if (!answered)
      try {
        if (!waiting) throw new BackupError("failed", "Unexpected reply");
        settle(null, waiting.match(text));
      } catch (e) {
        settle(e);
      }
  });

  // Sends one command and waits for the reply that `match` accepts. match
  // throws for any other: a repeated or stray reply never stands in for it.
  const ask = (command, match, ms, late = "failed") =>
    new Promise((resolve, reject) => {
      if (fault) return reject(fault);
      if (over || aborting || waiting)
        return reject(new BackupError("failed", "Export is not ready"));
      const timer = setTimeout(
        () => settle(new BackupError(late, "Android did not respond")),
        ms,
      );
      waiting = { match, resolve, reject, timer };
      post(head + command);
    });

  const abort = () => {
    if (over) return aborting || Promise.resolve({ left: false });
    return (aborting ||= new Promise((resolve, reject) => {
      settle(new BackupError("cancelled"));
      const timer = setTimeout(() => {
        finish();
        reject(unconfirmed("Android did not confirm the cancel"));
      }, abortMs);
      answered = (r) => {
        clearTimeout(timer);
        if (r) resolve(r);
        else reject(unconfirmed("Android finished before the cancel"));
      };
      post(head + "abort");
    }));
  };

  const cancel = () => settle(new BackupError("cancelled"));
  signal?.addEventListener("abort", cancel);
  try {
    await ask(
      "begin:" + name,
      (t) => {
        if (t !== "ready") throw new BackupError("failed", "Unexpected reply");
      },
      openMs,
    );
  } catch (e) {
    // Gave up on the save dialog: a late choice must not start an export.
    if ((await abort()).left) e.left = true;
    throw e;
  } finally {
    signal?.removeEventListener("abort", cancel);
  }

  return {
    async write(b) {
      const seq = n++;
      await ask(
        "chunk:" + seq + ":" + base64(b),
        (t) => {
          if (t !== "ack:" + seq)
            throw new BackupError("failed", "Android acknowledged out of order");
        },
        ackMs,
      );
      bytes += b.length;
    },
    close() {
      return ask(
        "end:" + bytes,
        (t) => {
          const [, size, hash] = /^done:(\d+):([0-9a-f]{64})$/.exec(t) || [];
          if (!hash)
            throw new BackupError("failed", "Android sent no valid checksum");
          if (size !== String(bytes))
            throw new BackupError("failed", "Saved size does not match");
          return { bytes, sha256: hash, verified: true };
        },
        doneMs,
        "unconfirmed",
      );
    },
    abort,
  };
}
