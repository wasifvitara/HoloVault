// "Ask Claude": the optional, paid reader for one photo of a card. This file has
// what the page needs before anything is asked: the models, the instructions, the
// way to the shell and the words for each thing that can go wrong. Anthropic's SDK
// is in claudesdk.js, loaded only when a photo is sent. No storage and no browser
// pictures here, so it is tested in Node (test/claude.mjs).
import { base64, claude } from "./native.js";

// cost: measured, for one photo.
// wear: whether what the model says about wear is used. On 25 pictures of cards
// with none, clean and again tilted and blurred, Opus reported wear on 0 and 0,
// Sonnet on 0 and 1, and Haiku on 10 and 21.
export const MODELS = [
  {
    id: "claude-opus-5-6",
    name: "Opus 5.6",
    cost: "About 1 US cent a photo",
    wear: true,
  },
  {
    id: "claude-sonnet-5-6",
    name: "Sonnet 5.6",
    cost: "About half a US cent a photo",
    wear: true,
  },
  {
    id: "claude-haiku-5-5",
    name: "Haiku 5.5",
    cost: "About a thirtieth of a US cent a photo",
    wear: false,
  },
];
// Falls back to the id for a model that is no longer offered.
export const modelName = (id) =>
  "Claude " +
  (MODELS.find((m) => m.id === id)?.name || id.replace(/^claude-/, ""));
const KEY = "claudeModel";
export function chosenModel() {
  const id = globalThis.localStorage?.getItem(KEY);
  return MODELS.find((m) => m.id === id) || MODELS[0];
}
export const chooseModel = (id) => localStorage.setItem(KEY, id);

// ---- What is asked ---------------------------------------------------------
// Raise ASKED with any change to SYSTEM, PROMPT, SCHEMA or EDGE: answers to an
// earlier version are not used again.
export const ASKED = 1;
export const EDGE = 1400,
  QUALITY = 0.85;
export const SYSTEM =
  "You read photographs of Pokémon trading cards for a collector's catalogue. " +
  "Report what is printed on the card. The collector number is small print near " +
  "the bottom edge, such as 238/191, 4/102 or SWSH020. When something is hard to " +
  "read, give your best reading and lower the confidence; leave a field empty only " +
  "if nothing is there. In wear, list at most six things visible in this photo that " +
  'look like wear, each with where it is, such as "whitening along the top edge of ' +
  'the back", and leave the list empty if none is visible; do not grade the card or ' +
  "judge whether it is genuine.";
export const PROMPT = "Read this card.";
const text = { type: "string" };
export const SCHEMA = {
  type: "object",
  properties: {
    name: text,
    number: { ...text, description: "The part before any slash" },
    printed_total: {
      ...text,
      description: "The part after the slash, or empty",
    },
    set_name: { ...text, description: "Or empty" },
    confidence: { type: "string", enum: ["high", "medium", "low"] },
    wear: { type: "array", items: text, maxItems: 6 },
  },
  required: [
    "name",
    "number",
    "printed_total",
    "set_name",
    "confidence",
    "wear",
  ],
  additionalProperties: false,
};

// The app never shows a grade or a verdict, even if an answer has one.
const VERDICT =
  /\b(psa|bgs|cgc|sgc|beckett|grad(e|es|ed|ing)|gem|mint|genuine|authentic\w*|real|legit\w*|fake|forged|forger(y|ies)|counterfeit|replica|reprint\w*|bootleg\w*|proxy|\d+(\.\d+)?\s*\/\s*10)\b/i;
// The answer as it is kept and shown, or null if it is not one. The SDK parses
// the JSON but does not check it against the schema. asked: the model in the list
// that the photo was sent to; model: the one the answer names. Without `wear` in
// the result, nothing is known about wear, which is not the same as none seen.
export function readingFrom(out, asked, model = asked) {
  const word = (k) => typeof out[k] === "string";
  if (
    !out ||
    !["name", "number", "printed_total", "set_name"].every(word) ||
    !["high", "medium", "low"].includes(out.confidence) ||
    !Array.isArray(out.wear) ||
    !out.wear.every((w) => typeof w === "string")
  )
    return null;
  const tidy = (s, max) => s.replace(/\s+/g, " ").trim().slice(0, max);
  const number = tidy(out.number, 20).replace(/^#\s*/, ""),
    total = tidy(out.printed_total, 20).replace(/^\/\s*/, "");
  return {
    model,
    name: tidy(out.name, 100),
    // As the number box takes it.
    number: (number && total && !number.includes("/")
      ? number + "/" + total
      : number
    ).slice(0, 20),
    set: tidy(out.set_name, 100),
    confidence: out.confidence,
    ...(MODELS.find((m) => m.id === asked)?.wear && {
      wear: [...new Set(out.wear.map((w) => tidy(w, 200)))]
        .filter((w) => w && !VERDICT.test(w))
        .slice(0, 6),
    }),
  };
}

// ---- The shell's state -------------------------------------------------------
// { key, month, spent, requests, budget }, or null until the shell has answered.
let state = null;
const watching = new Set();
export const claudeState = () => state;
export function onClaudeState(fn) {
  watching.add(fn);
  return () => watching.delete(fn);
}
const whole = (n) => Number.isSafeInteger(n) && n >= 0;
function take(s) {
  if (
    typeof s?.key !== "boolean" ||
    ![s.spent, s.requests, s.budget].every(whole)
  )
    throw Error("Not a state");
  state = s;
  for (const fn of [...watching]) fn();
  return s;
}
export const loadState = async () => take(await claude("state"));
// Both may wait for the shell's own dialog, and the owner may take a while over it:
// entering the key, and confirming a higher budget.
const DIALOG = { ms: 3600000 };
export const editKey = async () => take(await claude("key", undefined, DIALOG));
export const BUDGET_MAX = 50;
export const setBudget = async (dollars) =>
  take(await claude("budget", Math.round(dollars * 100) * 1e7, DIALOG));
// The month the shell is counting, in words. It never goes back, so after a change
// of the phone's clock it need not be the calendar's.
export function monthName(month) {
  const [, y, m] = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(month) || [];
  return y
    ? new Date(+y, m - 1).toLocaleDateString("en-AU", {
        month: "long",
        year: "numeric",
      })
    : "This month";
}
export const dollars = (nano) =>
  "US$" +
  (nano / 1e9).toLocaleString("en-AU", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 4,
  });

