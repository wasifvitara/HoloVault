// Decrypt a HoloVault backup on this computer and print a content digest.
// Used to compare two backups exactly, for example one exported on an emulator
// before a clean install and one exported after restoring.
//   HOLO_PASS='passphrase' node test/inspect.mjs path/to/file.hvault [--names]
// The passphrase is read from the environment so it stays out of shell history
// when set with a leading space or from a file. Nothing is written anywhere.
import { open } from "node:fs/promises";
import { readRecords, sha256hex, BackupError } from "../src/hvb.js";
import { checkRow, isJpeg, TABLES } from "../src/schema.js";

const [file, flag] = process.argv.slice(2);
const pass = process.env.HOLO_PASS;
if (!file || !pass) {
  console.error("usage: HOLO_PASS=... node test/inspect.mjs <file.hvault> [--names]");
  process.exit(2);
}

async function* bytesOf(path) {
  const handle = await open(path, "r");
  try {
    for await (const chunk of handle.readableWebStream()) yield new Uint8Array(chunk);
  } finally {
    await handle.close();
  }
}
const canon = (v) =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === "object"
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, canon(v[k])]),
        )
      : v;

const rows = Object.fromEntries(TABLES.map((t) => [t, []]));
const photos = [];
let manifest = null,
  end = null,
  pending = null,
  bytes = 0;
try {
  for await (const rec of readRecords(pass, bytesOf(file))) {
    if (rec.bin) {
      if (!pending) throw new BackupError("invalid", "photo data without a description");
      if (rec.bin.length !== pending.bytes || !isJpeg(rec.bin))
        throw new BackupError("invalid", "photo does not match its description");
      const actual = await sha256hex(rec.bin);
      if (actual !== pending.sha256) throw new BackupError("invalid", "photo hash differs");
      photos.push(pending.id + ":" + pending.item + ":" + actual);
      bytes += rec.bin.length;
      pending = null;
      continue;
    }
    const j = rec.json;
    if (j.t === "manifest") manifest = j;
    else if (j.t === "row") rows[j.table].push(checkRow(j.table, j.row));
    else if (j.t === "photo") pending = checkRow("photos", j, "photo");
    else if (j.t === "end") end = j;
    else throw new BackupError("invalid", "record type");
  }
} catch (e) {
  console.error("could not read backup:", e.code || e.name, e.message);
  process.exit(1);
}
if (!manifest || !end) {
  console.error("could not read backup: incomplete");
  process.exit(1);
}
const parts = [];
for (const t of TABLES) {
  if (t === "photos") continue;
  rows[t].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  parts.push(JSON.stringify(canon(rows[t])));
}
photos.sort();
parts.push(...photos);
const counts = Object.fromEntries(TABLES.map((t) => [t, t === "photos" ? photos.length : rows[t].length]));
for (const t of TABLES)
  if (end.counts?.[t] !== counts[t]) {
    console.error("could not read backup: counts differ for", t);
    process.exit(1);
  }
console.log("format", manifest.format, "schema", manifest.schema, "app", manifest.app, "created", manifest.created);
console.log("counts", JSON.stringify(counts));
console.log("photo bytes", bytes);
console.log("digest", await sha256hex(new TextEncoder().encode(parts.join("\n"))));
if (flag === "--names") for (const i of rows.items) console.log(" ", i.id, "|", i.name, "|", i.photoIds.length, "photos");
