import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const file = path.join(root, "node_modules", "p-queue", "dist", "index.js");

if (!fs.existsSync(file)) {
  console.warn("[patch-p-queue] node_modules/p-queue not found; skipping");
  process.exit(0);
}

const marker = "Patched for Obsidian";
const src = fs.readFileSync(file, "utf8");
if (src.includes(marker)) {
  process.exit(0);
}

const lines = src.split(/\r?\n/);
let changed = false;
const patched = lines.map((line) => {
  if (
    line.includes("globalThis.process") &&
    line.includes("node:events") &&
    line.includes("setMaxListeners")
  ) {
    changed = true;
    return [
      "        // Patched for Obsidian (Electron renderer): this class extends the renderer's",
      "        // EventTarget, which node:events' setMaxListeners rejects. Skip that call.",
    ].join("\n");
  }
  return line;
});

if (changed) {
  fs.writeFileSync(file, patched.join("\n"));
  console.log("[patch-p-queue] patched node_modules/p-queue/dist/index.js");
} else {
  console.log("[patch-p-queue] no matching call found; nothing to patch");
}
