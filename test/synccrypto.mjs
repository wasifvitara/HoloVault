// Cloud copy encryption tests. Pure Node: no browser, no network.
import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";
import {
  SyncCryptoError,
  MAX_PHOTO,
  MAX_ROW,
  MAX_ROW_ENVELOPE,
  newKdf,
  deriveKek,
  createVaultKeys,
  openVaultKeys,
  sealRow,
  openRow,
  sealPhoto,
  openPhoto,
  toBase64,
  fromBase64,
  contentHash,
} from "../src/synccrypto.js";

const PASS = "correct horse battery staple";
const kdf = { ...newKdf(), iterations: 100000 };
let passed = 0;
async function test(name, run) {
  try {
    await run();
  } catch (e) {
    console.error("FAILED:", name);
    throw e;
  }
  passed++;
  if (process.env.VERBOSE) console.log("  ok", name);
}
async function rejects(code, run, note) {
  let got = "no error";
  try {
    await run();
  } catch (e) {
    got = e instanceof SyncCryptoError ? e.code : "unexpected: " + e;
  }
  assert.equal(got, code, note);
}
const bytesOf = (n, seed = 1) =>
  Uint8Array.from({ length: n }, (_, i) => (i * 31 + (i >> 8) + seed * 17) & 255);
const same = (a, b) => assert.ok(Buffer.compare(a, b) === 0, "bytes differ");
const flip = (bytes, i, mask = 1) => {
  const out = bytes.slice();
  out[i] ^= mask;
  return out;
};

const LOW = { minIterations: 100000 };
const kek = await deriveKek(PASS, kdf, LOW);
const { keys: key, wrapped } = await createVaultKeys(kek);
const { keys: other } = await createVaultKeys(kek);
const payload = { name: "Pokémon ピカチュウ 🎴", qty: 2, tags: ["a", null], n: 1.5 };

await test("row round trips", async () => {
  for (const p of [payload, {}, [], null, "text", { "\ud800": "\u0000\u2028" }]) {
    const e = await sealRow(key, "item", "id_1-A", p);
    assert.deepEqual(Object.keys(e), ["v", "n", "c"]);
    assert.deepEqual(
      await openRow(key, "item", "id_1-A", JSON.parse(JSON.stringify(e))),
      p,
    );
  }
});

await test("row size limit is exact", async () => {
  const fits = "x".repeat(MAX_ROW - 2);
  const e = await sealRow(key, "item", "a", fits);
  assert.equal(await openRow(key, "item", "a", e), fits);
  await rejects("invalid", () => sealRow(key, "item", "a", fits + "x"));
  // The limit counts bytes, not characters.
  await rejects("invalid", () => sealRow(key, "item", "a", "é".repeat(MAX_ROW / 2)));
});

// The server's per-item budget: private.limits.max_item_bytes in
// supabase/migrations. It and MAX_ROW_ENVELOPE must move together, or a row the
// phone accepts could never be uploaded.
const SERVER_ITEM_BYTES = 49152;
await test("the largest row fits the server's budget", async () => {
  const e = await sealRow(key, "item", "a", "x".repeat(MAX_ROW - 2));
  const size = Buffer.byteLength(JSON.stringify(e));
  assert.equal(size, MAX_ROW_ENVELOPE);
  assert.ok(size <= SERVER_ITEM_BYTES);
  // The server measures jsonb text, which adds a space after each of the three
  // colons and two commas.
  assert.ok(size + 5 <= SERVER_ITEM_BYTES);
});

await test("oversized server text is refused before it is decoded", async () => {
  const row = await sealRow(key, "item", "a", payload);
  const text = (n) => toBase64(new Uint8Array(n));
  const huge = "A".repeat(8388608);
  const real = globalThis.atob;
  let calls = 0;
  globalThis.atob = (s) => (calls++, real(s));
  try {
    for (const salt of [text(33), text(34), huge])
      await rejects("invalid", () => deriveKek(PASS, { ...kdf, salt }, LOW));
    for (const blob of [text(93), text(94), huge])
      await rejects("passphrase", () => openVaultKeys(kek, blob));
    for (const n of [text(13), huge])
      await rejects("tampered", () => openRow(key, "item", "a", { ...row, n }));
    assert.equal(calls, 0);
    // The nonce is read first, so only its 16 characters are ever decoded.
    for (const c of [text(MAX_ROW + 17), huge]) {
      calls = 0;
      await rejects("newer", () => openRow(key, "item", "a", { ...row, c }));
      assert.equal(calls, 1);
      await rejects("tampered", () => openRow(key, "item", "a", { ...row, c: "!" + c.slice(1) }));
    }
  } finally {
    globalThis.atob = real;
  }
});

