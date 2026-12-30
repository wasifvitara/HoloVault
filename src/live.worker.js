import { handle } from "./livework.js";

onmessage = async ({ data }) => {
  try {
    postMessage({ id: data.id, result: await handle(data) });
  } catch (e) {
    postMessage({ id: data.id, error: String(e?.message || e) });
  }
  data.img?.close?.();
};
