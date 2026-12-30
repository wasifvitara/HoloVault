// The only code that talks to the cloud host. Plain fetch, four storage verbs
// and one function call: never upsert, signed URLs, resumable uploads or moves.
// Tokens, passwords and request bodies are never logged.
import { db } from "./data";

const CLOUD = typeof __CLOUD__ === "undefined" ? null : __CLOUD__;
export const configured = !!CLOUD;
const SESSION = "auth:session";
const EARLY = 90000;

// code: offline | signed-out | not-owner | rate-limited | asleep | payment |
//       server | bad-request | credentials | other-account
// `status` is the effective HTTP status; `detail` is the server's own code.
export class CloudError extends Error {
  constructor(code, { status = 0, detail = "", message = "", wait = 0 } = {}) {
    super(message || code);
    this.name = "CloudError";
    this.code = code;
    this.status = status;
    this.detail = detail;
    this.wait = wait;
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
function classify(status, body, headers) {
  const detail = String(body?.code || body?.error_code || body?.error || "");
  const wait = Math.max(0, Number(headers.get("retry-after")) || 0) * 1000;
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
              : status >= 500
                ? "server"
                : "bad-request";
  return new CloudError(code, {
    status,
    detail,
    wait,
    message: String(body?.message || body?.msg || "").slice(0, 300),
  });
}

async function send(path, { method = "POST", token, json, bytes, ms = 20000 } = {}) {
  const headers = { apikey: CLOUD.key };
  if (token) headers.authorization = "Bearer " + token;
  if (bytes) headers["content-type"] = "application/octet-stream";
  else if (json) headers["content-type"] = "application/json";
  let res, data;
  try {
    res = await fetch(CLOUD.url + path, {
      method,
      headers,
      body: bytes || (json && JSON.stringify(json)),
      signal: AbortSignal.timeout(ms),
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
      referrerPolicy: "no-referrer",
    });
    data = new Uint8Array(await res.arrayBuffer());
  } catch {
    throw new CloudError("offline");
  }
  count(data.length);
  if (res.ok) return data;
  let body = null;
  try {
    body = JSON.parse(new TextDecoder().decode(data));
  } catch {}
  // Storage may answer HTTP 400 with the real status inside the body.
  throw classify(Number(body?.statusCode) || res.status, body, res.headers);
}
function parse(data) {
  if (!data.length) return null;
  try {
    return JSON.parse(new TextDecoder().decode(data));
  } catch {
    throw new CloudError("server", { message: "Unreadable answer" });
  }
}

// ---- Session --------------------------------------------------------------
export const currentSession = async () => (await db.syncstate.get(SESSION)) || null;

function sessionFrom(r) {
  const { access_token, refresh_token, user } = r || {};
  if (
    typeof access_token !== "string" ||
    typeof refresh_token !== "string" ||
    !/^[0-9a-f-]{36}$/.test(user?.id || "")
  )
    throw new CloudError("server", { message: "Unreadable answer" });
  return {
    id: SESSION,
    access_token,
    refresh_token,
    // From this phone's clock, so a wrong clock cannot skew the lifetime.
    expires_at: Date.now() + (Number(r.expires_in) || 3600) * 1000,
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
  if (s) await logout(s.access_token);
}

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
      // Only an outright refusal ends the session. Anything else may pass.
      if (!["bad-request", "signed-out", "not-owner"].includes(e.code)) throw e;
      refusal = e;
    }
    // The owner may have signed out, or in again, while this was in flight.
    const got = await db.transaction("rw", db.syncstate, async () => {
      const now = await db.syncstate.get(SESSION);
      if (now?.refresh_token !== s.refresh_token) return now;
      if (refusal || next.user.id !== s.user.id) {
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

// options.fresh: a new query string for every attempt, the retry below included.
async function authed(path, { fresh, ...options }, again) {
  const url = () => path + (fresh ? "?fresh=" + crypto.randomUUID() : "");
  let s = await currentSession();
  if (!s) throw new CloudError("signed-out");
  if (s.expires_at - Date.now() < EARLY) s = await refresh();
  try {
    return await send(url(), { ...options, token: s.access_token });
  } catch (e) {
    if (!again.includes(e.status)) throw e;
    // Another request may have refreshed since this one was sent.
    const now = await currentSession();
    if (now?.access_token === s.access_token) await refresh();
    const next = await currentSession();
    if (!next) throw new CloudError("signed-out");
    return send(url(), { ...options, token: next.access_token });
  }
}

// ---- Calls ----------------------------------------------------------------
export const rpc = async (name, args = {}) =>
  parse(await authed("/rest/v1/rpc/" + name, { json: args }, [401]));

const store = (path, options) => authed("/storage/v1/object" + path, options, [401, 403]);
const at = (path) => "/vault/" + path.split("/").map(encodeURIComponent).join("/");

export const upload = async (path, bytes) =>
  void (await store(at(path), { bytes, ms: 90000 }));
// Hosted Storage's edge cache replays its last answer for a URL and token, a
// refusal included, after the truth has changed. A unique URL always misses it.
export const download = (path) =>
  store("/authenticated" + at(path), { method: "GET", ms: 90000, fresh: true });
export const remove = async (paths) =>
  void (await store("/vault", { method: "DELETE", json: { prefixes: paths } }));
export const list = async (prefix, limit = 100, offset = 0) =>
  parse(await store("/list/vault", { json: { prefix, limit, offset } }));