await test("photo round trips", async () => {
  for (const n of [1, 1048576, MAX_PHOTO]) {
    const bytes = bytesOf(n);
    const sealed = await sealPhoto(key, "p1", bytes);
    assert.equal(sealed.length, n + 28);
    same(await openPhoto(key, "p1", sealed), bytes);
  }
});

await test("vault keys wrap and unwrap", async () => {
  assert.ok(wrapped.length <= 200);
  assert.equal(fromBase64(wrapped).length, 12 + 64 + 16);
  const again = await openVaultKeys(await deriveKek(PASS, kdf, LOW), wrapped);
  const bytes = bytesOf(500);
  assert.deepEqual(
    await openRow(again, "item", "a", await sealRow(key, "item", "a", payload)),
    payload,
  );
  same(await openPhoto(key, "a", await sealPhoto(again, "a", bytes)), bytes);
  // Identical output shows that the mac key came back too.
  same(await sealPhoto(again, "a", bytes), await sealPhoto(key, "a", bytes));
});

await test("wrong passphrase or damaged wrap", async () => {
  const wrong = await deriveKek("another passphrase", kdf, LOW);
  const salted = await deriveKek(PASS, { ...kdf, salt: newKdf().salt }, LOW);
  for (const k of [wrong, salted])
    await rejects("passphrase", () => openVaultKeys(k, wrapped));
  const b = fromBase64(wrapped);
  for (let i = 0; i < b.length; i++)
    await rejects("passphrase", () => openVaultKeys(kek, toBase64(flip(b, i))));
  for (const bad of [
    "", "AAAA", "not base64", null, undefined, 5, {}, [wrapped], wrapped + "AAAA",
    wrapped.slice(0, -4), wrapped + "\n", toBase64(b.subarray(1)),
  ])
    await rejects("passphrase", () => openVaultKeys(kek, bad), String(bad));
  // Authentic under the right key, but not a 64-byte vault.
  for (const n of [32, 63, 65]) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const additionalData = new TextEncoder().encode("hv1|wrap");
    const c = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData },
      kek,
      new Uint8Array(n),
    );
    const blob = toBase64(new Uint8Array(Buffer.concat([iv, Buffer.from(c)])));
    await rejects("passphrase", () => openVaultKeys(kek, blob));
  }
});

await test("two vaults cannot open each other's data", async () => {
  for (const [a, b] of [[key, other], [other, key]]) {
    const row = await sealRow(a, "item", "a", payload);
    const photo = await sealPhoto(a, "a", bytesOf(50));
    await rejects("tampered", () => openRow(b, "item", "a", row));
    await rejects("tampered", () => openPhoto(b, "a", photo));
  }
});

await test("equivalent Unicode passphrases derive one key", async () => {
  const forms = ["Pok\u00e9mon \ufb01re", "Poke\u0301mon \ufb01re", "Poke\u0301mon fire"];
  const vault = await createVaultKeys(await deriveKek(forms[0], kdf, LOW));
  for (const f of forms)
    await openVaultKeys(await deriveKek(f, kdf, LOW), vault.wrapped);
});

await test("ciphertext is bound to id and kind", async () => {
  const row = await sealRow(key, "item", "a", payload);
  await rejects("tampered", () => openRow(key, "item", "b", row));
  await rejects("tampered", () => openRow(key, "watch", "a", row));
  const photo = await sealPhoto(key, "a", bytesOf(50));
  await rejects("tampered", () => openPhoto(key, "b", photo));
});

