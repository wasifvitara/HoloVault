// The only code that talks to the cloud host. Plain fetch, four storage verbs,
// database functions and one Edge Function: never upsert, signed URLs, resumable uploads or moves.
// Tokens, passwords, request bodies and the server's own words are never logged.
import { db } from "./data";

const CLOUD = typeof __CLOUD__ === "undefined" ? null : __CLOUD__;
export const configured = !!CLOUD;
// The project this build talks to. A session or binding made with another one
// is never used here.
export const origin = CLOUD?.url || "";
const SESSION = "auth:session";
const EARLY = 90000;
export const MAX_WAIT = 3600000;
// The refusals that mean a refresh token will never work again, from Supabase
// Auth's list of error codes. Any other failure may pass, so it changes nothing,
// and neither does one of these under a status that is not a refusal.
const REFUSED = [400, 401, 403];
const ENDED = new Set([
  "refresh_token_not_found",
  "refresh_token_already_used",
  "session_not_found",
  "session_expired",
  "user_banned",
]);

// code: offline | signed-out | not-owner | rate-limited | asleep | payment |
//       server | bad-request | credentials | other-account | aborted | unwanted
// `status` is the effective HTTP status; `detail` is the server's own code, or
// "late" when it was the time limit that ended the wait. `path` is the request that
// failed, which need not be the one asked for: a renewal may come first. On a 401,
// `token` is the access token that was refused.
export class CloudError extends Error {
  constructor(code, { status = 0, detail = "", wait = 0, path = "" } = {}) {
    super(code);
    this.name = "CloudError";
    this.code = code;
    this.status = status;
    this.detail = detail;
    this.wait = wait;
    this.path = path;
  }
}

// ---- Download tally -------------------------------------------------------
const month = () => new Date().toISOString().slice(0, 7);
let uncounted = 0,
  timer = null;
export async function flushEgress() {
  clearTimeout(timer);
  timer = null;
  const add = uncounted;
  if (!add) return;
  uncounted = 0;
  try {
    await db.transaction("rw", db.syncstate, async () => {
      const row = await db.syncstate.get("egress");
      const bytes = row?.month === month() ? row.bytes : 0;
      await db.syncstate.put({ id: "egress", month: month(), bytes: bytes + add });
    });
  } catch (e) {
    uncounted += add;
    throw e;
  }
}
function count(bytes) {
  uncounted += bytes;
  timer ||= setTimeout(() => flushEgress().catch(() => {}), 2000);
}
export async function egress() {
  const row = await db.syncstate.get("egress");
  return (row?.month === month() ? row.bytes : 0) + uncounted;
}

// ---- Requests -------------------------------------------------------------
// Seconds, or an HTTP date. At most an hour, whatever the server says.
export function retryAfter(text, now = Date.now()) {
  const t = String(text ?? "").trim();
  const ms = /^\d+$/.test(t)
    ? Number(t) * 1000
    : /^[A-Za-z]{3,9},? /.test(t)
      ? Date.parse(t) - now
      : 0;
  return Math.min(MAX_WAIT, Math.max(0, ms || 0));
}
function classify(status, body, headers, path) {
  // Auth puts its code in error_code, beside a numeric code.
  const detail = String(body?.error_code || body?.code || body?.error || "").slice(0, 64);
  const wait = retryAfter(headers.get("retry-after"));
  const code =
    status === 401
      ? "signed-out"
      : status === 402
        ? "payment"
        : status === 403
          ? "not-owner"
          : status === 429
            ? "rate-limited"
            : // Supabase answers 540 for a project that has been paused.
              status === 540
              ? "asleep"
              : status >= 500 || status === 408 || status === 425
                ? "server"
                : "bad-request";
  return new CloudError(code, { status, detail, wait, path });
}

