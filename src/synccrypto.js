// HoloVault cloud copy encryption, version 1. Pure: WebCrypto and typed arrays
// only, so the same code runs in the Android WebView, in Chrome and in Node.
//
// KEK:    PBKDF2-SHA256(NFKC passphrase, salt, iterations) -> AES-256-GCM key
// Vault:  64 random bytes: enc(32) AES-256-GCM key | mac(32) HMAC-SHA256 key
// Wrap:   base64 of nonce(12) | AES-GCM(KEK, vault bytes) | tag(16)
//         aad "hv1|wrap"
// Row:    { v: 1, n: base64 nonce(12), c: base64 ciphertext+tag(16) }
//         aad "hv1|row|<kind>|<id>", plaintext UTF-8 JSON
// Photo:  nonce(12) | ciphertext | tag(16), aad "hv1|blob|<id>"
//         nonce = HMAC(mac, "hv1|nonce|<id>|" + SHA-256(photo))[0..12]
//
// The associated data ties each ciphertext to its place, so the server cannot
// move one to another id or kind. It does not carry a revision: an older
// envelope for the same row still opens, so callers must detect rollback.

export const ITERATIONS = 600000;
export const MAX_ROW = 32768;
export const MAX_PHOTO = 3145700;
const MIN_ITERATIONS = 100000;
const MAX_ITERATIONS = 10000000;
const NONCE = 12;
const TAG = 16;
const VAULT = 64;

const encodedLength = (n) => Math.ceil(n / 3) * 4;
// Characters in the largest envelope sealRow produces, as JSON.stringify writes
// it. The server's per-item budget must stay above this.
export const MAX_ROW_ENVELOPE =
  '{"v":1,"n":"","c":""}'.length + encodedLength(NONCE) + encodedLength(MAX_ROW + TAG);

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

// code: passphrase | tampered | invalid
//       newer   a row in a format, or of a size, only a later version writes
export class SyncCryptoError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "SyncCryptoError";
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new SyncCryptoError(code, message);
};

export function toBase64(bytes) {
  if (!(bytes instanceof Uint8Array)) fail("invalid", "Expected bytes");
  // Pieces are a multiple of 3 so that only the last one can be padded.
  const step = 24576;
  let out = "";
  for (let o = 0; o < bytes.length; o += step)
    out += btoa(String.fromCharCode.apply(null, bytes.subarray(o, o + step)));
  return out;
}

// Accepts only the exact text toBase64 produces. atob alone also takes
// whitespace, missing padding and stray trailing bits, which would let an
// envelope be altered without changing the bytes that are authenticated.
// Text holding more than `max` bytes is refused before anything is allocated.
export function fromBase64(text, max = Infinity) {
  if (typeof text !== "string" || text.length % 4) fail("invalid", "Bad base64");
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const size = (text.length / 4) * 3 - pad;
  if (size > max) fail("invalid", "Base64 too long");
  if (/[^A-Za-z0-9+/]/.test(text.slice(0, text.length - pad)))
    fail("invalid", "Bad base64");
  const out = new Uint8Array(size);
  const step = 32768;
  for (let i = 0, o = 0; i < text.length; i += step) {
    const part = atob(text.slice(i, i + step));
    for (let j = 0; j < part.length; j++) out[o++] = part.charCodeAt(j);
  }
  if (pad && toBase64(out.subarray(-(3 - pad))) !== text.slice(-4))
    fail("invalid", "Bad base64");
  return out;
}

const randomNonce = () => crypto.getRandomValues(new Uint8Array(NONCE));

export const newKdf = () => ({
  name: "PBKDF2-SHA256",
  salt: toBase64(crypto.getRandomValues(new Uint8Array(16))),
  iterations: ITERATIONS,
});