await test("rows and photos are separate whatever the kind", async () => {
  const photo = await sealPhoto(key, "a", new TextEncoder().encode('{"w":1}'));
  const asRow = {
    v: 1,
    n: toBase64(photo.subarray(0, 12)),
    c: toBase64(photo.subarray(12)),
  };
  for (const kind of ["photo", "blob", "row", "item"]) {
    await rejects("tampered", () => openRow(key, kind, "a", asRow));
    const row = await sealRow(key, kind, "a", payload);
    const asPhoto = Buffer.concat([fromBase64(row.n), fromBase64(row.c)]);
    await rejects("tampered", () => openPhoto(key, "a", new Uint8Array(asPhoto)));
  }
});

await test("row tampering", async () => {
  const good = await sealRow(key, "item", "a", payload);
  const bad = (e, note) =>
    rejects("tampered", () => openRow(key, "item", "a", e), note);
  for (const field of ["n", "c"]) {
    const b = fromBase64(good[field]);
    for (let i = 0; i < b.length; i++)
      for (const mask of [1, 128])
        await bad({ ...good, [field]: toBase64(flip(b, i, mask)) }, field + i);
    for (const cut of [0, 1, 11, 15, 16, b.length - 1].filter((n) => n < b.length))
      await bad({ ...good, [field]: toBase64(b.subarray(0, cut)) }, field + cut);
    await bad({ ...good, [field]: toBase64(b.subarray(1)) });
    for (const extra of [1, 16, MAX_ROW - b.length])
      await bad({ ...good, [field]: toBase64(Buffer.concat([b, Buffer.alloc(extra)])) });
    for (const t of [good[field] + "\n", " " + good[field], good[field].slice(0, -1)])
      await bad({ ...good, [field]: t });
    for (const t of [null, 1, {}, [good[field]], undefined, true])
      await bad({ ...good, [field]: t });
    const { [field]: _, ...missing } = good;
    await bad(missing);
  }
  const second = await sealRow(key, "item", "a", payload);
  await bad({ ...good, n: second.n });
  await bad({ ...second, n: good.n });
  await bad({ ...good, extra: 1 });
  await bad({ n: good.n, c: good.c });
  await bad({ n: good.n, c: good.c, x: 1 });
  for (const v of [0, -2, 1.5, "1", "2", null, true]) await bad({ ...good, v });
  for (const e of [null, undefined, "x", 1, [], [1, good.n, good.c], {}]) await bad(e);
  assert.deepEqual(await openRow(key, "item", "a", good), payload);
});

await test("a later format, or a longer row than this version writes, is newer and not tampered", async () => {
  const good = await sealRow(key, "item", "a", payload);
  const newer = (e) => rejects("newer", () => openRow(key, "item", "a", e));
  await newer({ ...good, v: 2 });
  await newer({ v: 3, sealed: "in some other way" });
  const long = toBase64(Buffer.alloc(MAX_ROW + 17));
  await newer({ ...good, c: long });
  const bad = (e) => rejects("tampered", () => openRow(key, "item", "a", e));
  await bad({ ...good, c: toBase64(Buffer.alloc(MAX_ROW + 16)) });
  await bad({ ...good, c: long.slice(0, -1) });
  await bad({ ...good, c: long + "\n\n\n\n" });
  await bad({ ...good, n: "AAAA", c: long });
  await bad({ ...good, c: long, extra: 1 });
});

await test("authentic plaintext that is not JSON is refused", async () => {
  const aad = new TextEncoder().encode("hv1|row|item|a");
  for (const plain of [Buffer.from("{oops"), Buffer.from([34, 0xff, 34]), Buffer.alloc(0)]) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const c = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: aad },
      key.enc,
      plain,
    );
    const e = { v: 1, n: toBase64(iv), c: toBase64(new Uint8Array(c)) };
    await rejects("tampered", () => openRow(key, "item", "a", e));
  }
});

await test("photo tampering", async () => {
  const good = await sealPhoto(key, "a", bytesOf(100));
  const bad = (b) => rejects("tampered", () => openPhoto(key, "a", b));
  for (let i = 0; i < good.length; i++) await bad(flip(good, i));
  for (const n of [0, 1, 12, 27, 28, 29, good.length - 1]) await bad(good.slice(0, n));
  await bad(good.slice(1));
  await bad(new Uint8Array(Buffer.concat([good, Buffer.alloc(1)])));
  await bad(new Uint8Array(MAX_PHOTO + 29));
  for (const b of [null, undefined, "text", Array.from(good)]) await bad(b);
  const big = await sealPhoto(key, "a", bytesOf(1048576));
  for (let i = 0; i < big.length; i += 99991) await bad(flip(big, i));
});

