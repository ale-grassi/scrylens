#!/usr/bin/env node
// Copy the compiled `scrylens_wasm.wasm` binary into `worker/src/scrylens_wasm.wasm` before `wrangler dev/deploy`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const workerRoot = path.resolve(here, "..");
const repoRoot = path.resolve(workerRoot, "..");
const dest = path.join(workerRoot, "src", "scrylens_wasm.wasm");

const releaseWasm = path.join(
  repoRoot,
  "wasm",
  "target",
  "wasm32-unknown-unknown",
  "release",
  "scrylens_wasm.wasm"
);

let src = null;
if (fs.existsSync(releaseWasm)) {
  src = releaseWasm;
} else {
  const distDir = path.join(repoRoot, "web", "dist");
  const manifestPath = path.join(distDir, "manifest.json");
  if (fs.existsSync(manifestPath)) {
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (typeof manifest.wasm_file === "string" && manifest.wasm_file) {
      const candidate = path.join(distDir, manifest.wasm_file);
      if (fs.existsSync(candidate)) src = candidate;
    }
  }
}

if (!src) {
  console.error(
    "Could not find compiled scrylens_wasm.wasm.\n" +
      "Build it first with:\n" +
      "  cargo build --locked --release --target wasm32-unknown-unknown --manifest-path wasm/Cargo.toml"
  );
  process.exit(1);
}

fs.copyFileSync(src, dest);
const sz = fs.statSync(dest).size;
console.log(`Synced ${path.relative(repoRoot, src)} -> ${path.relative(repoRoot, dest)} (${(sz / 1024).toFixed(1)} KB)`);
