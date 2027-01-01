// Export bridge tests, JS side. Pure Node: a fake window and a fake Android.
import assert from "node:assert/strict";

const page = new EventTarget();
globalThis.window = page;
const { nativeSink, hasNative, inApp, security, claude } = await import("../src/native.js");

const NAME = "HoloVault-2026-01-02.hvault";
const HASH = "ab".repeat(32);
const FAST = { openMs: 40, ackMs: 40, doneMs: 40, abortMs: 40 };
const tick = () => new Promise((r) => setTimeout(r, 0));
let passed = 0;
async function test(name, run) {
  sent.length = 0;
  asked.length = 0;
  android = () => {};
  try {
    await run();
  } catch (e) {
    console.error("FAILED " + name);
    throw e;
  }
  passed++;
  if (process.env.VERBOSE) console.log("  ok", name);
}

// Every message JS sends, split up. `android` decides how to answer.
const sent = [];
let android = () => {};
// Security requests, kept apart from the export commands.
const asked = [];
const port = {
  postMessage(text) {
    if (/^(security|claude):/.test(text)) return void asked.push(text);
    const m = /^export:([0-9a-f]{32}):([a-z]+)(?::(.*))?$/.exec(text);
    assert(m, "message without a session: " + text);
    const c = { sid: m[1], verb: m[2], rest: m[3] };
    sent.push(c);
    queueMicrotask(() => android(c));
  },
};
const say = (sid, text) => port.onmessage({ data: "export:" + sid + ":" + text });
const verbs = () => sent.map((c) => c.verb).join(" ");

// Behaves as Main.java does, except where `odd` answers instead.
function good(odd = {}) {
  return (c) => {
    if (odd[c.verb]) return odd[c.verb](c);
    if (c.verb === "begin") say(c.sid, "ready");
    if (c.verb === "chunk") say(c.sid, "ack:" + c.rest.split(":")[0]);
    if (c.verb === "end") say(c.sid, "done:" + c.rest + ":" + HASH);
    if (c.verb === "abort") say(c.sid, "aborted");
  };
}
async function failure(promise) {
  try {
    await promise;
  } catch (e) {
    return e;
  }
  assert.fail("expected a rejection");
}
const code = async (promise) => (await failure(promise)).code;
const bytes = (n) => new Uint8Array(n).fill(7);

await test("no bridge is an error", async () => {
  assert.equal(hasNative(), false);
  assert.equal(await code(nativeSink(NAME)), "unavailable");
  assert.equal(inApp(), false);
  globalThis.location = { hostname: "appassets.androidplatform.net" };
  assert.equal(inApp(), true);
  delete globalThis.location;
});

page.dispatchEvent(
  Object.assign(new Event("message"), { data: "vault", ports: [port] }),
);

await test("one session id on every message, new for each export", async () => {
  android = good();
  const ids = [];
  for (let k = 0; k < 2; k++) {
    sent.length = 0;
    const sink = await nativeSink(NAME, FAST);
    await sink.write(bytes(40));
    await sink.write(bytes(60));
    const r = await sink.close();
    assert.deepEqual(r, { bytes: 100, sha256: HASH, verified: true });
    assert.equal(verbs(), "begin chunk chunk end");
    assert.equal(sent[0].rest, NAME);
    assert.equal(sent[1].rest, "0:" + Buffer.from(bytes(40)).toString("base64"));
    assert(sent[2].rest.startsWith("1:"));
    assert.equal(sent[3].rest, "100");
    assert.equal(new Set(sent.map((c) => c.sid)).size, 1);
    ids.push(sent[0].sid);
  }
  assert.notEqual(ids[0], ids[1]);
});

await test("replies for another session are ignored", async () => {
  const other = "0".repeat(32);
  android = good({
    begin(c) {
      for (const t of ["error:io", "cancelled", "aborted", "ready"]) say(other, t);
      port.onmessage({ data: "export:ready" });
      setTimeout(() => say(c.sid, "ready"), 5);
    },
    chunk(c) {
      say(other, "ack:0");
      say(other, "error:space");
      setTimeout(() => say(c.sid, "ack:0"), 5);
    },
    end(c) {
      say(other, "done:9:" + HASH);
      setTimeout(() => say(c.sid, "done:60:" + HASH), 5);
    },
  });
  const sink = await nativeSink(NAME, FAST);
  await sink.write(bytes(60));
  assert.equal((await sink.close()).bytes, 60);
});

await test("another session's acknowledgement is not enough", async () => {
  android = good({ chunk: () => say("0".repeat(32), "ack:0") });
  const sink = await nativeSink(NAME, FAST);
  assert.equal(await code(sink.write(bytes(60))), "failed");
  await sink.abort();
});

await test("a second export is refused and the first completes", async () => {
  let ready;
  android = good({ begin: (c) => (ready = () => say(c.sid, "ready")) });
  const first = nativeSink(NAME, FAST);
  assert.equal(await code(nativeSink(NAME, FAST)), "busy");
  await tick();
  ready();
  const sink = await first;
  assert.equal(await code(nativeSink(NAME, FAST)), "busy");
  await sink.write(bytes(60));
  assert.equal(await code(nativeSink(NAME, FAST)), "busy");
  assert.equal((await sink.close()).bytes, 60);
  assert.equal(verbs(), "begin chunk end");
});