await test("row nonces are random", async () => {
  const seen = new Set();
  for (let i = 0; i < 4000; i++) seen.add((await sealRow(key, "item", "a", {})).n);
  assert.equal(seen.size, 4000);
});

await test("photo nonces follow id and content", async () => {
  const bytes = bytesOf(5000);
  const first = await sealPhoto(key, "a", bytes);
  same(first, await sealPhoto(key, "a", bytes.slice()));
  const nonces = [first, await sealPhoto(key, "b", bytes), await sealPhoto(other, "a", bytes)];
  for (const i of [0, 2500, 4999]) nonces.push(await sealPhoto(key, "a", flip(bytes, i)));
  nonces.push(await sealPhoto(key, "a", bytes.subarray(1)));
  const seen = new Set(nonces.map((x) => toBase64(x.subarray(0, 12))));
  assert.equal(seen.size, nonces.length);
  // Changing the buffer mid-seal must not pair the old nonce with new bytes.
  const live = bytes.slice();
  const pending = sealPhoto(key, "a", live);
  live.fill(7);
  same(await pending, first);
});

await test("a Buffer changed after sealPhoto starts does not affect the result", async () => {
  const bytes = bytesOf(5000);
  const live = Buffer.from(bytes);
  const pending = sealPhoto(key, "a", live);
  live.fill(7);
  const sealed = await pending;
  same(await openPhoto(key, "a", sealed), bytes);
  same(sealed, await sealPhoto(key, "a", bytes));
});

await test("keys are not extractable", async () => {
  const reopened = await openVaultKeys(kek, wrapped);
  for (const k of [kek, key.enc, key.mac, reopened.enc, reopened.mac]) {
    assert.equal(k.extractable, false);
    for (const format of ["raw", "jwk"])
      await assert.rejects(crypto.subtle.exportKey(format, k), /not extractable/);
  }
  assert.deepEqual([...key.enc.usages].sort(), ["decrypt", "encrypt"]);
  assert.deepEqual([...key.mac.usages], ["sign"]);
});

await test("key derivation parameters", async () => {
  const fresh = newKdf();
  assert.deepEqual(Object.keys(fresh), ["name", "salt", "iterations"]);
  assert.equal(fresh.name, "PBKDF2-SHA256");
  assert.equal(fresh.iterations, 600000);
  assert.equal(fromBase64(fresh.salt).length, 16);
  assert.notEqual(fresh.salt, newKdf().salt);
  const salt = (n) => toBase64(new Uint8Array(n));
  for (const change of [
    { name: "PBKDF2" },
    { name: "pbkdf2-sha256" },
    { name: undefined },
    { salt: salt(15) },
    { salt: salt(33) },
    { salt: "" },
    { salt: "****" },
    { salt: undefined },
    { iterations: 99999 },
    { iterations: 10000001 },
    { iterations: 100000.5 },
    { iterations: "600000" },
    { iterations: NaN },
    { iterations: undefined },
  ])
    await rejects(
      "invalid",
      () => deriveKek(PASS, { ...kdf, ...change }, LOW),
      JSON.stringify(change),
    );
  for (const k of [null, undefined, "x"]) await rejects("invalid", () => deriveKek(PASS, k, LOW));
  for (const p of ["", null, undefined, 1234])
    await rejects("invalid", () => deriveKek(p, kdf, LOW));
  await deriveKek(PASS, { ...kdf, salt: salt(32) }, LOW);
});

await test("iteration floor", async () => {
  await deriveKek(PASS, newKdf());
  const at = (iterations) => ({ ...kdf, iterations });
  await rejects("invalid", () => deriveKek(PASS, at(599999)));
  await rejects("invalid", () => deriveKek(PASS, at(100000)));
  await rejects("invalid", () => deriveKek(PASS, at(100000), {}));
  await rejects("invalid", () => deriveKek(PASS, at(100000), { minIterations: 100001 }));
  // The floor cannot be switched off, nor taken from the server's settings.
  for (const minIterations of [99999, 0, -1, NaN, null, "100000", 100000.5])
    await rejects("invalid", () => deriveKek(PASS, at(100000), { minIterations }));
  await rejects("invalid", () => deriveKek(PASS, { ...at(100000), minIterations: 100000 }));
});

