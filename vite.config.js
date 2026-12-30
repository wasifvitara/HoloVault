import { defineConfig } from "vite";
import { existsSync, readFileSync } from "node:fs";
import pkg from "./package.json" with { type: "json" };

// The optional cloud copy: { url, key } from .local/cloud.json (never tracked),
// else HOLO_CLOUD_URL and HOLO_CLOUD_KEY. HOLO_CLOUD=off builds without it.
function cloudConfig() {
  if (process.env.HOLO_CLOUD === "off") return null;
  const file = new URL("./.local/cloud.json", import.meta.url);
  const { url, key } = existsSync(file)
    ? JSON.parse(readFileSync(file, "utf8"))
    : { url: process.env.HOLO_CLOUD_URL, key: process.env.HOLO_CLOUD_KEY };
  if (!url && !key) return null;
  if (
    typeof url !== "string" ||
    !/^(https:\/\/[a-z0-9]{20}\.supabase\.co|http:\/\/127\.0\.0\.1:\d{1,5})$/.test(url)
  )
    throw new Error("Cloud address refused: expected https://<project>.supabase.co");
  if (typeof key !== "string" || !key || !isPublic(key))
    throw new Error("Cloud key refused: only the publishable key may be built in");
  return { url, key };
}
// The secret key would give anyone holding the APK the whole project.
function isPublic(key) {
  if (/^sb_publishable_[\w-]+$/.test(key)) return true;
  try {
    const claims = JSON.parse(Buffer.from(key.split(".")[1], "base64url").toString());
    return claims.role === "anon";
  } catch {
    return false;
  }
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
