// Asking Claude about one photo: once, whichever screen asks. Used by the
// single-card panel (ClaudePanel.jsx) and the screen for many cards (many.js).
import {
  ask,
  ASKED,
  ClaudeError,
  EDGE,
  explain,
  loadState,
  meansFor,
  MODELS,
  QUALITY,
} from "./claude.js";
import { askServer } from "./claudeserver.js";
import { keepOutcome, keyOf, paidAnswers } from "./checks";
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
// Why the last request for a photo gave nothing, { code, said, text }, by photo and
// model. Gone with the next request that leaves for it. What may have been charged, or
// would only fail again, is also kept with the answers, so that it is still known after
// the app has closed.
const failures = new Map();
export const failureOf = (photo, model) => failures.get(keyOf(photo))?.[model];
const lasting = (f) =>
  !!f &&
  f.code !== "unchecked" &&
  ["next", "unsure"].includes(meansFor(f.code, f.said));
// Whatever the model: one that stands in the way of sending the photo unasked. A later
// refusal that cost nothing does not undo it: `spent` is then the one before.
export const spentOn = (photo) =>
  Object.values(failures.get(keyOf(photo)) || {})
    .map((f) => f.spent)
    .find(Boolean);
function fail(key, model, e) {
  const all = failures.get(key),
    f = { code: e.code || "failed", said: e.said, text: explain(e) };
  f.spent = lasting(f) ? f : all?.[model]?.spent;
  failures.set(key, { ...all, [model]: f });
}
function forget(key, model) {
  const { [model]: _, ...others } = failures.get(key) || {};
  if (Object.keys(others).length) failures.set(key, others);
  else failures.delete(key);
}
// The request on its way to a model, or to any, as a promise of its reading.
export const underWay = (photo, model) => {
  const mine = running.get(keyOf(photo)) || {};
  return (model ? mine[model] : Object.values(mine)[0])?.done;
};
const stored = (photo) => typeof keyOf(photo) === "string";
// Every answer there is for a photo, by model. Brings back what is known to have gone
// wrong with it, too. Rejects if that cannot be looked up.
async function lookUp(photo) {
  if (!stored(photo)) return { ...held(photo) };
  const key = keyOf(photo);
  try {
    const { answers, failed } = await paidAnswers(photo.id, ASKED);
    for (const [model, code] of Object.entries(failed))
      if (!failureOf(photo, model) && !underWay(photo, model))
        fail(key, model, new ClaudeError(code));
    return { ...answers, ...held(photo) };
  } catch (e) {
    throw new ClaudeError("unchecked", e);
  }
}
export const known = async (photo, model) =>
  held(photo)[model] || (await lookUp(photo))[model] || null;
// The answer of this model, or else of any other, the most capable first.
export async function knownByAny(photo, model) {
  const all = await lookUp(photo);
  for (const id of [model, ...MODELS.map((m) => m.id), ...Object.keys(all)])
    if (all[id]) return all[id];
  return null;
}
// What was wrong then and plainly is not any more, once there is someone to ask and
// the kept answers have been looked through.
export const OVER = ["no-key", "server:signed-out", "unchecked"];
// server: ask through the owner's server rather than the shell. A request or an
// answer serves both, since the question is the same.
// wanted: asked at the very moment the photo is about to leave. If nobody who asked for
// this photo wants it any more it does not, and this rejects with "unwanted". One that
// has left is seen through, and its answer kept.
export function send(photo, model, server, wanted = () => true) {
  const key = keyOf(photo);
  if (!running.has(key)) running.set(key, {});
  const mine = running.get(key);
  if (mine[model]) {
    mine[model].wants.add(wanted);
    return mine[model].done;
  }
  const wants = new Set([wanted]),
    still = () => [...wants].some((w) => w());
  const keep = (outcome) =>
    stored(photo) &&
    keepOutcome(photo.id, model, ASKED, outcome).then(
      () => true,
      () => false,
    );
  const run = async () => {
    let marked = false,
      // What an earlier try left in the photo's row for this model: that it may have
      // been charged. A try that never leaves, or is refused for nothing, keeps it.
      before;
    try {
      const had = await known(photo, model);
      if (had) return had;
      let jpeg;
      try {
        jpeg = await smaller(photo.blob, EDGE, QUALITY);
      } catch (e) {
        throw new ClaudeError("photo", e);
      }
      // Nobody who asked for it wants it any more, so it goes no further. Checked
      // again at the moment it would leave.
      if (!still()) throw new ClaudeError("unwanted");
      // Should the app be gone before the answer comes, this is what is left of it. A
      // stored photo does not leave without it: nothing would say it may have been
      // charged.
      if (stored(photo)) {
        try {
          before = await keepOutcome(photo.id, model, ASKED, {
            code: "interrupted",
          });
        } catch (e) {
          throw new ClaudeError("unmarked", e);
        }
        marked = true;
        if (before && !failureOf(photo, model)?.spent)
          fail(key, model, new ClaudeError(before));
      }
      const reading = await (server ? askServer : ask)(model, jpeg, {
        wanted: still,
      });
      held(photo)[model] = reading;
      forget(key, model);
      // `unkept`: paid for, but only in memory until the app closes.
      if (!(await keep({ reading })))
        held(photo)[model] = { ...reading, unkept: true };
      return held(photo)[model];
    } catch (e) {
      // One that never left changes nothing about what was there before.
      if (e.code !== "unwanted") fail(key, model, e);
      const spent = failureOf(photo, model)?.spent;
      if (marked || spent) await keep({ code: spent?.code ?? before });
      throw e;
    } finally {
      // Only now that the answer is held and stored.
      delete mine[model];
      if (!Object.keys(mine).length) running.delete(key);
      // The shell counts the most it could cost, then what it did cost.
      // The server's answer brings its own count.
      if (!server) loadState().catch(() => {});
    }
  };
  mine[model] = { wants };
  return (mine[model].done = run());
}
