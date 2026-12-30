// HoloVault backup container, format 2. Pure: WebCrypto and typed arrays only,
// so the same code runs in the Android WebView, in Chrome and in Node.
//
// File:   header(40) | frame* | final frame
// Header: "HVBK" | format u8 | kdf u8 | 0 0 | iterations u32 | salt(16) |
//         nonce prefix(7) | 0 | chunk size u32            (big endian)
// Frame:  AES-256-GCM(key, nonce, aad = header, plaintext chunk) incl. 16-byte tag
// Nonce:  prefix(7) | frame counter u32 | last flag u8
//
// Every frame but the last holds exactly `chunk` plaintext bytes. The counter
// stops reordering, the last flag stops truncation and the header as AAD stops
// parameter tampering (the STREAM construction, as used by age and Tink).
//
// Plaintext is a run of records: type u8 (1 JSON, 2 binary) | length u32 | body.

export const FORMAT = 2;
export const HEADER = 40;
export const TAG = 16;
export const CHUNK = 262144;
export const ITERATIONS = 600000;
export const MAX_JSON = 1048576;
export const MAX_BIN = 12582912;
const MIN_ITERATIONS = 100000;
const MAX_ITERATIONS = 10000000;
const MIN_CHUNK = 256;
const MAX_CHUNK = 1048576;

const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true });

// code: not-backup | newer | passphrase | corrupt | invalid | cancelled | space |
//       too-large
export class BackupError extends Error {
  constructor(code, message) {
    super(message || code);
    this.name = "BackupError";
    this.code = code;
  }
}
const fail = (code, message) => {
  throw new BackupError(code, message);
};

export function sniff(b) {
  if (b.length >= 4 && b[0] === 72 && b[1] === 86 && b[2] === 66 && b[3] === 75)
    return "hvb";
  let i = b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf ? 3 : 0;
  while (i < b.length && (b[i] === 32 || b[i] === 10 || b[i] === 13 || b[i] === 9))
    i++;
  return b[i] === 123 ? "json" : null;
}

export async function sha256hex(bytes) {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(d, (x) => x.toString(16).padStart(2, "0")).join("");
}

async function deriveKey(passphrase, salt, iterations) {
  const material = await crypto.subtle.importKey(
    "raw",
    enc.encode(String(passphrase).normalize("NFKC")),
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

function nonce(prefix, counter, last) {
  const n = new Uint8Array(12);
  n.set(prefix, 0);
  new DataView(n.buffer).setUint32(7, counter);
  n[11] = last ? 1 : 0;
  return n;
}

const within = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const allowed = (iterations, chunk) =>
  within(iterations, MIN_ITERATIONS, MAX_ITERATIONS) &&
  within(chunk, MIN_CHUNK, MAX_CHUNK);

function parseHeader(h) {
  if (h.length < HEADER || sniff(h) !== "hvb") fail("not-backup");
  if (h[4] > FORMAT) fail("newer");
  if (h[4] !== FORMAT || h[5] !== 1) fail("not-backup");
  const v = new DataView(h.buffer, h.byteOffset, HEADER);
  const iterations = v.getUint32(8),
    chunk = v.getUint32(36);
  if (!allowed(iterations, chunk)) fail("corrupt");
  return { iterations, chunk, salt: h.slice(12, 28), prefix: h.slice(28, 35) };
}

// Exact-length reads over an async iterable of byte chunks.
function byteQueue(source) {
  const it = source[Symbol.asyncIterator]();
  let parts = [],
    have = 0,
    done = false;
  async function fill(n) {
    while (have < n && !done) {
      const r = await it.next();
      if (r.done) done = true;
      else if (r.value.length) {
        parts.push(r.value);
        have += r.value.length;
      }
    }
  }
  return {
    // Exactly n bytes, or fewer only at the end of the input.
    async take(n) {
      await fill(n);
      const m = Math.min(n, have),
        out = new Uint8Array(m);
      for (let o = 0; o < m; ) {
        const p = parts[0],
          k = Math.min(p.length, m - o);
        out.set(p.subarray(0, k), o);
        o += k;
        if (k === p.length) parts.shift();
        else parts[0] = p.subarray(k);
      }
      have -= m;
      return out;
    },
    async end() {
      await fill(1);
      return have === 0;
    },
    async close() {
      await it.return?.();
    },
  };
}

// Blob or File as an async iterable of chunks, without loading it whole.
export async function* chunksOf(blob, onBytes) {
  let seen = 0;
  if (typeof blob.stream === "function") {
    const reader = blob.stream().getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        seen += value.length;
        onBytes?.(seen);
        yield value;
      }
    } finally {
      reader.releaseLock?.();
    }
  }
  for (let o = 0; o < blob.size; o += CHUNK) {
    const part = new Uint8Array(await blob.slice(o, o + CHUNK).arrayBuffer());
    seen += part.length;
    onBytes?.(seen);
    yield part;
  }
}

