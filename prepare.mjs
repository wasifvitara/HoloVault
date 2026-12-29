import { mkdir, copyFile, access, writeFile } from "node:fs/promises";
import cards from "./src/seed.json" with { type: "json" };
for (const name of ["ocr", "cards"])
  await mkdir("public/" + name, { recursive: true });
for (const src of [
  "tesseract.js/dist/worker.min.js",
  "tesseract.js-core/tesseract-core-lstm.wasm.js",
  "@tesseract.js-data/eng/4.0.0_best_int/eng.traineddata.gz",
]) {
  await copyFile("node_modules/" + src, "public/ocr/" + src.split("/").pop());
}
for (const card of cards) {
  const path = "public/cards/" + card.id + ".webp";
  try {
    await access(path);
  } catch {
    const res = await fetch(card.image + "/low.webp");
    if (!res.ok) throw Error("Thumbnail unavailable: " + card.id);
    await writeFile(path, new Uint8Array(await res.arrayBuffer()));
  }
}