// The server supplies kdf, so the floor is the phone's own: without it a hostile
// server could ask for a key that is cheaper to guess.
export async function deriveKek(
  passphrase,
  kdf,
  { minIterations = ITERATIONS } = {},
) {
  if (!Number.isInteger(minIterations) || minIterations < MIN_ITERATIONS)
    fail("invalid", "Bad iteration floor");
  if (typeof passphrase !== "string" || !passphrase)
    fail("invalid", "Passphrase required");
  if (kdf?.name !== "PBKDF2-SHA256") fail("invalid", "Unknown key derivation");
  const { iterations } = kdf;
  if (
    !Number.isInteger(iterations) ||
    iterations < minIterations ||
    iterations > MAX_ITERATIONS
  )
    fail("invalid", "Bad iteration count");
  const salt = fromBase64(kdf.salt, 32);
  if (salt.length < 16 || salt.length > 32) fail("invalid", "Bad salt");
  const material = await crypto.subtle.importKey(
    "raw",
    enc.encode(passphrase.normalize("NFKC")),
    "PBKDF2",
    false,
    ["deriveKey"],
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations, hash: "SHA-256" },
    material,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

// Reads a field through CryptoKey's own getter, which a plain object cannot
// satisfy, whatever fields or prototype it was given.
function keyField(key, name) {
  try {
    if (!(key instanceof CryptoKey)) return undefined;
    return Object.getOwnPropertyDescriptor(CryptoKey.prototype, name).get.call(key);
  } catch {
    return undefined;
  }
}

// A wrong key object, or one without the usage the caller needs, is a caller's
// bug and must not be reported as tampering.
function needUsage(key, usage) {
  if (!keyField(key, "usages")?.includes(usage)) fail("invalid", "Key cannot " + usage);
}

function needKey(key, usage) {
  const a = keyField(key, "algorithm");
  if (a?.name !== "AES-GCM" || a.length !== 256) fail("invalid", "Bad key");
  needUsage(key, usage);
}

function needKeys(keys, usage) {
  needKey(keys?.enc, usage);
  const a = keyField(keys.mac, "algorithm");
  if (a?.name !== "HMAC" || a.hash?.name !== "SHA-256" || a.length !== 256)
    fail("invalid", "Bad key");
}

function rowAad(kind, id) {
  if (typeof kind !== "string" || !/^[a-z]{1,16}$/.test(kind))
    fail("invalid", "Bad kind");
  needId(id);
  return `hv1|row|${kind}|${id}`;
}

function needId(id) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id))
    fail("invalid", "Bad id");
}

const params = (iv, aad) => ({
  name: "AES-GCM",
  iv,
  additionalData: enc.encode(aad),
  tagLength: TAG * 8,
});

async function seal(key, aad, nonce, plain) {
  return new Uint8Array(
    await crypto.subtle.encrypt(params(nonce, aad), key, plain),
  );
}

async function open(key, aad, nonce, sealed) {
  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(params(nonce, aad), key, sealed),
    );
  } catch {
    fail("tampered");
  }
}

function join(nonce, sealed) {
  const out = new Uint8Array(NONCE + sealed.length);
  out.set(nonce);
  out.set(sealed, NONCE);
  return out;
}

// Imports the vault keys and wipes the raw bytes, whatever happens.
async function importVault(raw) {
  try {
    const [enc, mac] = await Promise.all([
      crypto.subtle.importKey("raw", raw.subarray(0, 32), "AES-GCM", false, [
        "encrypt",
        "decrypt",
      ]),
      crypto.subtle.importKey(
        "raw",
        raw.subarray(32),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      ),
    ]);
    return { enc, mac };
  } finally {
    raw.fill(0);
  }
}

export async function createVaultKeys(kek) {
  needKey(kek, "encrypt");
  const raw = crypto.getRandomValues(new Uint8Array(VAULT));
  const nonce = randomNonce();
  const wrapped = toBase64(join(nonce, await seal(kek, "hv1|wrap", nonce, raw)));
  return { keys: await importVault(raw), wrapped };
}

export async function openVaultKeys(kek, wrapped) {
  needKey(kek, "decrypt");
  let raw;
  try {
    const b = fromBase64(wrapped, NONCE + VAULT + TAG);
    if (b.length !== NONCE + VAULT + TAG) fail("tampered");
    raw = await open(kek, "hv1|wrap", b.subarray(0, NONCE), b.subarray(NONCE));
  } catch {
    // A damaged blob and a wrong passphrase are indistinguishable.
    fail("passphrase");
  }
  return importVault(raw);
}