await test("an out-of-order acknowledgement fails the write", async () => {
  android = good({ chunk: (c) => say(c.sid, "ack:1") });
  const sink = await nativeSink(NAME, FAST);
  assert.equal(await code(sink.write(bytes(60))), "failed");
  assert.deepEqual(await sink.abort(), { left: false });
  assert.equal(verbs(), "begin chunk abort");
});

await test("a repeated acknowledgement fails the next write", async () => {
  for (const early of [true, false]) {
    android = good({
      chunk(c) {
        say(c.sid, "ack:0");
        if (early) say(c.sid, "ack:0");
      },
    });
    const sink = await nativeSink(NAME, FAST);
    await sink.write(bytes(60));
    assert.equal(await code(sink.write(bytes(60))), "failed");
    await sink.abort();
  }
});

await test("close accepts only the right size and a lowercase digest", async () => {
  for (const done of [
    "61:" + HASH,
    "060:" + HASH,
    "60:" + HASH.toUpperCase(),
    "60:" + HASH.slice(1),
    "60:" + HASH + "0",
    "60:",
    "60",
    "60:" + HASH + ":x",
  ]) {
    android = good({ end: (c) => say(c.sid, "done:" + done) });
    const sink = await nativeSink(NAME, FAST);
    await sink.write(bytes(60));
    const e = await failure(sink.close());
    // Android already let go of the file, which may well be complete.
    assert.equal(e.code, "unconfirmed", done);
    assert.equal(e.left, undefined);
  }
});

await test("exists and space have their own codes", async () => {
  android = good({ begin: (c) => say(c.sid, "error:exists") });
  const e = await failure(nativeSink(NAME, FAST));
  assert.equal(e.code, "exists");
  assert.equal(e.left, undefined);
  assert.equal(verbs(), "begin", "Android already ended the session");
  android = good({ chunk: (c) => say(c.sid, "error:space:left") });
  const sink = await nativeSink(NAME, FAST);
  const full = await failure(sink.write(bytes(60)));
  assert.equal(full.code, "space");
  assert.equal(full.left, true);
  sent.length = 0;
  await sink.abort();
  assert.equal(verbs(), "");
});

await test("closing the save dialog is a cancel", async () => {
  android = good({ begin: (c) => say(c.sid, "cancelled") });
  assert.equal(await code(nativeSink(NAME, FAST)), "cancelled");
  assert.equal(verbs(), "begin");
});

await test("an open-step timeout sends an abort", async () => {
  android = good({ begin: () => {} });
  const e = await failure(nativeSink(NAME, FAST));
  assert.equal(e.code, "failed");
  assert.equal(e.left, undefined);
  assert.equal(verbs(), "begin abort");
  assert.equal(sent[0].sid, sent[1].sid);
  // A late answer to the old session changes nothing for a new one.
  const old = sent[0].sid;
  android = good({
    begin(c) {
      say(old, "ready");
      setTimeout(() => say(c.sid, "cancelled"), 5);
    },
  });
  assert.equal(await code(nativeSink(NAME, FAST)), "cancelled");
});

await test("cancelling at the open step sends an abort", async () => {
  android = good({ begin: () => {} });
  const ac = new AbortController();
  const opening = nativeSink(NAME, { ...FAST, openMs: 5000, signal: ac.signal });
  await tick();
  ac.abort();
  assert.equal(await code(opening), "cancelled");
  assert.equal(verbs(), "begin abort");
  assert.equal(await code(nativeSink(NAME, { signal: ac.signal })), "cancelled");
  assert.equal(verbs(), "begin abort");
});

await test("abort reports a file only when Android says one is left", async () => {
  android = good({ abort: (c) => say(c.sid, "aborted:left") });
  const sink = await nativeSink(NAME, FAST);
  await sink.write(bytes(60));
  assert.deepEqual(await sink.abort(), { left: true });
  android = good({ end: (c) => say(c.sid, "error:verify:left") });
  const bad = await nativeSink(NAME, FAST);
  await bad.write(bytes(60));
  const e = await failure(bad.close());
  assert.equal(e.code, "failed");
  assert.equal(e.left, true);
});

await test("an unanswered abort is unconfirmed", async () => {
  android = good({ abort: () => {} });
  const sink = await nativeSink(NAME, FAST);
  await sink.write(bytes(60));
  const e = await failure(sink.abort());
  assert.equal(e.code, "unconfirmed");
  assert.equal(e.left, undefined);
  // The same at the open step.
  android = () => {};
  const open = await failure(nativeSink(NAME, FAST));
  assert.equal(open.code, "unconfirmed");
  assert.equal(open.left, undefined);
  // The bridge is free again even when Android never answered.
  android = good();
  await (await nativeSink(NAME, FAST)).abort();
});

