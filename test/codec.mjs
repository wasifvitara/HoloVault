// Backup container tests. Pure Node: no browser, no database.
import assert from "node:assert/strict";
import {
  encryptor,
  decrypt,
  records,
  readRecords,
  sniff,
  sha256hex,
  BackupError,
  HEADER,
  TAG,
  MAX_JSON,
} from "../src/hvb.js";

const FAST = { iterations: 100000, chunk: 1024 };
const PASS = "correct horse battery staple";
let passed = 0;
const ok = (name) => {
  passed++;
  if (process.env.VERBOSE) console.log("  ok", name);
};

const concat = (parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};
// Feed bytes in awkward piece sizes so framing never relies on read boundaries.
async function* pieces(bytes, step = 777) {
  for (let o = 0; o < bytes.length; o += step) yield bytes.subarray(o, o + step);
}
const bytesOf = (n, seed = 1) =>
  Uint8Array.from({ length: n }, (_, i) => (i * 31 + seed * 17) & 255);

async function seal(list, options = FAST, pass = PASS) {
  const out = [];
  const w = await encryptor(pass, async (b) => void out.push(b), options);
  for (const r of list) await (r instanceof Uint8Array ? w.bin(r) : w.json(r));
  await w.finish();
  return concat(out);
}
async function open(file, pass = PASS, step) {
  const out = [];
  for await (const r of readRecords(pass, pieces(file, step))) out.push(r);
  return out;
}
async function code(promise) {
  try {
    await promise;
    return "no error";
  } catch (e) {
    return e instanceof BackupError ? e.code : "unexpected: " + e;
  }
}
const same = (got, list) => {
  assert.equal(got.length, list.length);
  list.forEach((r, i) =>
    r instanceof Uint8Array
      ? assert.deepEqual(got[i].bin, r)
      : assert.deepEqual(got[i].json, r),
  );
};

const sample = [
  { t: "manifest", format: 2, note: "Café ☕ № 4 — “quoted”" },
  bytesOf(5000, 2),
  { t: "row", table: "items", row: { id: "1-2-3-4", name: "Voltmouse" } },
  bytesOf(1, 3),
  new Uint8Array(0),
  { t: "end", counts: { items: 1 } },
];

// Round trips, including plaintext that ends exactly on a chunk boundary.
{
  const file = await seal(sample);
  same(await open(file), sample);
  same(await open(file, PASS, 1), sample);
  same(await open(file, PASS, 100000), sample);
  ok("round trip at several read sizes");

  same(await open(await seal([])), []);
  ok("empty backup");

  for (const body of [1019, 1024 - 5, 2048 - 5, 2048 - 4, 3 * 1024 - 5]) {
    const list = [bytesOf(body, body)];
    const sealed = await seal(list);
    same(await open(sealed), list);
  }
  ok("chunk boundary sizes");

  const big = [bytesOf(700000, 9), { tail: true }];
  same(await open(await seal(big, { iterations: 100000, chunk: 65536 })), big);
  ok("multi-chunk binary record");

  const defaults = await seal([{ a: 1 }], {});
  assert.equal(new DataView(defaults.buffer).getUint32(8), 600000);
  assert.equal(new DataView(defaults.buffer).getUint32(36), 262144);
  same(await open(defaults), [{ a: 1 }]);
  ok("default parameters: 600,000 iterations, 256 KiB chunks");
}

// Two exports of the same data never share salt, nonce prefix or ciphertext.
{
  const a = await seal(sample),
    b = await seal(sample);
  assert.notDeepEqual(a.subarray(12, 35), b.subarray(12, 35));
  assert.notDeepEqual(a.subarray(HEADER, HEADER + 64), b.subarray(HEADER, HEADER + 64));
  const text = Buffer.from(a).toString("latin1");
  assert(!text.includes("Voltmouse") && !text.includes("manifest"));
  ok("fresh randomness per export and no readable plaintext");
}

// Passphrase handling.
{
  const file = await seal(sample);
  assert.equal(await code(open(file, "wrong passphrase")), "passphrase");
  assert.equal(await code(open(file, "")), "passphrase");
  assert.equal(await code(open(file, PASS + " ")), "passphrase");
  ok("wrong passphrase rejected");
  const composed = await seal(sample, FAST, "caf\u00e9 vault");
  same(await open(composed, "cafe\u0301 vault"), sample);
  ok("equivalent Unicode forms of a passphrase match");
}

