import { defineConfig } from "vite";
import pkg from "./package.json" with { type: "json" };

export default defineConfig({
  define: {
    // Recorded in backup manifests so a file says which build wrote it.
    __APP_VERSION__: JSON.stringify(pkg.version),
  },
});