// write(bytes) is awaited, so a slow destination applies backpressure.
export async function encryptor(
  passphrase,
  write,
  { iterations = ITERATIONS, chunk = CHUNK } = {},
) {
  // Never write a file the reader would refuse.
  if (!allowed(iterations, chunk)) fail("invalid", "Encryption options");
  const head = new Uint8Array(HEADER);
  head.set([72, 86, 66, 75, FORMAT, 1]);
  const view = new DataView(head.buffer);
  view.setUint32(8, iterations);
  crypto.getRandomValues(head.subarray(12, 35));
  view.setUint32(36, chunk);
  const prefix = head.slice(28, 35);
  const key = await deriveKey(passphrase, head.slice(12, 28), iterations);
  await write(head.slice());
  const buf = new Uint8Array(chunk);
  let fill = 0,
    counter = 0,
    closed = false;
  async function flush(last) {
    if (counter > 0xffffffff) fail("invalid", "Backup too large");
    const sealed = await crypto.subtle.encrypt(
      {
        name: "AES-GCM",
        iv: nonce(prefix, counter++, last),
        additionalData: head,
        tagLength: 128,
      },
      key,
      buf.subarray(0, fill),
    );
    fill = 0;
    await write(new Uint8Array(sealed));
  }
  async function push(bytes) {
    if (closed) fail("invalid", "Backup already finished");
    for (let o = 0; o < bytes.length; ) {
      // Flush a full buffer only once more data arrives, so the final frame
      // is always the one sealed by finish().
      if (fill === chunk) await flush(false);
      const n = Math.min(chunk - fill, bytes.length - o);
      buf.set(bytes.subarray(o, o + n), fill);
      fill += n;
      o += n;
    }
  }
  async function record(type, body, max) {
    if (body.length > max) fail("invalid", "Record too large");
    const h = new Uint8Array(5);
    h[0] = type;
    new DataView(h.buffer).setUint32(1, body.length);
    await push(h);
    await push(body);
  }
  return {
    json: (value) => record(1, enc.encode(JSON.stringify(value)), MAX_JSON),
    bin: (bytes) => record(2, bytes, MAX_BIN),
    async finish() {
      if (closed) fail("invalid", "Backup already finished");
      closed = true;
      await flush(true);
    },
  };
}

// Yields authenticated plaintext chunks. Nothing it yields may be treated as a
// complete backup until the generator has finished without throwing.
export async function* decrypt(passphrase, source, { signal } = {}) {
  const q = byteQueue(source);
  try {
    const head = await q.take(HEADER);
    const { iterations, chunk, salt, prefix } = parseHeader(head);
    const key = await deriveKey(passphrase, salt, iterations);
    for (let counter = 0; ; counter++) {
      if (signal?.aborted) fail("cancelled");
      const frame = await q.take(chunk + TAG);
      const last = await q.end();
      if (frame.length < TAG || counter > 0xffffffff) fail("corrupt");
      let plain;
      try {
        plain = await crypto.subtle.decrypt(
          {
            name: "AES-GCM",
            iv: nonce(prefix, counter, last),
            additionalData: head,
            tagLength: 128,
          },
          key,
          frame,
        );
      } catch {
        // A wrong passphrase and a damaged first frame are indistinguishable.
        fail(counter ? "corrupt" : "passphrase");
      }
      yield new Uint8Array(plain);
      if (last) return;
    }
  } finally {
    await q.close();
  }
}

// Plaintext chunks to records: { json } or { bin }.
export async function* records(plain) {
  const q = byteQueue(plain);
  try {
    for (;;) {
      const h = await q.take(5);
      if (!h.length) return;
      if (h.length < 5) fail("corrupt");
      const type = h[0],
        length = new DataView(h.buffer).getUint32(1);
      if ((type !== 1 && type !== 2) || length > (type === 1 ? MAX_JSON : MAX_BIN))
        fail("corrupt");
      const body = await q.take(length);
      if (body.length < length) fail("corrupt");
      if (type === 2) yield { bin: body };
      else {
        let json;
        try {
          json = JSON.parse(dec.decode(body));
        } catch {
          fail("corrupt");
        }
        yield { json };
      }
    }
  } finally {
    await q.close();
  }
}

export const readRecords = (passphrase, source, options) =>
  records(decrypt(passphrase, source, options));