// Not a backup, or made by something newer.
{
  assert.equal(await code(open(new Uint8Array(0))), "not-backup");
  assert.equal(await code(open(bytesOf(4096, 5))), "not-backup");
  assert.equal(await code(open(new TextEncoder().encode('{"version":1}'))), "not-backup");
  assert.equal(sniff(new TextEncoder().encode(' \n{"version":1}')), "json");
  assert.equal(sniff(new TextEncoder().encode("[1]")), null);
  const file = await seal(sample);
  assert.equal(sniff(file), "hvb");
  const newer = file.slice();
  newer[4] = 3;
  assert.equal(await code(open(newer)), "newer");
  const older = file.slice();
  older[4] = 1;
  assert.equal(await code(open(older)), "not-backup");
  const kdf = file.slice();
  kdf[5] = 2;
  assert.equal(await code(open(kdf)), "not-backup");
  ok("foreign, legacy and newer files identified");
}

// Hostile header values are refused before any expensive work.
{
  const file = await seal(sample);
  const set = (offset, value) => {
    const f = file.slice();
    new DataView(f.buffer).setUint32(offset, value);
    return f;
  };
  const started = Date.now();
  for (const f of [set(8, 0), set(8, 99999), set(8, 0xffffffff), set(36, 0), set(36, 0xffffffff)])
    assert.equal(await code(open(f)), "corrupt");
  assert(Date.now() - started < 2000, "bounds must be checked before key derivation");
  ok("iteration and chunk bounds enforced cheaply");
}

// Any changed byte anywhere must fail. Never a silent success.
{
  const file = await seal(sample);
  const outcomes = new Set();
  const positions = new Set();
  for (let i = 0; i < HEADER; i++) positions.add(i);
  for (let i = HEADER; i < file.length; i += 13) positions.add(i);
  for (let i = file.length - TAG - 4; i < file.length; i++) positions.add(i);
  for (const i of positions) {
    const f = file.slice();
    f[i] ^= 0x40;
    const c = await code(open(f));
    assert.notEqual(c, "no error", "flip at byte " + i + " was accepted");
    assert(!c.startsWith("unexpected"), "flip at byte " + i + ": " + c);
    outcomes.add(c);
  }
  ok(positions.size + " single-byte flips all rejected (" + [...outcomes].sort().join(", ") + ")");
}

// Truncation at every length, appended bytes, and frame surgery.
{
  const file = await seal(sample);
  const frame = FAST.chunk + TAG;
  const cuts = new Set([0, 1, 4, HEADER - 1, HEADER, HEADER + 1, HEADER + TAG - 1, HEADER + TAG]);
  for (let n = HEADER; n < file.length; n += frame) [n - 1, n, n + 1].forEach((x) => cuts.add(x));
  for (let n = 0; n < file.length; n += 97) cuts.add(n);
  cuts.add(file.length - 1);
  for (const n of cuts) {
    if (n < 0 || n >= file.length) continue;
    const c = await code(open(file.subarray(0, n)));
    assert.notEqual(c, "no error", "truncation to " + n + " bytes was accepted");
    assert(!c.startsWith("unexpected"), "truncation to " + n + ": " + c);
  }
  ok(cuts.size + " truncations all rejected");

  for (const extra of [1, 5, TAG, frame, frame + 1])
    assert.notEqual(await code(open(concat([file, bytesOf(extra)]))), "no error");
  ok("appended bytes rejected");

  const at = (k) => file.subarray(HEADER + k * frame, HEADER + (k + 1) * frame);
  const head = file.subarray(0, HEADER);
  const rest = file.subarray(HEADER + 3 * frame);
  const count = Math.ceil((file.length - HEADER) / frame);
  assert(count >= 5, "sample must span several frames");
  const swapped = concat([head, at(1), at(0), at(2), rest]);
  const dropped = concat([head, at(0), at(2), rest]);
  const doubled = concat([head, at(0), at(1), at(1), at(2), rest]);
  for (const f of [swapped, dropped, doubled])
    assert.notEqual(await code(open(f)), "no error");
  ok("swapped, dropped and repeated frames rejected");

  // A frame from another backup made with the same passphrase must not splice in.
  const other = await seal(sample);
  const spliced = concat([head, other.subarray(HEADER, HEADER + frame), file.subarray(HEADER + frame)]);
  assert.notEqual(await code(open(spliced)), "no error");
  ok("frames from another backup rejected");
}

