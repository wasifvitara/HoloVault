import { defineConfig } from "vite";
import { existsSync, readFileSync } from "node:fs";
import { cloudSettings } from "./cloud-settings.mjs";
import pkg from "./package.json" with { type: "json" };

// The optional cloud copy: { url, key } from .local/cloud.json (never tracked),
// else HOLO_CLOUD_URL and HOLO_CLOUD_KEY. HOLO_CLOUD=off builds without it, and
// HOLO_CLOUD=env passes over the file, for a test build that must not name it.
function cloudConfig() {
  if (process.env.HOLO_CLOUD === "off") return null;
  const file = new URL("./.local/cloud.json", import.meta.url);
  return cloudSettings(
    existsSync(file) && process.env.HOLO_CLOUD !== "env"
      ? JSON.parse(readFileSync(file, "utf8"))
      : { url: process.env.HOLO_CLOUD_URL, key: process.env.HOLO_CLOUD_KEY },
  );
}
const cloud = cloudConfig();

export default defineConfig({
  define: {
    // Recorded in backup manifests so a file says which build wrote it.
    __APP_VERSION__: JSON.stringify(pkg.version),
    __CLOUD__: JSON.stringify(cloud),
  },
  plugins: cloud
    ? [
        {
          name: "holovault-cloud",
          transformIndexHtml: (html) =>
            html.replace("connect-src 'self'", "connect-src 'self' " + cloud.url),
          generateBundle() {
            // Read by the Android shell to allow exactly this host.
            this.emitFile({
              type: "asset",
              fileName: "cloud.txt",
              source: new URL(cloud.url).hostname,
            });
          },
        },
      ]
    : [],
});
