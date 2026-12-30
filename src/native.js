// Message channel to the Android shell. Absent in the browser test harness.
//
// Export protocol (strings only, every chunk numbered and acknowledged):
//   -> export:begin:<file name>      <- export:ready | export:cancelled
//   -> export:chunk:<n>:<base64>     <- export:ack:<n>
//   -> export:end:<bytes>            <- export:done:<bytes>:<sha256>
//   -> export:abort
//   any step                         <- export:error:<reason>
//
// Security settings:
//   -> security:get                  <- security:state:<json>
//   -> security:set:<json>           <- security:state:<json>
// State is {"lock":60,"screenshots":false,"secure":true}. lock is in seconds:
// 0, 60, 300, or -1 for only on a fresh start. An invalid change is ignored
// and still answered with the state in force.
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

const STATE = "security:state:";
let asking = Promise.resolve();
// Reads the security settings, or applies `change` ({ lock, screenshots })
// first, and resolves with the state Android replies with. Replies carry no
// request ID, so calls run one at a time.
export function security(change, ms = 5000) {
  const ask = () =>
    new Promise((resolve, reject) => {
      if (!port) return reject(new Error("Android bridge unavailable"));
      const stop = subscribe((text) => {
        if (!text.startsWith(STATE)) return;
        clearTimeout(timer);
        stop();
        try {
          resolve(JSON.parse(text.slice(STATE.length)));
        } catch (e) {
          reject(e);
        }
      });
      const timer = setTimeout(() => {
        stop();
        reject(new Error("Android did not respond"));
      }, ms);
      post(change ? "security:set:" + JSON.stringify(change) : "security:get");
    });
  const answer = asking.then(ask);
  asking = answer.catch(() => {});
  return answer;
}

// The next message that `match` accepts. match returns a value to resolve
// with, or undefined to keep waiting.
function reply(match, ms) {
  return new Promise((resolve, reject) => {
    const done = (fn, v) => {
      clearTimeout(timer);
      listeners.delete(listen);
      fn(v);
    };
    const listen = (text) => {
      if (text.startsWith("export:error:")) {
        const why = text.slice(13);
        return done(
          reject,
          new BackupError(why === "space" ? "space" : "failed", "Android: " + why),
        );
      }
      let v;
      try {
        v = match(text);
      } catch (e) {
        return done(reject, e);
      }
      if (v !== undefined) done(resolve, v);
    };
    const timer = setTimeout(
      () => done(reject, new BackupError("failed", "Android did not respond")),
      ms,
    );
    listeners.add(listen);
  });
}

function base64(bytes) {
  let s = "";
  for (let o = 0; o < bytes.length; o += 32768)
    s += String.fromCharCode.apply(null, bytes.subarray(o, o + 32768));
  return btoa(s);
}

// A backup sink that streams to a document the owner picks in the system
// file dialog. Android re-reads the finished file and compares hashes.
export async function nativeSink(name) {
  if (!port) throw new BackupError("failed", "Android bridge unavailable");
  const opened = reply((t) => {
    if (t === "export:ready") return true;
    if (t === "export:cancelled") throw new BackupError("cancelled");
  }, 600000);
  post("export:begin:" + name);
  await opened;
  let n = 0,
    bytes = 0,
    open = true;
  return {
    async write(b) {
      const seq = n++;
      const acked = reply((t) => {
        if (!t.startsWith("export:ack:")) return;
        // A repeated or stray acknowledgement must never stand in for this one.
        if (t !== "export:ack:" + seq)
          throw new BackupError("failed", "Android acknowledged out of order");
        return true;
      }, 60000);
      post("export:chunk:" + seq + ":" + base64(b));
      await acked;
      bytes += b.length;
    },
    async close() {
      const finished = reply((t) => {
        if (!t.startsWith("export:done:")) return;
        const [, size, hash] =
          /^(\d+):([0-9a-f]{64})$/.exec(t.slice(12)) || [];
        if (!hash)
          throw new BackupError("failed", "Android sent no valid checksum");
        if (+size !== bytes)
          throw new BackupError("failed", "Saved size does not match");
        return { bytes, sha256: hash, verified: true };
      }, 300000);
      post("export:end:" + bytes);
      const receipt = await finished;
      open = false;
      return receipt;
    },
    async abort() {
      if (open) post("export:abort");
      open = false;
    },
  };
}
