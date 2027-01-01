// Asking Claude about one photo: once, whichever screen asks. Used by the
// single-card panel (ClaudePanel.jsx) and the screen for many cards (many.js).
import {
  ask,
  ASKED,
  ClaudeError,
  EDGE,
  explain,
  loadState,
  QUALITY,
} from "./claude.js";
import { askServer } from "./claudeserver.js";
import { keepAnswer, keyOf, paidAnswer } from "./checks";
import { smaller } from "./media";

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
export const failureOf = (photo, model) => failures.get(keyOf(photo))?.[model];
function forget(key, model) {
  const { [model]: _, ...others } = failures.get(key) || {};
  if (Object.keys(others).length) failures.set(key, others);
  else failures.delete(key);
}
export const underWay = (photo, model) => running.get(keyOf(photo))?.[model];
const stored = (photo) => typeof keyOf(photo) === "string";
export async function known(photo, model) {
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
export const OVER = ["no-key", "server:signed-out", "unchecked"];
// server: ask through the owner's server rather than the shell. A request or an
// answer serves both, since the question is the same.
export function send(photo, model, server) {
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
