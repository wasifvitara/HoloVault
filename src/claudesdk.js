// The one request to Claude, made with Anthropic's SDK. Only claude.js loads this
// file, and only to send a photo, so the SDK is never part of starting the app.
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import {
  carry,
  ClaudeError,
  PROMPT,
  readingFrom,
  SCHEMA,
  SYSTEM,
} from "./claude.js";
import { MAX_TOKENS } from "../supabase/functions/_shared/card.js";

const client = (timeout, wanted) =>
  new Anthropic({
    // Not a key. The Android shell holds the real one and adds it to the request.
    apiKey: "held-by-the-android-shell",
    // The SDK refuses to run in a page because a key there could be read by other
    // code. This page has no key to read, and the SDK cannot reach the network
    // from it: every request goes to the shell through `carry`.
    dangerouslyAllowBrowser: true,
    fetch: (url, init) => carry(url, init, wanted),
    baseURL: "https://api.anthropic.com",
    // A retry would be another charge. The owner can tap again.
    maxRetries: 0,
    timeout,
    openTelemetry: false,
    logLevel: "off",
  });

// JSON that was cut off makes the SDK's parser throw, which hides why Claude
// stopped. As null, the message still arrives with its stop_reason.
function format() {
  const f = jsonSchemaOutputFormat(SCHEMA);
  return {
    ...f,
    parse(text) {
      try {
        return f.parse(text);
      } catch {
        return null;
      }
    },
  };
}

// What an error from the SDK means, most specific first.
function meaning(e) {
  // Thrown by `carry`, and wrapped by the SDK as a failed connection.
  for (let c = e; c; c = c.cause) if (c instanceof ClaudeError) return c.code;
  if (e instanceof Anthropic.APIConnectionTimeoutError) return "late";
  if (e instanceof Anthropic.APIConnectionError) return "failed";
  if (e instanceof Anthropic.AuthenticationError) return "key";
  if (e instanceof Anthropic.PermissionDeniedError) return "access";
  if (e instanceof Anthropic.NotFoundError) return "model";
  if (e instanceof Anthropic.RateLimitError) return "limit";
  if (e instanceof Anthropic.APIError) {
    if (e.status === 402) return "billing";
    if (e.status === 413) return "too-large";
    return e.status >= 500 ? "down" : "rejected";
  }
  // A reply marked as a success that is not a message.
  return "schema";
}

export async function read(model, data, timeout, wanted) {
  const params = {
    model,
    // Thinking counts too. Ample for an answer of about 50 tokens, and the shell
    // sets money aside in proportion to it.
    max_tokens: MAX_TOKENS,
    system: SYSTEM,
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: { type: "base64", media_type: "image/jpeg", data },
          },
          { type: "text", text: PROMPT },
        ],
      },
    ],
    output_config: { effort: "low", format: format() },
  };
  let m;
  try {
    // No server-side fallback, which Anthropic suggests by default for when a model
    // declines: it is a beta, and the owner updates this app rarely, so the day
    // that beta is retired every photo would fail. Decided with that trade-off in
    // view. A photo that is declined is simply said to be.
    m = await client(timeout, wanted).messages.parse(params);
  } catch (e) {
    // Only an answer from Anthropic has a status: the shell's refusals do not.
    const theirs = e instanceof Anthropic.APIError && e.status;
    throw new ClaudeError(meaning(e), e, theirs ? e.apiMessage : "");
  }
  if (m.stop_reason === "refusal") throw new ClaudeError("refusal");
  if (
    m.stop_reason === "max_tokens" ||
    m.stop_reason === "model_context_window_exceeded"
  )
    throw new ClaudeError("cut");
  if (m.stop_reason === "schema_enforcement_failed")
    throw new ClaudeError("schema");
  if (m.stop_reason !== "end_turn") throw new ClaudeError("stopped");
  const reading = readingFrom(m.parsed_output, model, String(m.model || model));
  if (!reading) throw new ClaudeError("schema");
  return reading;
}