await test("a late done after the timeout is unconfirmed", async () => {
  // Before the caller aborts: nothing is left to abort.
  android = good({ end: () => {} });
  let sink = await nativeSink(NAME, FAST);
  await sink.write(bytes(60));
  let e = await failure(sink.close());
  assert.equal(e.code, "unconfirmed");
  assert.equal(e.left, undefined);
  say(sent[0].sid, "done:60:" + HASH);
  assert.deepEqual(await sink.abort(), { left: false });
  assert.equal(verbs(), "begin chunk end");
  assert.equal(e.left, undefined);

  // In answer to the abort.
  android = good({
    end: () => {},
    abort: (c) => say(c.sid, "done:60:" + HASH),
  });
  sink = await nativeSink(NAME, FAST);
  await sink.write(bytes(60));
  assert.equal(await code(sink.close()), "unconfirmed");
  e = await failure(sink.abort());
  assert.equal(e.code, "unconfirmed");
  assert.equal(e.left, undefined);

  android = good();
  await (await nativeSink(NAME, FAST)).abort();
});

await test("abort after close sends nothing", async () => {
  android = good();
  const sink = await nativeSink(NAME, FAST);
  await sink.write(bytes(60));
  await sink.close();
  sent.length = 0;
  await sink.abort();
  await tick();
  assert.equal(verbs(), "");
});

const STATE = { lock: 60, screenshots: false, secure: true };
const reply = (id, state) =>
  port.onmessage({ data: "security:state:" + id + ":" + JSON.stringify(state) });
const idOf = (text) => /^security:(?:get|set):([0-9a-f]{16})(?::|$)/.exec(text)[1];

await test("only a security reply with the request's id is accepted", async () => {
  const change = { lock: 300 };
  const answer = security(change, 40);
  const id = idOf(asked[0]);
  assert.equal(asked[0], "security:set:" + id + ":" + JSON.stringify(change));
  reply("0".repeat(16), { ...STATE, lock: 0 });
  port.onmessage({ data: "security:state:" + JSON.stringify(STATE) });
  await tick();
  reply(id, { ...STATE, lock: 300 });
  assert.deepEqual(await answer, { ...STATE, lock: 300 });
});

await test("a late security reply does not answer the next request", async () => {
  await failure(security(undefined, 10));
  const old = idOf(asked[0]);
  assert.equal(asked[0], "security:get:" + old);
  const next = security(undefined, 40);
  const id = idOf(asked[1]);
  assert.notEqual(id, old);
  reply(old, { ...STATE, lock: 0 });
  await tick();
  reply(id, STATE);
  assert.deepEqual(await next, STATE);
  // Nor does it stand in for a reply that never comes.
  const last = security(undefined, 10);
  reply(old, STATE);
  assert.match((await failure(last)).message, /did not respond/);
});

await test("each Claude message carries its own id and takes only its own answer", async () => {
  const state = { key: true, month: "2027-01", spent: 5, requests: 1, budget: 9 };
  const answer = (verb, id, body) =>
    port.onmessage({ data: "claude:" + verb + ":" + id + ":" + JSON.stringify(body) });
  const shape = /^claude:([a-z]+):([0-9a-f]{16})(?::(.*))?$/;
  const json = JSON.stringify({ body: "a:b\n" });
  for (const [verb, rest] of [
    ["state", undefined],
    ["key", undefined],
    ["budget", 5000000000],
    ["send", json],
  ]) {
    asked.length = 0;
    const got = claude(verb, rest, { ms: 40 });
    const [, v, id, tail] = shape.exec(asked[0]);
    assert.deepEqual([v, tail], [verb, rest === undefined ? undefined : String(rest)]);
    answer(verb, "0".repeat(16), { wrong: true });
    answer(verb === "state" ? "key" : "state", id, { wrong: true });
    await tick();
    answer(verb, id, state);
    assert.deepEqual(await got, state);
  }
  assert.match((await failure(claude("state", undefined, { ms: 10 }))).message, /did not respond/);
  const stop = new AbortController();
  const waiting = claude("send", json, { signal: stop.signal });
  stop.abort(new Error("enough"));
  assert.equal((await failure(waiting)).message, "enough");
  asked.length = 0;
  assert.equal((await failure(claude("send", json, { signal: stop.signal }))).message, "enough");
  assert.deepEqual(asked, [], "sent after it was given up on");
});

await test("no page code can reopen a camera without asking the shell", async () => {
  // The shell counts a camera as the page's own only when it opens just after
  // a grant, and WebView asks for one on every getUserMedia. A track's
  // applyConstraints can reopen the camera without asking, so a hung page could
  // then hold one the shell does not know about.
  const { readdir, readFile } = await import("node:fs/promises");
  const dir = new URL("../src/", import.meta.url);
  let read = 0;
  for (const name of await readdir(dir)) {
    if (!/\.jsx?$/.test(name)) continue;
    read++;
    assert.doesNotMatch(await readFile(new URL(name, dir), "utf8"), /applyConstraints/, name);
  }
  assert.ok(read > 20, "source files were read");
});

console.log("native bridge tests passed: " + passed);
