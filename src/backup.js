// Encrypted backup export and safe restore.
//
// Export reads one item at a time and pushes encrypted frames to a sink, so
// memory stays flat however large the vault is.
//
// Restore never touches the live vault until the whole file has been
// authenticated, validated and copied into the `staged` table. The swap is then
// a single transaction: it either replaces everything or changes nothing.
import { db, uid } from "./data";
import { photosOf } from "./media";
import {
  encryptor,
  readRecords,
  chunksOf,
  sniff,
  sha256hex,
  BackupError,
  FORMAT,
} from "./hvb.js";
import { checkRow, legacyItem, isJpeg, SCHEMA, TABLES } from "./schema.js";

export { BackupError };
export const MIN_PASSPHRASE = 10;
const APP = typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev";
const SMALL = TABLES.filter((t) => t !== "items" && t !== "photos");

// Price refresh and cloud sync stand down while a backup or restore runs.
let running = 0;
export const backupBusy = () => running > 0;

const invalid = (what) => {
  throw new BackupError("invalid", what);
};
const stop = (signal) => {
  if (signal?.aborted) throw new BackupError("cancelled");
};
const quota = (e) =>
  [e?.name, e?.message, e?.inner?.name, e?.inner?.message].some((s) =>
    /quota/i.test(String(s || "")),
  );
export function normalise(e) {
  if (e instanceof BackupError) return e;
  if (quota(e)) return new BackupError("space");
  const out = new BackupError("failed", e?.message || String(e));
  out.cause = e;
  return out;
}

export const backupName = (d = new Date()) =>
  "HoloVault-" +
  d.getFullYear() +
  "-" +
  String(d.getMonth() + 1).padStart(2, "0") +
  "-" +
  String(d.getDate()).padStart(2, "0") +
  ".hvault";

// Collects output as a Blob. Parts are folded in regularly so the browser can
// spill a large backup to disk instead of holding it in memory.
export function blobSink() {
  let blob = new Blob([]),
    parts = [],
    pending = 0,
    bytes = 0;
  const fold = (type) => {
    blob = new Blob([blob, ...parts], type ? { type } : undefined);
    parts = [];
    pending = 0;
  };
  return {
    async write(b) {
      parts.push(b);
      pending += b.length;
      bytes += b.length;
      if (pending >= 8388608) fold();
    },
    async close() {
      fold("application/octet-stream");
      return { blob, bytes };
    },
    async abort() {
      parts = [];
      blob = null;
    },
  };
}

// sink: { write(bytes), close() -> receipt, abort() }
export async function exportBackup(
  passphrase,
  sink,
  { signal, onProgress, iterations } = {},
) {
  let finished = false;
  running++;
  try {
    const w = await encryptor(
      passphrase,
      (b) => {
        stop(signal);
        return sink.write(b);
      },
      iterations ? { iterations } : undefined,
    );
    const counts = Object.fromEntries(TABLES.map((t) => [t, 0]));
    let missing = 0,
      damaged = 0;
    await w.json({
      t: "manifest",
      format: FORMAT,
      schema: SCHEMA,
      app: APP,
      created: new Date().toISOString(),
    });
    for (const t of SMALL) {
      const keys = await db[t].toCollection().primaryKeys();
      for (let o = 0; o < keys.length; o += 200) {
        stop(signal);
        for (const row of await db[t].bulkGet(keys.slice(o, o + 200))) {
          if (!row) continue;
          await w.json({ t: "row", table: t, row: checkRow(t, row) });
          counts[t]++;
        }
      }
    }
    const ids = await db.items.toCollection().primaryKeys();
    let done = 0;
    for (const id of ids) {
      stop(signal);
      const it = await db.items.get(id);
      if (it) {
        const all = await photosOf(it);
        const pics = all.filter((p) => p.blob);
        missing += (it.photoIds ? it.photoIds.length : all.length) - pics.length;
        let row;
        try {
          row = checkRow("items", { ...it, photoIds: pics.map((p) => p.id) });
        } catch (e) {
          // Name the item, so a bad value can be fixed and the export retried.
          invalid("“" + String(it.name || id).slice(0, 60) + "” · " + e.message);
        }
        await w.json({ t: "row", table: "items", row });
        counts.items++;
        for (const p of pics) {
          const bytes = new Uint8Array(await p.blob.arrayBuffer());
          if (!isJpeg(bytes))
            invalid("“" + String(it.name || id).slice(0, 60) + "” · photo");
          const sha256 = await sha256hex(bytes);
          if (p.row?.sha256 && p.row.sha256 !== sha256) damaged++;
          await w.json({ t: "photo", id: p.id, item: id, bytes: bytes.length, sha256 });
          await w.bin(bytes);
          counts.photos++;
        }
      }
      onProgress?.({ phase: "export", done: ++done, total: ids.length });
    }
    await w.json({ t: "end", counts });
    await w.finish();
    const receipt = await sink.close();
    finished = true;
    return { counts, missing, damaged, ...receipt };
  } catch (e) {
    throw normalise(e);
  } finally {
    running--;
    if (!finished)
      try {
        await sink.abort?.();
      } catch {}
  }
}

