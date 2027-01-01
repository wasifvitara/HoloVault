// "Ask Claude": the optional, paid reader for one photo of a card. This file has
// what the page needs before anything is asked: the models, the instructions, the
// way to the shell and the words for each thing that can go wrong. Anthropic's SDK
// is in claudesdk.js, loaded only when a photo is sent. No storage and no browser
// pictures here, so it is tested in Node (test/claude.mjs).
import { base64, claude } from "./native.js";

// cost: measured, for one photo. cents: the same for a phone-size photo, in US cents.
// wear: whether what the model says about wear is used. On 25 pictures of cards
// with none, clean and again tilted and blurred, Opus reported wear on 0 and 0,
// Sonnet on 0 and 1, and Haiku on 10 and 21.
export const MODELS = [
  {
    id: "claude-opus-5-6",
    name: "Opus 5.6",
    cost: "About 1 US cent a photo",
    cents: 0.8,
    wear: true,
  },
  {
    id: "claude-sonnet-5-6",
    name: "Sonnet 5.6",
    cost: "About half a US cent a photo",
    cents: 0.4,
    wear: true,
  },
  {
    id: "claude-haiku-5-5",
    name: "Haiku 5.5",
    cost: "About a thirtieth of a US cent a photo",
    cents: 0.03,
    wear: false,
  },
];
// Falls back to the id for a model that is no longer offered.
export const modelName = (id) =>
  "Claude " +
  (MODELS.find((m) => m.id === id)?.name || id.replace(/^claude-/, ""));
// What n photos come to, in words.
export function costOf(model, n) {
  const cents = model.cents * n;
  return cents < 0.1
    ? "less than a tenth of a US cent"
    : cents >= 100
      ? "about US$" + (cents / 100).toFixed(2)
      : "about " +
        (cents < 10 ? +cents.toFixed(1) : Math.round(cents)) +
        (cents.toFixed(1) === "1.0" ? " US cent" : " US cents");
}
const KEY = "claudeModel";
export function chosenModel() {
  const id = globalThis.localStorage?.getItem(KEY);
  return MODELS.find((m) => m.id === id) || MODELS[0];
}
export const chooseModel = (id) => localStorage.setItem(KEY, id);

// ---- What is asked ---------------------------------------------------------
// The instructions, the prompt and the answer's shape are shared with the owner's
// server, which asks the same thing when the key is kept there.
import { ASKED, PROMPT, SCHEMA, SYSTEM } from "../supabase/functions/_shared/card.js";
export { ASKED, PROMPT, SCHEMA, SYSTEM };
// The photo as it is sent. Raise ASKED in the shared file with any change here.
export const EDGE = 1400,
  QUALITY = 0.85;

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
    "HoloVault was locked or not in front, so nothing was sent. Open it and try again.",
  busy: () =>
    "Another photo is still being read. Try again when it has finished.",
  "too-large": () => "This photo is too large, so Claude did not read it.",
  failed: () =>
    "The connection to Claude failed. If the photo got there, it may still be charged.",
  // Nothing came back.
  late: () => "No answer came back in time. The photo may still be charged.",
  // Kept before a photo leaves, and replaced by whatever comes of it.
  interrupted: () =>
    "HoloVault closed while Claude was reading this photo. It may still be charged, and sending it again can be charged again.",
  // Given up before it left. Not shown: whoever gave it up knows.
  unwanted: () => "This was stopped, so nothing was sent.",
  // The note that is kept before a photo leaves could not be stored.
  unmarked: () =>
    "HoloVault could not note that this photo was being sent, so nothing was sent. Check device space.",
  // The answer may be on this phone, and already paid for.
  unchecked: () =>
    "HoloVault could not check whether this photo has been read before, so nothing was sent. Close the app, open it and try again.",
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
// The same when the key is on the owner's server (claudeserver.js). A photo then has
// two steps to go, so each says how far it got and whether it may have cost anything.
const STOPPED =
    ", so the photo was not sent to Anthropic and nothing was charged.",
  UNREAD = " The photo was sent but not read, and should not be charged.",
  PAID = " The photo was sent and is charged.",
  AGAIN = " Sending it again can be charged again.";
