// Asks Claude to read one photo of a card for the owner of this project, with a key that only
// this project has. The contract is in supabase/README.md, section 8.
//
// Nothing about a request or an answer is logged or stored, errors included: what goes wrong is
// told to the phone in a word. Keep console out of this folder.
import Anthropic from "@anthropic-ai/sdk";
import { jsonSchemaOutputFormat } from "@anthropic-ai/sdk/helpers/json-schema";
import { SCHEMA } from "../_shared/card.js";
import {
  address,
  checked,
  keyFrom,
  MAX_ANSWER,
  MAX_BODY,
  most,
  ORIGIN,
  outcome,
  params,
} from "./rules.js";

type Json = Record<string, unknown>;
type Answer = { status: number; text: string };

// A worker takes new requests for half of its 150 seconds on the Free plan, so each one is sure
// of 75. This leaves room for the database on either side.
const ASK_LIMIT = 60000;
const OWN_LIMIT = 8000;

const env = (name: string) => Deno.env.get(name);
const HOME = env("SUPABASE_URL")!;
// By name. A project's first secret key is called "default", unless the owner named it otherwise.
const KEYS: Record<string, string> = JSON.parse(env("SUPABASE_SECRET_KEYS")!);
const SECRET = KEYS.default ?? Object.values(KEYS)[0];

// ---- Answers ---------------------------------------------------------------------
function headers(req: Request): Record<string, string> {
  return {
    "cache-control": "no-store",
    vary: "Origin",
    ...(req.headers.get("origin") === ORIGIN && {
      "access-control-allow-origin": ORIGIN,
      "access-control-allow-methods": "POST",
      "access-control-allow-headers": "apikey, authorization, content-type",
      "access-control-max-age": "3600",
    }),
  };
}
class Refused extends Error {
  constructor(
    public status: number,
    public body: Json,
  ) {
    super();
  }
}

// ---- This project's own services --------------------------------------------------
async function own(path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(HOME + path, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(OWN_LIMIT),
    });
  } catch {
    throw new Refused(503, { error: "server" });
  }
}

// Who is asking, by the project's own Auth service: it checks the signature and the expiry,
// whatever the signing method, and that the session has not been signed out.
async function caller(req: Request): Promise<string> {
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!token) throw new Refused(401, { error: "unauthorized" });
  const r = await own("/auth/v1/user", {
    headers: { apikey: SECRET, authorization: "Bearer " + token[1] },
  });
  const user = await r.json().catch(() => null);
  if (r.ok && typeof user?.id === "string") return user.id;
  // Anything else is the service's trouble, and must not read as being signed out.
  if ([400, 401, 403, 404].includes(r.status)) throw new Refused(401, { error: "unauthorized" });
  throw new Refused(503, { error: "server" });
}

async function rpc(name: string, args: Json): Promise<Json> {
  const r = await own("/rest/v1/rpc/" + name, {
    method: "POST",
    headers: { apikey: SECRET, "content-type": "application/json" },
    body: JSON.stringify(args),
  });
  const body = await r.json().catch(() => null);
  if (!r.ok || !body) throw new Refused(503, { error: "server" });
  return body;
}

// ---- Reading no more than a limit ---------------------------------------------------
// Null if it is longer.
async function text(body: ReadableStream<Uint8Array> | null, limit: number) {
  const decoder = new TextDecoder();
  let out = "",
    size = 0;
  if (body)
    for await (const chunk of body) {
      size += chunk.length;
      if (size > limit) return null;
      out += decoder.decode(chunk, { stream: true });
    }
  return out + decoder.decode();
}

// ---- Anthropic -------------------------------------------------------------------------
// The complete answer, whatever it is, or null. What it cost is read from the answer as it
// came, so this takes it on its way to the SDK instead of from what the SDK makes of it.
async function exchange(key: string, asked: Json, body: string): Promise<Answer | null> {
  const base = address(env);
  let got: Answer | null = null;
  const client = new Anthropic({
    apiKey: key,
    authToken: null,
    baseURL: base,
    // A retry would be another charge. The owner can tap again.
    maxRetries: 0,
    timeout: ASK_LIMIT,
    openTelemetry: false,
    logLevel: "off",
    fetch: async (url: string | URL | Request, init?: RequestInit) => {
      // Only the request that money was set aside for, and only to Anthropic.
      if (String(url) !== base + "/v1/messages" || init?.body !== body)
        throw new Error("not the request that was counted");
      const r = await fetch(url, { ...init, redirect: "manual" });
      const answer = await text(r.body, MAX_ANSWER);
      if (answer === null) throw new Error("too long");
      got = { status: r.status, text: answer };
      return new Response(answer, {
        status: r.status,
        headers: { "content-type": "application/json" },
      });
    },
  });
  try {
    await client.messages.create(asked as unknown as Anthropic.MessageCreateParamsNonStreaming);
  } catch {
    // An error from Anthropic is in `got`. Without one there was no complete answer.
  }
  return got;
}

// ---- The whole of it ---------------------------------------------------------------------
async function answer(req: Request): Promise<Json> {
  if (req.method !== "POST") throw new Refused(405, { error: "method" });
  const uid = await caller(req);

  let sent: string | null;
  try {
    sent = await text(req.body, MAX_BODY);
  } catch {
    throw new Refused(400, { error: "bad_request" });
  }
  if (sent === null) throw new Refused(413, { error: "too_large" });
  const wanted = checked(sent);
  if ("error" in wanted) {
    const { status, ...body } = wanted;
    throw new Refused(status as number, body);
  }
  const key = keyFrom(env("ANTHROPIC_API_KEY"));
  if (!key) return { status: "unavailable" };

  const asked = params(wanted.model, wanted.image, jsonSchemaOutputFormat(SCHEMA as never));
  const body = JSON.stringify(asked);
  const aside = most(asked, body);
  const held = await rpc("claude_reserve", { p_uid: uid, p_model: wanted.model, p_most: aside });
  if (held.status === "not_owner") throw new Refused(403, { error: "not_owner" });
  if (held.status !== "ok") return held;

  // From here the money is counted. Nothing below may throw.
  const { cost, say } = outcome(
    await exchange(key, asked, body).catch(() => null),
    wanted.model,
    aside,
  );
  let state = held.state;
  // Settling twice changes nothing, so a lost reply can be tried again. If none gets through,
  // the amount set aside stays, and that is what the state from before says.
  for (let n = 0; n < 3; n++)
    try {
      state = await rpc("claude_settle", { p_uid: uid, p_id: held.id, p_cost: cost });
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  // Nothing should repeat the key. This holds even if something did.
  return JSON.parse(JSON.stringify({ ...say, state }).replaceAll(key, ""));
}

Deno.serve(async (req) => {
  const head = headers(req);
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: head });
  const work = answer(req);
  // So that the money is settled even if the phone has gone.
  EdgeRuntime.waitUntil(work.catch(() => {}));
  try {
    return Response.json(await work, { headers: head });
  } catch (e) {
    const known = e instanceof Refused;
    return Response.json(known ? e.body : { error: "server" }, {
      status: known ? e.status : 500,
      headers: head,
    });
  }
});
