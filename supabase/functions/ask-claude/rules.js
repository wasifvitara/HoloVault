// What may be asked, what it can cost, what it did cost, and what the phone is told. No network,
// no clock and no Deno here, so test/claude-server.mjs runs all of it in Node.
//
// The money rules are those of the Android shell (android/java/Main.java: most, priced, cost,
// tokens, error, harmless), which guards the same budget when the key is on the phone. Change
// both or neither: the same test compares them.
import {
  ADDED_TOKENS,
  ASKED,
  IMAGE_TOKENS,
  LONG_PROMPT,
  MAX_TOKENS,
  MODEL_IDS,
  OTHER_PRICE,
  PRICES,
  PROMPT,
  SYSTEM,
} from "../_shared/card.js";

export const ORIGIN = "https://appassets.androidplatform.net";
export const ANTHROPIC = "https://api.anthropic.com";
export const MAX_IMAGE = 5000000;
// 192 bytes. A photo that a card can be read from is far longer.
export const MIN_IMAGE = 256;
// The image, its two neighbours and some white space. Anything longer is not read to the end.
export const MAX_BODY = MAX_IMAGE + 4096;
export const MAX_ANSWER = 1 << 20;
// Writing to the cache costs up to this many times the input price.
const CACHE_WRITE = 2;
// No count of tokens is believed above this.
const TOKENS_MAX = 1000000000;
// How Anthropic says it rejected a request, which it does before any model runs. Both must
// match, or what was set aside is kept.
export const REJECTED = [400, 401, 402, 403, 404, 413, 429];
export const REJECTIONS = [
  "invalid_request_error",
  "authentication_error",
  "billing_error",
  "permission_error",
  "not_found_error",
  "request_too_large",
  "rate_limit_error",
];

const isObject = (o) => typeof o === "object" && o !== null && !Array.isArray(o);

// ---- The request ---------------------------------------------------------------
// What the phone sent, as {model, image}, or as {status, error} why not.
export function checked(text) {
  const bad = { status: 400, error: "bad_request" };
  let o;
  try {
    o = JSON.parse(text);
  } catch {
    return bad;
  }
  if (
    !isObject(o) ||
    Object.keys(o).sort().join() !== "asked,image,model" ||
    !MODEL_IDS.includes(o.model) ||
    typeof o.image !== "string" ||
    !Number.isSafeInteger(o.asked) ||
    o.asked < 1
  )
    return bad;
  if (o.asked !== ASKED) return { status: 409, error: "version", asked: ASKED };
  if (o.image.length > MAX_IMAGE) return { status: 413, error: "too_large" };
  // The first three bytes of every JPEG, FF D8 FF, are exactly these four characters. The last
  // two, FF D9, are read from the end alone: decoding all of it would take time a worker lacks.
  // This only turns away what is plainly not a whole JPEG. Anthropic judges the rest.
  if (
    o.image.length % 4 ||
    o.image.length < MIN_IMAGE ||
    !o.image.startsWith("/9j/") ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(o.image) ||
    !atob(o.image.slice(-8)).endsWith("\xff\xd9")
  )
    return bad;
  return { model: o.model, image: o.image };
}

// The one request made, the same as src/claudesdk.js makes from the phone. format: SCHEMA as
// the SDK's own helper prepares it.
export const params = (model, image, format) => ({
  model,
  max_tokens: MAX_TOKENS,
  system: SYSTEM,
  messages: [
    {
      role: "user",
      content: [
        {
          type: "image",
          source: { type: "base64", media_type: "image/jpeg", data: image },
        },
        { type: "text", text: PROMPT },
      ],
    },
  ],
  output_config: { effort: "low", format },
});

// ---- What it costs ----------------------------------------------------------------
const bytes = (s) => new TextEncoder().encode(s).length;

// The most a request with this body can cost. Text is never more than a token a byte, and the
// image has a limit of its own.
export function most(asked, body) {
  const image = asked.messages[0].content[0].source.data;
  // The image is plain letters, so quoting it adds the two quotes and nothing else.
  const tokens = bytes(body) - (image.length + 2) + IMAGE_TOKENS + ADDED_TOKENS;
  return inUnitedStates(priced(asked.model, tokens, 0, asked.max_tokens));
}

// A workspace can be set to run only there, which costs a tenth more.
const inUnitedStates = (cost) => cost + Math.floor((cost + 9) / 10);

function priced(model, input, written, output) {
  const price = Object.hasOwn(PRICES, model) ? PRICES[model] : OTHER_PRICE;
  const tier = input + written > LONG_PROMPT ? 2 : 0;
  return (input + written * CACHE_WRITE) * price[tier] + output * price[tier + 1];
}

// JSON with every number that is not written as a whole number turned into NaN, because 1.0
// and 1 are the same once parsed. Null if it is not JSON, or if this engine cannot tell.
function strict(text) {
  try {
    return JSON.parse(text, (_, v, at) =>
      typeof v === "number" && !/^-?\d+$/.test(at?.source ?? "") ? NaN : v,
    );
  } catch {
    return null;
  }
}

