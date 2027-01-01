// "Ask Claude" with the key on the owner's server: the same question about the same
// photo, asked through one function on his own Supabase project. It uses the session
// that cloud sync uses, and only the session: signing in here leaves everything else
// sync keeps alone. Nothing is sent to the cloud host without a session, except by
// signing in, and the code that could (cloud.js) is not loaded before it is needed.
import { useSyncExternalStore } from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { db } from "./data";
import { ASKED, ClaudeError, readingFrom } from "./claude.js";
import { base64 } from "./native.js";

// ---- Where the key is kept -----------------------------------------------------
// "server", "phone", or null until the owner has chosen. A session made for sync is
// not a choice: photos must not start going through the server because of it.
const CLOUD = typeof __CLOUD__ === "undefined" ? null : __CLOUD__;
export const configured = !!CLOUD;
const PLACE = "claudePlace";
export function chosenPlace() {
  if (!configured) return "phone";
  const at = localStorage.getItem(PLACE);
  return at === "server" || at === "phone" ? at : null;
}
export const choosePlace = (at) => localStorage.setItem(PLACE, at);

// The client for the cloud host. Like sync, it is fetched only once it has work to do.
const client = () =>
  import("./cloud").catch((cause) => {
    throw Object.assign(Error("Not loaded", { cause }), { code: "unloaded" });
  });

// ---- What the server last said -----------------------------------------------------
function store(value) {
  const watching = new Set();
  const get = () => value;
  const watch = (fn) => {
    watching.add(fn);
    return () => watching.delete(fn);
  };
  return {
    get,
    set(next) {
      value = next;
      for (const fn of [...watching]) fn();
    },
    use: () => useSyncExternalStore(watch, get),
  };
}
// { month, spent, requests, budget }, money in whole nano-dollars, or null.
const totals = store(null);
export const useTotals = totals.use;
const whole = (n) => Number.isSafeInteger(n) && n >= 0;
function take(s) {
  if (!s || ![s.spent, s.requests, s.budget].every(whole))
    throw Error("Not the totals");
  totals.set(s);
  return s;
}

// ---- The account ---------------------------------------------------------------------
// Set when the server turns a session down: { token } is the one it would not have,
// if it is still stored. A newer one is worth trying.
const ended = store(null);
// Goes up when the owner signs out here, or in again: what was asked before that has
// nothing to say about the session there is now.
let turn = 0;
// run(cloud)   every call goes through here, so that whichever notices says so to all
async function call(run) {
  const cloud = await client(),
    mine = turn;
  try {
    return await run(cloud);
  } catch (e) {
    if (e?.code === "signed-out") {
      const token = (await db.syncstate.get(SESSION))?.access_token;
      // A session that has taken its place since was not refused.
      if (mine === turn && (!token || token === e.token)) ended.set({ token });
    }
    throw e;
  }
}
// A read only, as a live query must be. Sync's own code clears away what belongs to
// another project.
const SESSION = "auth:session";
const ours = (row) => (row && row.origin === CLOUD?.url ? row : null);
const look = async () => {
  if (!configured) return null;
  const [session, config] = await db.syncstate.bulkGet([SESSION, "config"]);
  return { session: ours(session), config };
};
export function useAccount() {
  const at = useLiveQuery(look),
    over = ended.use();
  const { session, config } = at || {};
  return {
    ready: at !== undefined,
    signedIn: !!session && session.access_token !== over?.token,
    ended: !!over,
    email: session?.user.email || config?.email || "",
    sync: config?.enabled ? "on" : config?.paused ? "paused" : "off",
  };
}

// Sync that is on has to notice: it waits for a sign-in, or has just lost one. Off or
// paused, its code is not even loaded.
async function tellSync() {
  if (!(await db.syncstate.get("config"))?.enabled) return;
  import("./sync").then((s) => void s.syncNow()).catch(() => {});
}

