import react from "@vitejs/plugin-react";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// base "./" so the service can serve ui/dist from any mount path. fs.allow: the dev server may also serve the one file the UI imports
// from outside its folder, the CLI's evidence registry (lib/pages.ts, #777); the build bundles it either way.
export default defineConfig({
  base: "./",
  plugins: [react()],
  server: {
    proxy: { "/v1": "http://127.0.0.1:7777" },
    fs: { allow: [fileURLToPath(new URL(".", import.meta.url)), fileURLToPath(new URL("../../../loki-ts/src/cli/registry.ts", import.meta.url))] },
  },
});
