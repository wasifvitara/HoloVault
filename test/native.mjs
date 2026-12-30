// Export bridge tests, JS side. Pure Node: a fake window and a fake Android.
import assert from "node:assert/strict";

const page = new EventTarget();
globalThis.window = page;
const { nativeSink, hasNative, inApp } = await import("../src/native.js");

const NAME = "HoloVault-2026-01-02.hvault";
const HASH = "ab".repeat(32);
const FAST = { openMs: 40, ackMs: 40, doneMs: 40, abortMs: 40 };
const tick = () => new Promise((r) => setTimeout(r, 0));
let passed = 0;
async function test(name, run) {
  sent.length = 0;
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
const port = {
  postMessage(text) {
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
    assert.equal(e.code, "failed", done);
    // Android already let go of the file.
    assert.equal(e.left, true);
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

await test("abort reports a file that may remain", async () => {
  for (const answer of [(c) => say(c.sid, "aborted:left"), () => {}]) {
    android = good({ abort: answer });
    const sink = await nativeSink(NAME, FAST);
    await sink.write(bytes(60));
    assert.deepEqual(await sink.abort(), { left: true });
  }
  // The bridge is free again even when Android never answered.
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

console.log("native bridge tests passed: " + passed);