// ---- What can go wrong ---------------------------------------------------------
const SAY = {
  // The shell's own refusals: nothing was sent.
  "no-key": () =>
    "No Claude key is set, so nothing was sent. Add one in Settings.",
  // The shell sets the most a photo could cost aside before it sends one, so some
  // money can still be left.
  budget: () =>
    "Not enough of this month’s Claude budget" +
    (state ? " of " + dollars(state.budget) : "") +
    " is left for this model, so nothing was sent. A cheaper model or a higher budget in Settings may let it through.",
  offline: () => "You are offline, so nothing was sent.",
  locked: () =>
    "HoloVault was locked, so nothing was sent. Unlock it and try again.",
  busy: () =>
    "Another photo is still being read. Try again when it has finished.",
  "too-large": () => "This photo is too large, so Claude did not read it.",
  failed: () =>
    "The connection to Claude failed. If the photo got there, it may still be charged.",
  // Nothing came back.
  late: () => "No answer came back in time. The photo may still be charged.",
  photo: () => "This photo could not be prepared, so nothing was sent.",
  unloaded: () =>
    "This part of the app could not be loaded, so nothing was sent.",
  // An answer that cannot be used.
  refusal: () =>
    "Claude declined to read this photo. Try another photo, or another model in Settings.",
  cut: () => "Claude’s answer was cut short, so it was not used.",
  schema: () =>
    "Claude’s answer was not in the form this app needs, so it was not used.",
  stopped: () =>
    "Claude stopped before it had finished, so the answer was not used.",
  // Anthropic's refusals.
  key: () => "Anthropic did not accept your key. Replace it in Settings.",
  billing: () =>
    "Anthropic reports a billing problem. Check the credit on your Anthropic account.",
  access: () => "Your key is not allowed to use this. Check it with Anthropic.",
  model: () =>
    "This Claude model is not available to your key. Choose another in Settings.",
  limit: () =>
    "Anthropic has reached a limit for your key. Wait a minute, or check the spending limit on your Anthropic account.",
  down: () => "Claude is not available at the moment. Try again later.",
  rejected: () => "Anthropic could not accept this request.",
};
// said: Anthropic's own words about a request it turned down, if the shell passed
// any on. A spending limit and an empty credit balance both come as a plain 400, and
// only these words tell them apart.
export class ClaudeError extends Error {
  constructor(code, cause, said) {
    super("Claude: " + code, { cause });
    this.name = "ClaudeError";
    this.code = code;
    this.said =
      typeof said === "string"
        ? said.replace(/\s+/g, " ").trim().slice(0, 300)
        : "";
  }
}
// A plain sentence or two for the owner. Text, never markup.
export const explain = (e) =>
  (SAY[e instanceof ClaudeError ? e.code : ""] || SAY.failed)() +
  (e?.said ? " Anthropic said: “" + e.said + "”" : "");

// ---- The way out ---------------------------------------------------------------
// The SDK's fetch. It reaches one address, and only through the shell, which adds
// the key. The page itself cannot: its content security policy does not name the
// host. Nothing else the SDK might ask for is carried.
export const ENDPOINT = "https://api.anthropic.com/v1/messages";
export async function carry(url, { method, headers, body, signal } = {}) {
  if (
    String(url) !== ENDPOINT ||
    String(method).toUpperCase() !== "POST" ||
    typeof body !== "string"
  )
    throw new ClaudeError("rejected");
  const h = new Headers(headers);
  const message = {
    beta: false,
    version: h.get("anthropic-version") || "",
    betas: h.get("anthropic-beta") || "",
    body,
  };
  // The SDK's own time limit ends the wait, through the signal.
  const r = await claude("send", JSON.stringify(message), {
    ms: WAIT + 5000,
    signal,
  });
  try {
    take(r.state);
  } catch {
    // A reply is worth reading whatever its totals look like.
  }
  if (!r.status)
    throw new ClaudeError(Object.hasOwn(SAY, r.error) ? r.error : "failed");
  const out = new Headers({ "content-type": "application/json" });
  if (r.requestId) out.set("request-id", r.requestId);
  if (r.retryAfter) out.set("retry-after", r.retryAfter);
  return new Response(r.body, { status: r.status, headers: out });
}
// How long to wait for an answer.
export const WAIT = 180000;

// Sends one prepared JPEG, which is charged for, and resolves with the reading.
// Rejects with a ClaudeError.
export async function ask(model, jpeg, { ms = WAIT } = {}) {
  const data = base64(new Uint8Array(await jpeg.arrayBuffer()));
  let sdk;
  try {
    sdk = await import("./claudesdk.js");
  } catch (e) {
    throw new ClaudeError("unloaded", e);
  }
  return sdk.read(model, data, ms);
}