const SERVER = {
  // It never left this phone.
  offline: () => "You are offline, so nothing was sent.",
  unreached: () =>
    "Your server could not be reached, so nothing was sent. Try again later.",
  // The server, or Supabase in front of it, stopped it.
  "signed-out": () =>
    "You are no longer signed in to your server" +
    STOPPED +
    " Sign in again in Settings.",
  "not-owner": () =>
    "The account you signed in with is not the owner of your server" +
    STOPPED +
    " Sign out in Settings, then sign in with the owner’s account.",
  budget: (e) =>
    "Not enough of this month’s Claude budget" +
    (Number.isSafeInteger(e.budget) ? " of " + dollars(e.budget) : "") +
    " is left for this model" +
    STOPPED +
    " A cheaper model or a higher budget in Settings may let it through.",
  busy: () =>
    "Your server is still reading another photo" +
    STOPPED +
    " Try again when it has finished.",
  slow_down: () =>
    "Your server was asked to read too many photos in a short time" +
    STOPPED +
    " Wait a few minutes and try again.",
  unavailable: () =>
    "Your server has no Anthropic key yet" +
    STOPPED +
    " Add the key to your Supabase project.",
  missing: () =>
    "Your server is not set up to read photos yet" +
    STOPPED +
    " That part has to be added to your Supabase project.",
  version: () =>
    "This app and your server are on different versions" +
    STOPPED +
    " Update the older of the two.",
  stuck: () =>
    "Your Supabase project’s own sign-in or database did not answer" +
    STOPPED +
    " You are still signed in. Try again in a few minutes.",
  asleep: () =>
    "Your Supabase project is paused" +
    STOPPED +
    " Wake it in the Supabase dashboard, then try again.",
  "rate-limited": () =>
    "Supabase is limiting requests to your server" +
    STOPPED +
    " Wait a few minutes and try again.",
  payment: () =>
    "Your Supabase project has reached a limit of its plan" +
    STOPPED +
    " Check it in the Supabase dashboard.",
  "too-large": () => "This photo is too large for your server" + STOPPED,
  "bad-request": () => "Your server could not accept this photo" + STOPPED,
  // Nobody can say how far it got.
  failed: () =>
    "No complete answer came back. If the photo reached Anthropic, it may still be charged." +
    AGAIN,
  late: () =>
    "No answer came back in time. The photo may still be charged." + AGAIN,
  trouble: () =>
    "Your server had a problem. If the photo reached Anthropic, it may still be charged." +
    AGAIN,
  odd: () =>
    "Your server’s answer was not one this app understands, so it was not used. The photo may still be charged." +
    AGAIN,
  // An answer that cannot be used.
  refusal: () =>
    "Claude declined to read this photo." +
    PAID +
    " Try another photo, or another model in Settings.",
  cut: () => "Claude’s answer was cut short, so it was not used." + PAID,
  schema: () =>
    "Claude’s answer was not in the form this app needs, so it was not used." +
    PAID,
  stopped: () =>
    "Claude stopped before it had finished, so the answer was not used." + PAID,
  // Anthropic's refusals.
  key: () =>
    "Anthropic did not accept the key on your server." +
    UNREAD +
    " Replace the key in your Supabase project.",
  billing: () =>
    "Anthropic reports a billing problem." +
    UNREAD +
    " Check the credit on your Anthropic account.",
  access: () =>
    "The key on your server is not allowed to use this." +
    UNREAD +
    " Check it with Anthropic.",
  model: () =>
    "This Claude model is not available to the key on your server." +
    UNREAD +
    " Choose another in Settings.",
  limit: () =>
    "Anthropic has reached a limit for the key on your server." +
    UNREAD +
    " Wait a minute, or check the spending limit on your Anthropic account.",
  size: () => "This photo is too large for Anthropic." + UNREAD,
  rejected: () => "Anthropic could not accept this request." + UNREAD,
  down: () =>
    "Claude is not available at the moment. The photo was sent but not read, and may still be charged. Try again later.",
};
for (const code of Object.keys(SERVER)) SAY["server:" + code] = SERVER[code];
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
// What a refusal means for the photos after it, when many are sent in a row.
//   "next"   it was about this photo. Another may do better; this one would not
//   "wait"   nothing was sent, and it passes by itself
//   "unsure" it may have been charged, so nobody but the owner sends it again
//   "stop"   it would be the same for every photo until the owner does something
const MEANS = {
  next: "photo unchecked too-large size bad-request refusal cut schema stopped",
  wait: "busy slow_down rate-limited locked",
  unsure: "failed late trouble odd down interrupted",
};
// said: Anthropic's own words, if any. They alone tell a rate limit, which passes in a
// moment, from a spending or usage limit, which does not.
export function meansFor(code, said = "") {
  const c = String(code).replace(/^server:/, "");
  if (c === "limit") return /^You have reached your/i.test(said) ? "stop" : "wait";
  return (
    Object.keys(MEANS).find((k) => MEANS[k].split(" ").includes(c)) ||
    (Object.hasOwn(SAY, code) ? "stop" : "unsure")
  );
}
// A plain sentence or two for the owner. Text, never markup.
export const explain = (e) =>
  (SAY[e instanceof ClaudeError ? e.code : ""] || SAY.failed)(e) +
  (e?.said ? " Anthropic said: “" + e.said + "”" : "");

// ---- The way out ---------------------------------------------------------------
// The SDK's fetch. It reaches one address, and only through the shell, which adds
// the key. The page itself cannot: its content security policy does not name the
// host. Nothing else the SDK might ask for is carried.
export const ENDPOINT = "https://api.anthropic.com/v1/messages";
// wanted   asked at the last moment: false and nothing leaves
export async function carry(
  url,
  { method, headers, body, signal } = {},
  wanted = () => true,
) {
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
  if (!wanted()) throw new ClaudeError("unwanted");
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
export async function ask(model, jpeg, { ms = WAIT, wanted } = {}) {
  const data = base64(new Uint8Array(await jpeg.arrayBuffer()));
  let sdk;
  try {
    sdk = await import("./claudesdk.js");
  } catch (e) {
    throw new ClaudeError("unloaded", e);
  }
  return sdk.read(model, data, ms, wanted);
}