await test("argument validation", async () => {
  const row = await sealRow(key, "item", "a", {});
  const photo = await sealPhoto(key, "a", bytesOf(9));
  for (const kind of ["", "Item", "a|b", "item1", "a".repeat(17), "item\n", null, ["item"]]) {
    await rejects("invalid", () => sealRow(key, kind, "a", {}));
    await rejects("invalid", () => openRow(key, kind, "a", row));
  }
  for (const id of ["", "a|b", "a b", "é", "a".repeat(65), "a\n", null, 7, ["a"]]) {
    await rejects("invalid", () => sealRow(key, "item", id, {}));
    await rejects("invalid", () => openRow(key, "item", id, row));
    await rejects("invalid", () => sealPhoto(key, id, bytesOf(9)));
    await rejects("invalid", () => openPhoto(key, id, photo));
  }
  await sealRow(key, "a".repeat(16), "a".repeat(64), {});
  const loop = {};
  loop.self = loop;
  for (const p of [undefined, () => 1, 1n, loop])
    await rejects("invalid", () => sealRow(key, "item", "a", p));
  for (const b of [new Uint8Array(0), new Uint8Array(MAX_PHOTO + 1), null, "x", [1]])
    await rejects("invalid", () => sealPhoto(key, "a", b));
  for (const k of [null, undefined, {}, "key", kek, { enc: key.enc }, { enc: key.mac, mac: key.enc }]) {
    await rejects("invalid", () => sealRow(k, "item", "a", {}));
    await rejects("invalid", () => openRow(k, "item", "a", row));
    await rejects("invalid", () => openPhoto(k, "a", photo));
    await rejects("invalid", () => sealPhoto(k, "a", bytesOf(9)));
  }
  for (const k of [null, undefined, {}, key, key.mac]) {
    await rejects("invalid", () => createVaultKeys(k));
    await rejects("invalid", () => openVaultKeys(k, wrapped));
  }
});

await test("keys without the needed usage are misuse, not tampering", async () => {
  const aes = (...usages) =>
    crypto.subtle.importKey("raw", new Uint8Array(32), "AES-GCM", false, usages);
  const hmac = (usage) =>
    crypto.subtle.importKey(
      "raw", new Uint8Array(32), { name: "HMAC", hash: "SHA-256" }, false, [usage],
    );
  const [sealOnly, openOnly] = [await aes("encrypt"), await aes("decrypt")];
  const [sign, verify] = [await hmac("sign"), await hmac("verify")];
  const sealer = { enc: sealOnly, mac: sign };
  const opener = { enc: openOnly, mac: sign };
  const row = await sealRow(sealer, "item", "a", payload);
  const photo = await sealPhoto(sealer, "a", bytesOf(9));
  await rejects("invalid", () => openRow(sealer, "item", "a", row));
  await rejects("invalid", () => openPhoto(sealer, "a", photo));
  await rejects("invalid", () => sealRow(opener, "item", "a", payload));
  await rejects("invalid", () => sealPhoto(opener, "a", bytesOf(9)));
  await rejects("invalid", () => sealPhoto({ enc: sealOnly, mac: verify }, "a", bytesOf(9)));
  await rejects("invalid", () => createVaultKeys(openOnly));
  await rejects("invalid", () => openVaultKeys(sealOnly, wrapped));
  // With the right usage the same input opens, and damage is still tampering.
  assert.deepEqual(await openRow(opener, "item", "a", row), payload);
  same(await openPhoto(opener, "a", photo), bytesOf(9));
  const c = toBase64(flip(fromBase64(row.c), 0));
  await rejects("tampered", () => openRow(opener, "item", "a", { ...row, c }));
  await rejects("tampered", () => openPhoto(opener, "a", flip(photo, 20)));
});

