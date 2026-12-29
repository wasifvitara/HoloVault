import Dexie from "dexie";
import seed from "./seed.json";
import fx from "./fx.json";
export const db = new Dexie("HoloVault");
db.version(1).stores({
  items: "id",
  cards: "id",
  watch: "id",
  alerts: "id",
  meta: "id",
  history: "id",
});
export const starter = seed,
  rates = fx;
export const DAY = 86400000;
export const uid = () =>
  Array.from(crypto.getRandomValues(new Uint32Array(4))).join("-");
export const art = (c) =>
  c?.photos?.[0] ||
  (seed.find((x) => x.id === c?.id)
    ? "/cards/" + c.id + ".webp"
    : c?.image?.startsWith("https://assets.tcgdex.net/")
      ? c.image + "/low.webp"
      : "");
export const cm = (c) => c?.pricing?.cardmarket;
export const change = (c) =>
  cm(c)?.avg30 > 0 && cm(c).avg7 > 0
    ? 100 * (cm(c).avg7 / cm(c).avg30 - 1)
    : null;
export const price = (c, r) =>
  cm(c)?.avg7 > 0 ? cm(c).avg7 / r.rates.EUR : null;
export const fresh = (c, r) =>
  Date.now() - Date.parse(cm(c)?.updated) < DAY * 3 &&
  Date.now() - Date.parse(r.date) < 7 * DAY;
export function median(i) {
  const sales = i.sales
    .filter(
      (x) =>
        Date.now() - Date.parse(x.date) < 90 * DAY &&
        Date.parse(x.date) <= Date.now(),
    )
    .map((x) => x.amount)
    .sort((a, b) => a - b);
  return sales.length >= 3
    ? (sales[Math.floor(sales.length / 2)] +
        sales[Math.floor((sales.length - 1) / 2)]) /
        2
    : null;
}
export function value(i) {
  if (i.auth !== "Accepted" || i.sold) return null;
  return median(i) ?? i.manual ?? null;
}
export async function json(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
  if (!res.ok) throw Error("No results available");
  return res.json();
}
const api = "https://api.tcgdex.net/v2/en/cards";
export async function card(id) {
  const c = await json(api + "/" + encodeURIComponent(id));
  return { ...c, set: c.set.name };
}
export async function search(q) {
  const [name, num] = q.trim().split(/\s*#/);
  const a = await json(
    api +
      "?name=" +
      encodeURIComponent(name) +
      (num ? "&localId=" + encodeURIComponent(num) : ""),
  );
  return a.slice(-80).reverse();
}
export async function refresh(ids) {
  const r = await json(
    "https://api.frankfurter.dev/v1/latest?base=AUD&symbols=USD,EUR",
  );
  if (!r.rates.EUR || !r.rates.USD) throw Error();
  await db.meta.put({ ...r, id: "rates" });
  let count = 0;
  const queue = [...new Set(ids)];
  await Promise.all(
    Array.from({ length: 3 }, async () => {
      while (queue.length) {
        const id = queue.shift();
        try {
          const c = await card(id);
          await db.cards.put(c);
          count++;
          const w = await db.watch.get(id);
          if (!w || !fresh(c, r) || !price(c, r)) continue;
          const hit = w.target && price(c, r) <= w.target;
          const rise = cm(c).avg7 >= w.base * 1.1 && w.base > 0;
          const kind = hit
            ? "Below target"
            : rise
              ? "Up 10% since watching"
              : null;
          if (kind && kind !== w.kind) {
            await db.alerts.put({
              id: id + kind + cm(c).updated,
              card: id,
              time: Date.now(),
              text: c.name + " · " + kind + " · A$" + price(c, r).toFixed(2),
            });
          }
          await db.watch.update(id, { kind });
        } catch {}
      }
    }),
  );
  if (!count) throw Error();
  if (count === new Set(ids).size)
    await db.meta.put({ id: "checked", time: Date.now() });
  return count;
}
export async function crops(file, n = 1, gutter = 0) {
  const img = await createImageBitmap(file),
    result = [];
  if (img.width * img.height > 65000000) {
    img.close();
    throw Error("Please use a smaller photo");
  }
  for (let y = 0; y < n; y++)
    for (let x = 0; x < n; x++) {
      const w = img.width / n,
        h = img.height / n,
        k = Math.min(1, 1500 / Math.max(w, h));
      const canvas = document.createElement("canvas");
      canvas.width = w * k;
      canvas.height = h * k;
      canvas
        .getContext("2d")
        .drawImage(
          img,
          (x + gutter) * w,
          (y + gutter) * h,
          w * (1 - 2 * gutter),
          h * (1 - 2 * gutter),
          0,
          0,
          canvas.width,
          canvas.height,
        );
      result.push(canvas.toDataURL("image/jpeg", 0.84));
    }
  img.close();
  return result;
}
export async function readPhoto(photo) {
  const { createWorker } = await import("tesseract.js");
  const root = location.origin + "/ocr/";
  const worker = await createWorker("eng", 1, {
    workerPath: root + "worker.min.js",
    corePath: root + "tesseract-core-lstm.wasm.js",
    langPath: root.slice(0, -1),
    workerBlobURL: false,
  });
  try {
    await worker.setParameters({ tessedit_pageseg_mode: "11" });
    return (await worker.recognize(photo)).data.text;
  } finally {
    await worker.terminate();
  }
}
