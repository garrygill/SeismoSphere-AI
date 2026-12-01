import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { resolve } from "path";

// The Live section is built into docs/live/ and served next to the existing globe app (docs/app/).
// The analysis code in supabase/functions/_shared is shared with the server functions.
export default defineConfig({
  plugins: [react()],
  base: "./",
  resolve: { alias: { "@intel": resolve(__dirname, "../supabase/functions/_shared/intel.ts") } },
  build: {
    outDir: "../docs/live", emptyOutDir: true, chunkSizeWarningLimit: 900,
    rollupOptions: {
      input: { index: resolve(__dirname, "index.html"), popup: resolve(__dirname, "src/popup.tsx") },
      output: { entryFileNames: (c) => (c.name === "popup" ? "popup.js" : "assets/[name]-[hash].js") },
    },
  },
  test: { include: ["src/**/*.test.ts"] },
});
