import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

function workerHash(): string {
  const p = path.resolve(__dirname, "public/worker.js");
  if (!fs.existsSync(p)) return "dev";
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex").slice(0, 8);
}

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
  define: {
    __WORKER_HASH__: JSON.stringify(workerHash()),
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
    rollupOptions: {
      output: {
        manualChunks: {
          "vendor-ui": ["radix-ui", "lucide-react", "sonner"],
        },
      },
    },
  },
});