// ---- Restore -------------------------------------------------------------

export async function kindOf(file) {
  return sniff(new Uint8Array(await file.slice(0, 64).arrayBuffer()));
}

async function roomFor(bytes) {
  let e = null;
  try {
    e = await navigator.storage?.estimate?.();
  } catch {}
  if (!e?.quota) return;
  // The staged copy and the new vault both exist until the swap commits.
  if (e.quota - (e.usage || 0) < bytes * 2.2 + 8388608)
    throw new BackupError("space");
}

function stager() {
  const counts = Object.fromEntries(TABLES.map((t) => [t, 0]));
  const seen = Object.fromEntries(TABLES.map((t) => [t, new Set()]));
  let rows = [],
    weight = 0;
  const flush = async () => {
    if (!rows.length) return;
    const work = rows;
    rows = [];
    weight = 0;
    await db.staged.bulkAdd(work);
  };
  return {
    counts,
    flush,
    async add(t, row, bytes = 0) {
      if (seen[t].has(row.id)) invalid(t + " repeats an id");
      seen[t].add(row.id);
      counts[t]++;
      rows.push({ t, row });
      weight += bytes;
      if (rows.length >= 200 || weight >= 4194304) await flush();
    },
  };
}

const jpegBlob = (bytes) => new Blob([bytes], { type: "image/jpeg" });

async function readEncrypted(file, passphrase, stage, { signal, onProgress }) {
  let manifest = null,
    ended = false,
    open = null,
    meta = null;
  const total = file.size || 0;
  const source = chunksOf(file, (done) =>
    onProgress?.({ phase: "check", done, total }),
  );
  for await (const rec of readRecords(passphrase, source, { signal })) {
    if (ended) invalid("data after the end marker");
    if (rec.bin) {
      if (!meta) invalid("photo data without a description");
      if (
        rec.bin.length !== meta.bytes ||
        !isJpeg(rec.bin) ||
        (await sha256hex(rec.bin)) !== meta.sha256
      )
        invalid("photo does not match its description");
      await stage.add("photos", { ...meta, blob: jpegBlob(rec.bin) }, rec.bin.length);
      meta = null;
      if (++open.next === open.row.photoIds.length) {
        await stage.add("items", open.row);
        open = null;
      }
      continue;
    }
    if (meta) invalid("photo data missing");
    const j = rec.json;
    if (!j || typeof j !== "object" || Array.isArray(j)) invalid("record");
    if (!manifest) {
      if (j.t !== "manifest" || j.format !== FORMAT) invalid("manifest");
      if (typeof j.schema !== "number") invalid("manifest");
      if (j.schema > SCHEMA) throw new BackupError("newer");
      manifest = j;
    } else if (j.t === "photo") {
      if (!open) invalid("photo without an item");
      const m = checkRow("photos", j, "photo");
      if (m.item !== open.row.id || m.id !== open.row.photoIds[open.next])
        invalid("photo out of order");
      meta = m;
    } else if (open) invalid("item photos missing");
    else if (j.t === "row") {
      if (j.table === "photos" || !TABLES.includes(j.table)) invalid("table");
      const row = checkRow(j.table, j.row);
      if (j.table === "items" && row.photoIds.length) open = { row, next: 0 };
      else await stage.add(j.table, row);
    } else if (j.t === "end") {
      for (const t of TABLES)
        if (obj(j.counts)[t] !== stage.counts[t]) invalid("row counts differ");
      ended = true;
    } else invalid("record type");
  }
  if (!ended) throw new BackupError("corrupt");
  return {
    created:
      typeof manifest.created === "string" && !isNaN(Date.parse(manifest.created))
        ? manifest.created.slice(0, 30)
        : null,
    app: typeof manifest.app === "string" ? manifest.app.slice(0, 20) : null,
  };
}
const obj = (v) => (v && typeof v === "object" ? v : {});