await test("interoperates with Node's own AES-256-GCM, PBKDF2 and HMAC", async () => {
  const pass = "Poke\u0301mon passphrase";
  const { keys: k, wrapped: blob } = await createVaultKeys(
    await deriveKek(pass, kdf, LOW),
  );
  const nodeKek = nodeCrypto.pbkdf2Sync(
    Buffer.from(pass.normalize("NFKC"), "utf8"),
    Buffer.from(kdf.salt, "base64"),
    kdf.iterations,
    32,
    "sha256",
  );
  const nodeOpen = (secret, aad, nonce, sealed) => {
    const d = nodeCrypto.createDecipheriv("aes-256-gcm", secret, nonce, {
      authTagLength: 16,
    });
    d.setAAD(Buffer.from(aad, "utf8"));
    d.setAuthTag(sealed.subarray(-16));
    return Buffer.concat([d.update(sealed.subarray(0, -16)), d.final()]);
  };
  const wrap = Buffer.from(blob, "base64");
  const vault = nodeOpen(nodeKek, "hv1|wrap", wrap.subarray(0, 12), wrap.subarray(12));
  assert.equal(vault.length, 64);
  const raw = vault.subarray(0, 32),
    mac = vault.subarray(32);
  const row = await sealRow(k, "item", "abc", payload);
  const plain = nodeOpen(
    raw,
    "hv1|row|item|abc",
    Buffer.from(row.n, "base64"),
    Buffer.from(row.c, "base64"),
  );
  assert.equal(plain.toString("utf8"), JSON.stringify(payload));
  const bytes = bytesOf(70000);
  const photo = Buffer.from(await sealPhoto(k, "abc", bytes));
  same(nodeOpen(raw, "hv1|blob|abc", photo.subarray(0, 12), photo.subarray(12)), bytes);
  const digest = nodeCrypto.createHash("sha256").update(bytes).digest();
  const tag = nodeCrypto
    .createHmac("sha256", mac)
    .update("hv1|nonce|abc|")
    .update(digest)
    .digest();
  same(photo.subarray(0, 12), tag.subarray(0, 12));
  // And the other way: a row sealed by Node opens here.
  const iv = nodeCrypto.randomBytes(12);
  const c = nodeCrypto.createCipheriv("aes-256-gcm", raw, iv);
  c.setAAD(Buffer.from("hv1|row|item|abc"));
  const body = Buffer.concat([c.update('{"from":"node"}'), c.final(), c.getAuthTag()]);
  assert.deepEqual(
    await openRow(k, "item", "abc", {
      v: 1,
      n: iv.toString("base64"),
      c: body.toString("base64"),
    }),
    { from: "node" },
  );
});

await test("base64", () => {
  for (const n of [0, 1, 2, 3, 4, 24575, 24576, 24577, 5242880]) {
    const b = bytesOf(n),
      text = toBase64(b);
    assert.ok(text === Buffer.from(b).toString("base64"), "encoding of " + n);
    same(fromBase64(text), b);
  }
  for (const bad of [
    "A", "AA", "AAA", "=", "====", "A===", "AA=A", "AAAA=", "AA==AAAA", "AAA\n",
    " AAA", "AAAA\n", "AA-_", "AA*=", "AAé=", "AB==", "AAB=", null, undefined, 4, ["AAAA"],
  ])
    assert.throws(() => fromBase64(bad), { code: "invalid" }, String(bad));
  for (const bad of ["text", [1, 2], null])
    assert.throws(() => toBase64(bad), { code: "invalid" });
});

await test("the base64 limit is exact, and checked before decoding", () => {
  const real = globalThis.atob;
  let calls = 0;
  globalThis.atob = (s) => (calls++, real(s));
  try {
    for (const max of [0, 1, 2, 3, 12, 16, 31, 32, 33, 92, MAX_ROW + 16]) {
      for (const n of [max, max - 1].filter((n) => n >= 0))
        assert.equal(fromBase64(toBase64(new Uint8Array(n)), max).length, n);
      calls = 0;
      for (const n of [max + 1, max + 2, max + 3])
        assert.throws(() => fromBase64(toBase64(new Uint8Array(n)), max), { code: "invalid" }, n + " over " + max);
      assert.equal(calls, 0);
    }
  } finally {
    globalThis.atob = real;
  }
});