// An answer of Claude's, as opposed to anything else that came with a success: a complete one
// says why it stopped.
const isMessage = (o) =>
  isObject(o) &&
  o.type === "message" &&
  Array.isArray(o.content) &&
  typeof o.stop_reason === "string" &&
  o.stop_reason !== "";

// What an answer says it cost, in nano-dollars, or null if that is not clear. If a model
// answers that was not asked, never less than was set aside.
export function cost(text, asked, aside) {
  const o = strict(text);
  const usage = o?.usage;
  if (!isMessage(o) || typeof o.model !== "string" || !isObject(usage)) return null;
  const count = (name, needed) => {
    const n = usage[name] ?? null;
    if (n === null) return needed ? NaN : 0;
    return Number.isInteger(n) && n >= 0 && n <= TOKENS_MAX ? n : NaN;
  };
  const input = count("input_tokens", true),
    read = count("cache_read_input_tokens", false),
    written = count("cache_creation_input_tokens", false),
    output = count("output_tokens", true);
  if ([input, read, written, output].some(Number.isNaN)) return null;
  // A photo and its instructions cannot come to nothing.
  if (input + read + written < 1) return null;
  let sum = priced(o.model, input + read, written, output);
  if (usage.inference_geo !== "global") sum = inUnitedStates(sum);
  return o.model === asked ? sum : Math.max(sum, aside);
}

// ---- What came back ------------------------------------------------------------------
function parsed(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

// The error an answer holds, or null if it is not Anthropic's kind of error or not complete.
function errorIn(text) {
  const o = parsed(text);
  if (!isObject(o) || o.type !== "error" || !isObject(o.error)) return null;
  const type = o.error.type;
  return typeof type === "string" && /^[a-z_]{1,40}$/.test(type) ? o.error : null;
}

// Anthropic's message if nothing in it could be part of a key, otherwise empty. Only the
// message tells a spend limit from any other bad request.
export const harmless = (s) =>
  typeof s === "string" &&
  /^[A-Za-z0-9 .,:;'"()/%$&?!+=_-]{1,300}$/.test(s) &&
  !s.toLowerCase().includes("sk-ant") &&
  !/[A-Za-z0-9_-]{20}/.test(s)
    ? s
    : "";

const UNUSABLE = {
  refusal: "refusal",
  max_tokens: "cut",
  model_context_window_exceeded: "cut",
  schema_enforcement_failed: "schema",
};

// What one exchange means. got: {status, text} of a complete answer, or null if there was none.
// Gives the cost to settle, null to keep what was set aside, and what to tell the phone.
export function outcome(got, asked, aside) {
  if (!got) return { cost: null, say: { status: "failed" } };
  if (got.status !== 200) {
    const error = errorIn(got.text);
    const type = error ? error.type : "api_error";
    return {
      cost: REJECTED.includes(got.status) && REJECTIONS.includes(type) ? 0 : null,
      say: {
        status: "anthropic",
        code: got.status,
        type,
        message: error ? harmless(error.message) : "",
      },
    };
  }
  const message = parsed(got.text);
  // Marked as a success, but not an answer of Claude's, or not all of one.
  if (!isMessage(message)) return { cost: null, say: { status: "failed" } };
  const spent = cost(got.text, asked, aside);
  if (message.stop_reason !== "end_turn")
    return {
      cost: spent,
      say: {
        status: Object.hasOwn(UNUSABLE, message.stop_reason)
          ? UNUSABLE[message.stop_reason]
          : "stopped",
      },
    };
  // As the SDK does: the first text that is JSON.
  let output = null;
  for (const block of message.content)
    if (block?.type === "text" && typeof block.text === "string") output ??= parsed(block.text);
  return {
    cost: spent,
    say: isObject(output)
      ? {
          status: "ok",
          model: typeof message.model === "string" ? message.model : asked,
          output,
        }
      : { status: "schema" },
  };
}

// ---- Settings ---------------------------------------------------------------------------
// A key for ordinary requests, or null. Not an Admin API key, which can manage the account.
export function keyFrom(text) {
  const key = (text ?? "").trim();
  return /^(?!sk-ant-admin)sk-ant-[A-Za-z0-9_-]{20,250}$/.test(key) ? key : null;
}

// Where Anthropic is. The tests put a stand-in in its place, and only on a local stack. Three
// things each rule that out on a hosted project, whatever secrets are set there:
// - SUPABASE_URL is the platform's own, cannot be set as a secret, and is always https there.
// - DENO_DEPLOYMENT_ID and SB_REGION exist only there.
// - The stand-in can only be a port of the computer that Docker runs on.
export function address(get) {
  const local =
    get("SUPABASE_URL") === "http://kong:8000" && !get("DENO_DEPLOYMENT_ID") && !get("SB_REGION");
  const port = /^[1-9]\d{3,4}$/.exec(get("CLAUDE_STAND_IN_PORT") ?? "");
  return local && port ? "http://host.docker.internal:" + port[0] : ANTHROPIC;
}