// Resolves with whether the totals are known too. While sync is on or paused, only
// the account it was set up with is accepted, as sync itself would have it.
export async function signIn(email, password) {
  const cloud = await client(),
    config = ours(await db.syncstate.get("config")),
    owner = (config?.enabled || config?.paused) && config.owner;
  await cloud.signIn(email, password, { owner: owner || undefined });
  turn++;
  ended.set(null);
  totals.set(null);
  await tellSync();
  try {
    await loadTotals();
    return true;
  } catch (e) {
    if (e.code !== "not-owner") return false;
    // Of no use to anyone, and sync would trip over it later.
    if (!owner) await cloud.signOut();
    throw e;
  }
}
export async function signOut() {
  const cloud = await client(),
    session = await cloud.takeSession();
  turn++;
  ended.set(null);
  totals.set(null);
  await tellSync();
  // Best effort, and it can take a while without a connection.
  void cloud.revoke(session);
}

export const loadTotals = () =>
  call(async (cloud) => take(await cloud.rpc("claude_state")));
export const setServerBudget = (dollars) =>
  call(async (cloud) =>
    take(
      await cloud.rpc("claude_set_budget", {
        p_budget: Math.round(dollars * 100) * 1e7,
      }),
    ),
  );

// ---- One photo ------------------------------------------------------------------------
// What a failed request means for the photo. Only when it is certain that the request
// never got as far as the function does the code say that nothing was sent.
function meaning(e) {
  if (e?.name !== "CloudError") return "failed";
  const renewing = e.path.startsWith("/auth/");
  if (e.code === "offline")
    return renewing ? "unreached" : e.detail === "late" ? "late" : "failed";
  if (e.code === "server") {
    if (renewing) return "unreached";
    // The function's own word that it stopped before it did anything. Any other
    // error of this kind can come with the photo already on its way.
    return e.status === 503 && e.detail === "server" ? "stuck" : "trouble";
  }
  if (e.code !== "bad-request") return e.code;
  return (
    { 404: "missing", 409: "version", 413: "too-large" }[e.status] ||
    "bad-request"
  );
}
// Anthropic's own refusals, as claudesdk.js has them.
const THEIRS = {
  401: "key",
  402: "billing",
  403: "access",
  404: "model",
  413: "size",
  429: "limit",
};
const theirs = (code) => THEIRS[code] || (code >= 500 ? "down" : "rejected");
const SAID = [
  "refusal",
  "cut",
  "schema",
  "stopped",
  "budget",
  "busy",
  "slow_down",
  "failed",
  "unavailable",
];

// Said without any totals, though money may have been set aside.
const UNSURE = ["failed", "late", "trouble", "odd"];

// Sends one prepared JPEG and resolves with the reading. Rejects with a ClaudeError
// whose code starts with "server:".
// wanted   asked at the last moment, and again before the repeat after a 401: false
//          and nothing leaves
export async function askServer(model, jpeg, { wanted } = {}) {
  const no = (code, cause, said) =>
    new ClaudeError("server:" + code, cause, said);
  if (navigator.onLine === false) throw no("offline");
  const image = base64(new Uint8Array(await jpeg.arrayBuffer()));
  const recount = () => void loadTotals().catch(() => {});
  let r;
  try {
    r = await call((cloud) =>
      cloud.askClaude({ model, image, asked: ASKED }, wanted),
    );
  } catch (e) {
    if (["unloaded", "unwanted"].includes(e?.code))
      throw new ClaudeError(e.code, e);
    const code = meaning(e);
    if (UNSURE.includes(code)) recount();
    throw no(code, e);
  }
  try {
    take(r.state);
  } catch {
    // An answer is worth reading whatever its totals look like.
    if (r?.status !== "unavailable") recount();
  }
  if (r?.status === "anthropic") throw no(theirs(r.code), undefined, r.message);
  if (r?.status !== "ok") {
    const e = no(SAID.includes(r?.status) ? r.status : "odd");
    if (r?.status === "budget") e.budget = r.state?.budget;
    throw e;
  }
  const reading = readingFrom(
    r.output,
    model,
    typeof r.model === "string" && r.model ? r.model : model,
  );
  if (!reading) throw no("schema");
  return reading;
}