// signal: once aborted, nothing further is sent, not even a retry.
// wanted: asked just before each attempt. False and that one is not made.
async function send(path, { method = "POST", token, json, bytes, ms = 20000, signal, wanted } = {}) {
  if (signal?.aborted) throw new CloudError("aborted");
  if (wanted && !wanted()) throw new CloudError("unwanted");
  const headers = { apikey: CLOUD.key };
  if (token) headers.authorization = "Bearer " + token;
  if (bytes) headers["content-type"] = "application/octet-stream";
  else if (json) headers["content-type"] = "application/json";
  const ctl = new AbortController(),
    stop = () => ctl.abort(),
    late = setTimeout(stop, ms);
  signal?.addEventListener("abort", stop);
  let res, data;
  try {
    res = await fetch(CLOUD.url + path, {
      method,
      headers,
      body: bytes || (json && JSON.stringify(json)),
      signal: ctl.signal,
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    data = new Uint8Array(await res.arrayBuffer());
  } catch {
    if (signal?.aborted) throw new CloudError("aborted");
    throw new CloudError("offline", { path, detail: ctl.signal.aborted ? "late" : "" });
  } finally {
    clearTimeout(late);
    signal?.removeEventListener("abort", stop);
  }
  count(data.length);
  if (res.ok) return data;
  let body = null;
  try {
    body = JSON.parse(new TextDecoder().decode(data));
  } catch {}
  // Storage, and nothing else, may answer 400 with the real status in the body.
  const inner = path.startsWith("/storage/") && res.status === 400 && Number(body?.statusCode);
  const e = classify(inner || res.status, body, res.headers, path);
  // Not enumerable, so that it stays out of anything that prints or copies the error.
  if (e.status === 401 && token) Object.defineProperty(e, "token", { value: token });
  throw e;
}
function parse(data) {
  if (!data.length) return null;
  try {
    return JSON.parse(new TextDecoder().decode(data));
  } catch {
    throw new CloudError("server");
  }
}

// ---- Session --------------------------------------------------------------
// Tokens from another project are forgotten here, before anything can send them.
export async function currentSession() {
  const s = await db.syncstate.get(SESSION);
  if (!s || s.origin === origin) return s || null;
  await db.syncstate.where("id").equals(SESSION).and((r) => r.origin !== origin).delete();
  return null;
}

function sessionFrom(r) {
  const { access_token, refresh_token, user } = r || {};
  if (
    typeof access_token !== "string" ||
    typeof refresh_token !== "string" ||
    !/^[0-9a-f-]{36}$/.test(user?.id || "")
  )
    throw new CloudError("server");
  const life = (Number(r.expires_in) || 3600) * 1000;
  return {
    id: SESSION,
    origin,
    access_token,
    refresh_token,
    // From this phone's clock, so a wrong clock cannot skew the lifetime.
    expires_at: Date.now() + life,
    // A short-lived token must not be refreshed before every request.
    early: Math.min(EARLY, life / 2),
    user: { id: user.id, email: String(user.email || "") },
  };
}

const logout = (token) =>
  send("/auth/v1/logout?scope=local", { token, ms: 8000 }).catch(() => {});

// owner: the only account id to accept. Another account is signed straight out
// again and the session already stored is left as it was.
export async function signIn(email, password, { owner } = {}) {
  let r;
  try {
    r = parse(
      await send("/auth/v1/token?grant_type=password", { json: { email, password } }),
    );
  } catch (e) {
    if (["bad-request", "signed-out", "not-owner"].includes(e.code))
      throw new CloudError("credentials", { status: e.status, detail: e.detail });
    throw e;
  }
  const s = sessionFrom(r);
  if (owner && s.user.id !== owner) {
    await logout(s.access_token);
    throw new CloudError("other-account");
  }
  await db.syncstate.put(s);
  return s;
}

export async function signOut() {
  const s = await currentSession();
  await db.syncstate.delete(SESSION);
  await revoke(s);
}
// For a caller that forgets more than the session: takes it out of the database
// inside the caller's transaction. The result is for `revoke`, afterwards.
export async function takeSession() {
  const s = await db.syncstate.get(SESSION);
  await db.syncstate.delete(SESSION);
  return s;
}
// Best effort, and never with a token from another project.
export const revoke = async (s) => void (s?.origin === origin && (await logout(s.access_token)));

// Shared by everyone who needs it, so no caller's signal reaches it: a token
// that was rotated but never stored would be lost.
let refreshing = null;
const refresh = () =>
  (refreshing ||= (async () => {
    const s = await currentSession();
    if (!s) throw new CloudError("signed-out");
    let next = null,
      refusal = null;
    try {
      next = sessionFrom(
        parse(
          await send("/auth/v1/token?grant_type=refresh_token", {
            json: { refresh_token: s.refresh_token },
          }),
        ),
      );
    } catch (e) {
      if (!(REFUSED.includes(e.status) && ENDED.has(e.detail))) {
        // Not a verdict on this session, so not reported as one.
        if (["bad-request", "signed-out", "not-owner"].includes(e.code))
          throw new CloudError("server", { status: e.status, wait: e.wait, path: e.path });
        throw e;
      }
      refusal = e;
    }
    if (next && next.user.id !== s.user.id) throw new CloudError("server");
    // The owner may have signed out, or in again, while this was in flight.
    const got = await db.transaction("rw", db.syncstate, async () => {
      const now = await db.syncstate.get(SESSION);
      if (now?.refresh_token !== s.refresh_token) return now;
      if (refusal) {
        await db.syncstate.delete(SESSION);
        return null;
      }
      await db.syncstate.put(next);
      return next;
    });
    if (!got) throw new CloudError("signed-out");
    return got;
  })().finally(() => {
    refreshing = null;
  }));

// Each caller stops waiting on its own signal.
async function renew(signal) {
  if (!signal) return refresh();
  if (signal.aborted) throw new CloudError("aborted");
  let stop;
  const stopped = new Promise((_, no) => {
    stop = () => no(new CloudError("aborted"));
    signal.addEventListener("abort", stop);
  });
  try {
    return await Promise.race([refresh(), stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

// options.fresh: a new query string for every attempt, the retry below included.
async function authed(path, { fresh, ...options }, again) {
  const url = () => path + (fresh ? "?fresh=" + crypto.randomUUID() : "");
  let s = await currentSession();
  if (!s) throw new CloudError("signed-out");
  if (s.expires_at - Date.now() < (s.early ?? EARLY)) s = await renew(options.signal);
  try {
    return await send(url(), { ...options, token: s.access_token });
  } catch (e) {
    if (!again.includes(e.status)) throw e;
    // Another request may have refreshed since this one was sent.
    const now = await currentSession();
    if (now?.access_token === s.access_token) await renew(options.signal);
    const next = await currentSession();
    if (!next) throw new CloudError("signed-out");
    return send(url(), { ...options, token: next.access_token });
  }
}

// ---- Calls ----------------------------------------------------------------
export const rpc = async (name, args = {}, signal) =>
  parse(await authed("/rest/v1/rpc/" + name, { json: args, signal }, [401]));

// One photo to the owner's own function, which asks Claude (src/claudeserver.js). It
// can take minutes, and it can cost money: the only repeat is the one in `authed`,
// after a 401, which the server answers before it does anything.
export const askClaude = async (body, wanted) =>
  parse(await authed("/functions/v1/ask-claude", { json: body, ms: 240000, wanted }, [401]));

const store = (path, options) => authed("/storage/v1/object" + path, options, [401, 403]);
const at = (path) => "/vault/" + path.split("/").map(encodeURIComponent).join("/");

export const upload = async (path, bytes, signal) =>
  void (await store(at(path), { bytes, ms: 90000, signal }));
// Hosted Storage's edge cache replays its last answer for a URL and token, a
// refusal included, after the truth has changed. A unique URL always misses it.
export const download = (path, signal) =>
  store("/authenticated" + at(path), { method: "GET", ms: 90000, fresh: true, signal });
export const remove = async (paths, signal) =>
  void (await store("/vault", { method: "DELETE", json: { prefixes: paths }, signal }));
export const list = async (prefix, limit = 100, offset = 0) =>
  parse(await store("/list/vault", { json: { prefix, limit, offset } }));