function toJson(value) {
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    // Cycles and BigInt; handled with undefined below.
  }
  if (json === undefined) fail("invalid", "Not JSON data");
  return json;
}

export async function sealRow(keys, kind, id, payload) {
  needKeys(keys, "encrypt");
  const aad = rowAad(kind, id);
  const plain = enc.encode(toJson(payload));
  if (plain.length > MAX_ROW) fail("invalid", "Row too large");
  const nonce = randomNonce();
  const sealed = await seal(keys.enc, aad, nonce, plain);
  return { v: 1, n: toBase64(nonce), c: toBase64(sealed) };
}

// Well-formed base64 of more than `max` bytes, told without decoding it.
function isLonger(text, max) {
  if (typeof text !== "string" || text.length % 4) return false;
  const pad = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  return (
    (text.length / 4) * 3 - pad > max &&
    !/[^A-Za-z0-9+/]/.test(text.slice(0, text.length - pad))
  );
}

export async function openRow(keys, kind, id, envelope) {
  needKeys(keys, "decrypt");
  const aad = rowAad(kind, id);
  // Not authenticated, so only ever a reason to leave the row alone. A later
  // format may have other fields, so nothing else about it is judged.
  if (Number.isSafeInteger(envelope?.v) && envelope.v > 1) fail("newer");
  if (
    envelope === null ||
    typeof envelope !== "object" ||
    Object.keys(envelope).sort().join() !== "c,n,v" ||
    envelope.v !== 1
  )
    fail("tampered");
  let nonce, sealed;
  try {
    nonce = fromBase64(envelope.n, NONCE);
  } catch {
    fail("tampered");
  }
  if (nonce.length !== NONCE) fail("tampered");
  if (isLonger(envelope.c, MAX_ROW + TAG)) fail("newer");
  try {
    sealed = fromBase64(envelope.c, MAX_ROW + TAG);
  } catch {
    fail("tampered");
  }
  const plain = await open(keys.enc, aad, nonce, sealed);
  try {
    return JSON.parse(dec.decode(plain));
  } catch {
    fail("tampered");
  }
}

// The nonce depends on the id and the content, so a retried upload is identical
// byte for byte and an edited photo never repeats a nonce.
async function photoNonce(mac, id, bytes) {
  const head = enc.encode(`hv1|nonce|${id}|`);
  const message = new Uint8Array(head.length + 32);
  message.set(head);
  message.set(
    new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    head.length,
  );
  const tag = await crypto.subtle.sign("HMAC", mac, message);
  return new Uint8Array(tag).slice(0, NONCE);
}

export async function sealPhoto(keys, id, bytes) {
  needKeys(keys, "encrypt");
  needUsage(keys.mac, "sign");
  needId(id);
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_PHOTO)
    fail("invalid", "Bad photo size");
  // A private copy: if the caller changed the buffer between hashing and
  // encryption, two different photos would be sealed under one nonce. Not
  // slice(): on a Node Buffer that is a view of the same memory.
  const plain = new Uint8Array(bytes);
  const nonce = await photoNonce(keys.mac, id, plain);
  return join(nonce, await seal(keys.enc, "hv1|blob|" + id, nonce, plain));
}

export async function openPhoto(keys, id, sealed) {
  needKeys(keys, "decrypt");
  needId(id);
  if (
    !(sealed instanceof Uint8Array) ||
    sealed.length <= NONCE + TAG ||
    sealed.length > NONCE + MAX_PHOTO + TAG
  )
    fail("tampered");
  return open(
    keys.enc,
    "hv1|blob|" + id,
    sealed.subarray(0, NONCE),
    sealed.subarray(NONCE),
  );
}

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join()}]`;
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  const keys = Object.keys(v).sort();
  return `{${keys.map((k) => JSON.stringify(k) + ":" + canonical(v[k])).join()}}`;
}

// Hashes the value as it would come back from openRow (undefined fields gone,
// dates as text), so a local row and its downloaded copy compare equal.
export async function contentHash(value) {
  const text = canonical(JSON.parse(toJson(value)));
  const d = await crypto.subtle.digest("SHA-256", enc.encode(text));
  return Array.from(new Uint8Array(d), (x) =>
    x.toString(16).padStart(2, "0"),
  ).join("");
}
