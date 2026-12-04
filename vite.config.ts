import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { cloudflare } from "@cloudflare/vite-plugin";

export default defineConfig({
  plugins: [react(), cloudflare()],
  // silk-wasm 用 new URL("silk.wasm", import.meta.url) 加载 wasm，预构建会打断这个路径
  optimizeDeps: { exclude: ["silk-wasm"] },
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          if (!id.includes("node_modules")) return;
          if (id.includes("/react/") || id.includes("/react-dom/") || id.includes("/scheduler/")) {
            return "vendor-react";
          }
          if (id.includes("/@codemirror/") || id.includes("/@lezer/")) {
            return "vendor-codemirror";
          }
          if (
            id.includes("/marked") ||
            id.includes("/highlight.js/") ||
            id.includes("/dompurify/") ||
            id.includes("/gemoji/")
          ) {
            return "vendor-markdown";
          }
        },
      },
    },
  },
});