// The record layer has its own limits, independent of encryption.
{
  const rec = (type, length, body = new Uint8Array(0)) => {
    const h = new Uint8Array(5);
    h[0] = type;
    new DataView(h.buffer).setUint32(1, length);
    return concat([h, body]);
  };
  const parse = async (bytes) => {
    const out = [];
    for await (const r of records(pieces(bytes, 3))) out.push(r);
    return out;
  };
  assert.equal(await code(parse(rec(1, MAX_JSON + 1))), "corrupt");
  assert.equal(await code(parse(rec(2, 0xffffffff))), "corrupt");
  assert.equal(await code(parse(rec(7, 0))), "corrupt");
  assert.equal(await code(parse(rec(2, 10, bytesOf(4)))), "corrupt");
  assert.equal(await code(parse(rec(1, 3, new TextEncoder().encode("{{{")))), "corrupt");
  assert.equal(await code(parse(rec(1, 2, Uint8Array.of(0xff, 0xfe)))), "corrupt");
  assert.equal(await code(parse(Uint8Array.of(1, 0))), "corrupt");
  ok("oversized, unknown, short and malformed records rejected");

  const w = await encryptor(PASS, async () => {}, FAST);
  assert.equal(await code(w.json({ big: "x".repeat(MAX_JSON) })), "invalid");
  await w.finish();
  assert.equal(await code(w.json({ late: true })), "invalid");
  ok("writer refuses oversized rows and writes after finish");
}

// The writer refuses options its own reader would reject, before any output.
{
  let writes = 0;
  const make = (options) =>
    code(encryptor(PASS, async () => void writes++, { ...FAST, ...options }));
  const started = Date.now();
  for (const options of [
    { iterations: 0 },
    { iterations: 99999 },
    { iterations: 10000001 },
    { iterations: 100000.5 },
    { iterations: "100000" },
    { iterations: NaN },
    { iterations: null },
    { chunk: 0 },
    { chunk: 255 },
    { chunk: 1048577 },
    { chunk: 1024.5 },
    { chunk: -1024 },
    { chunk: "1024" },
  ])
    assert.equal(await make(options), "invalid", JSON.stringify(options));
  assert.equal(writes, 0);
  assert(Date.now() - started < 1000, "options must be checked before key derivation");
  for (const chunk of [256, 1048576])
    same(await open(await seal(sample, { iterations: 100000, chunk })), sample);
  ok("writer option bounds");

  const out = [];
  const w = await encryptor(PASS, async (b) => void out.push(b), FAST);
  await w.json({ a: 1 });
  await w.finish();
  const n = out.length;
  assert.equal(await code(w.finish()), "invalid");
  assert.equal(out.length, n);
  same(await open(concat(out)), [{ a: 1 }]);

  const both = [];
  const w2 = await encryptor(PASS, async (b) => void both.push(b), FAST);
  const ends = await Promise.all([code(w2.finish()), code(w2.finish())]);
  assert.deepEqual(ends, ["no error", "invalid"]);
  same(await open(concat(both)), []);
  ok("a second finish is refused and writes nothing");
}

// Cancellation and backpressure.
{
  const file = await seal(sample);
  const ac = new AbortController();
  const run = (async () => {
    let n = 0;
    for await (const _ of decrypt(PASS, pieces(file), { signal: ac.signal }))
      if (++n === 2) ac.abort();
  })();
  assert.equal(await code(run), "cancelled");
  ok("decrypt stops when cancelled");

  let inFlight = 0,
    worst = 0;
  const slow = async () => {
    worst = Math.max(worst, ++inFlight);
    await new Promise((r) => setTimeout(r, 2));
    inFlight--;
  };
  const w = await encryptor(PASS, slow, FAST);
  await w.bin(bytesOf(20000));
  await w.finish();
  assert.equal(worst, 1);
  ok("one write in flight at a time");

  let calls = 0;
  const broken = async () => {
    if (++calls === 3) throw new Error("disk full");
  };
  const w2 = await encryptor(PASS, broken, FAST);
  await assert.rejects(w2.bin(bytesOf(20000)), /disk full/);
  ok("a failed write surfaces to the caller");
}

assert.equal(
  await sha256hex(new TextEncoder().encode("abc")),
  "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
);
ok("sha256 helper matches the standard test vector");

console.log("codec tests passed:", passed);