// 0.1 and 0.2 exports: one JSON document with photos inline. It has to be
// parsed whole, which is why the format was replaced.
async function readLegacy(file, stage, { signal, onProgress }) {
  let b;
  try {
    b = JSON.parse(await file.text());
  } catch {
    throw new BackupError("corrupt");
  }
  if (!b || typeof b !== "object" || Array.isArray(b)) invalid("document");
  if (typeof b.version === "number" && b.version > 1)
    throw new BackupError("newer");
  if (b.version !== 1 || !Array.isArray(b.items)) invalid("version");
  for (const t of SMALL) {
    if (b[t] === undefined) continue;
    if (!Array.isArray(b[t])) invalid(t);
    for (let k = 0; k < b[t].length; k++)
      await stage.add(t, checkRow(t, b[t][k], t + "." + k));
  }
  const total = b.items.length;
  for (let k = 0; k < total; k++) {
    stop(signal);
    const { item, photos } = legacyItem(b.items[k], "items." + k);
    b.items[k] = null;
    item.photoIds = [];
    for (const bytes of photos) {
      const id = uid();
      item.photoIds.push(id);
      await stage.add(
        "photos",
        {
          id,
          item: item.id,
          bytes: bytes.length,
          sha256: await sha256hex(bytes),
          blob: jpegBlob(bytes),
        },
        bytes.length,
      );
    }
    await stage.add("items", item);
    onProgress?.({ phase: "check", done: k + 1, total });
  }
  return { created: null, app: null };
}

// Authenticate, validate and stage a backup. The live vault is not touched.
// Resolves with a summary to show before the owner confirms the swap.
export async function stageBackup(file, passphrase, options = {}) {
  running++;
  try {
    await db.staged.clear();
    const kind = await kindOf(file);
    if (!kind) throw new BackupError("not-backup");
    await roomFor(file.size || 0);
    const stage = stager();
    const info =
      kind === "hvb"
        ? await readEncrypted(file, passphrase, stage, options)
        : await readLegacy(file, stage, options);
    await stage.flush();
    return { kind, ...info, counts: stage.counts };
  } catch (e) {
    try {
      await db.staged.clear();
    } catch {}
    throw normalise(e);
  } finally {
    running--;
  }
}

export const discardStaged = () => db.staged.clear();

// Replace the vault with the staged backup, all or nothing. Sync bookkeeping
// belongs to the old vault, so it is cleared and sync is left switched off.
export async function commitRestore({ onProgress } = {}) {
  running++;
  try {
    const total = await db.staged.count();
    if (!total) invalid("nothing staged");
    await db.transaction(
      "rw",
      [
        ...TABLES.map((t) => db[t]),
        db.thumbs,
        db.staged,
        db.outbox,
        db.syncrow,
        db.synclog,
        db.syncstate,
      ],
      async () => {
        for (const t of TABLES) await db[t].clear();
        await db.thumbs.clear();
        await db.outbox.clear();
        await db.syncrow.clear();
        await db.synclog.clear();
        // Keep the sign-in and this month's download tally; drop everything
        // that described the old vault's sync position.
        for (const key of await db.syncstate.toCollection().primaryKeys())
          if (key !== "config" && key !== "egress" && !String(key).startsWith("auth:"))
            await db.syncstate.delete(key);
        const config = await db.syncstate.get("config");
        if (config)
          await db.syncstate.put({ ...config, enabled: false, restored: Date.now() });
        let last = 0,
          done = 0;
        for (;;) {
          const batch = await db.staged.where("n").above(last).limit(100).toArray();
          if (!batch.length) break;
          for (const s of batch) {
            if (!TABLES.includes(s.t)) invalid("staged table");
            await db[s.t].put(s.row);
          }
          last = batch[batch.length - 1].n;
          done += batch.length;
          onProgress?.({ phase: "replace", done, total });
        }
        await db.staged.clear();
      },
    );
    return { rows: total };
  } catch (e) {
    try {
      await db.staged.clear();
    } catch {}
    throw normalise(e);
  } finally {
    running--;
  }
}
