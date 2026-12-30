// Message channel to the Android shell. Absent in the browser test harness.
//
// Export protocol (strings only, every chunk numbered and acknowledged):
//   -> export:begin:<file name>      <- export:ready | export:cancelled
//   -> export:chunk:<n>:<base64>     <- export:ack:<n>
//   -> export:end:<bytes>            <- export:done:<bytes>:<sha256>
//   -> export:abort
//   any step                         <- export:error:<reason>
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
        const [size, hash] = t.slice(12).split(":");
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