await test("objects shaped like keys are misuse, never tampering or a wrong passphrase", async () => {
  const row = await sealRow(key, "item", "a", payload);
  const photo = await sealPhoto(key, "a", bytesOf(9));
  const shape = (k) => ({
    type: k.type, extractable: k.extractable, usages: [...k.usages],
    algorithm: { ...k.algorithm, ...(k.algorithm.hash && { hash: { ...k.algorithm.hash } }) },
  });
  const fakes = (k) => [
    shape(k),
    Object.assign(Object.create(null), shape(k)),
    // Passes instanceof, with and without fields of its own.
    Object.create(CryptoKey.prototype),
    Object.create(CryptoKey.prototype, Object.getOwnPropertyDescriptors(shape(k))),
    { get algorithm() { throw TypeError("trap"); } },
    null, undefined, 1, "key", [], () => 1,
  ];
  const pairs = [
    ...fakes(key.enc).map((enc) => ({ enc, mac: key.mac })),
    ...fakes(key.mac).map((mac) => ({ enc: key.enc, mac })),
    { enc: key.enc, mac: { algorithm: { name: "HMAC" }, usages: ["sign"] } },
  ];
  for (const [i, k] of pairs.entries()) {
    await rejects("invalid", () => sealRow(k, "item", "a", {}), "sealRow " + i);
    await rejects("invalid", () => openRow(k, "item", "a", row), "openRow " + i);
    await rejects("invalid", () => sealPhoto(k, "a", bytesOf(9)), "sealPhoto " + i);
    await rejects("invalid", () => openPhoto(k, "a", photo), "openPhoto " + i);
  }
  for (const [i, k] of fakes(kek).entries()) {
    await rejects("invalid", () => createVaultKeys(k), "createVaultKeys " + i);
    await rejects("invalid", () => openVaultKeys(k, wrapped), "openVaultKeys " + i);
  }
  // Real keys of the wrong kind.
  const aes = (name, bytes) =>
    crypto.subtle.importKey("raw", new Uint8Array(bytes), name, false, ["encrypt", "decrypt"]);
  const hmac = (hash, bytes) =>
    crypto.subtle.importKey("raw", new Uint8Array(bytes), { name: "HMAC", hash }, false, ["sign"]);
  for (const enc of [await aes("AES-GCM", 16), await aes("AES-CBC", 32)])
    await rejects("invalid", () => sealRow({ enc, mac: key.mac }, "item", "a", {}));
  for (const mac of [await hmac("SHA-1", 32), await hmac("SHA-512", 32), await hmac("SHA-256", 16)])
    await rejects("invalid", () => sealRow({ enc: key.enc, mac }, "item", "a", {}));
  // Keys kept in IndexedDB come back as structured clones.
  assert.deepEqual(await openRow(structuredClone(key), "item", "a", row), payload);
});

await test("content hash", async () => {
  const h = await contentHash({ b: [1, { d: 1, c: 2 }], a: "x" });
  assert.equal(
    h,
    nodeCrypto.createHash("sha256").update('{"a":"x","b":[1,{"c":2,"d":1}]}').digest("hex"),
  );
  assert.equal(await contentHash({ a: "x", b: [1, { c: 2, d: 1 }] }), h);
  const distinct = [
    {}, [], null, "", 0, "0", false, [1, 2], [2, 1], [[1], 2], { a: 1 }, { a: "1" },
    { a: null }, { b: 1 }, { a: { b: 1 } }, { "a,b": 1 }, JSON.parse('{"__proto__":1}'),
  ];
  const hashes = await Promise.all(distinct.map(contentHash));
  assert.equal(new Set(hashes).size, distinct.length);
  assert.equal(await contentHash({ a: 1, gone: undefined }), await contentHash({ a: 1 }));
  const row = await sealRow(key, "item", "a", payload);
  assert.equal(
    await contentHash(await openRow(key, "item", "a", row)),
    await contentHash(payload),
  );
  await rejects("invalid", () => contentHash(undefined));
});

console.log("sync crypto tests passed: " + passed);

// Run here so that `npm test` covers what may be built into the app.
await import("./cloud/settings.mjs");
