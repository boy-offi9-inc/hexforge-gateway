#!/usr/bin/env node
/**
 * `npm run cli:install` - puts `hf` on PATH so any terminal (any Termux
 * session, any folder) can talk to a running Gateway, mexaroot-style.
 *
 * Install target, first writable match:
 *   1. $PREFIX/bin (Termux - already on PATH)
 *   2. /usr/local/bin (when writable - usually root or sudo-capable boxes)
 *   3. ~/.local/bin (created if needed; PATH hint printed when it isn't on PATH)
 *
 * Idempotent: re-running replaces the symlink with a fresh one.
 */
import { mkdirSync, symlinkSync, unlinkSync, existsSync, chmodSync, readFileSync } from "node:fs";
import { homedir, platform } from "node:os";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const hfSh = path.join(here, "hf.sh");
const candidates = [];
if (process.env.PREFIX) candidates.push(path.join(process.env.PREFIX, "bin")); // Termux
candidates.push("/usr/local/bin", path.join(homedir(), ".local", "bin"));

let target;
let needsPathHint = false;
for (const dir of candidates) {
  try {
    mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, ".hf-install-probe");
    try { unlinkSync(probe); } catch {} // a crashed earlier run leaves the probe behind
    symlinkSync(hfSh, probe);
    unlinkSync(probe);
    target = dir;
    if (!process.env.PATH.split(path.delimiter).includes(dir)) needsPathHint = true;
    break;
  } catch {
    /* not writable - try the next candidate */
  }
}
if (!target) {
  console.error("No writable bin directory found (tried: " + candidates.join(", ") + ").");
  process.exit(1);
}

const dest = path.join(target, "hf");
try {
  unlinkSync(dest);
} catch {}
symlinkSync(hfSh, dest);

// hf.sh must stay executable; git keeps the bit, but a copied checkout may not.
chmodSync(hfSh, 0o755);

const pkg = JSON.parse(readFileSync(path.join(here, "..", "package.json"), "utf8"));
console.log(`hf installed at ${dest} (v${pkg.version ?? "dev"})`);
console.log(`Gateway URL defaults to http://localhost:8080 - set HEXFORGE_URL to point elsewhere.`);
if (needsPathHint) {
  console.log(`NOTE: ${target} is not on PATH yet. Add it to your shell profile:`);
  console.log(`  echo 'export PATH="$PATH:${target}"' >> ~/.bashrc && source ~/.bashrc`);
} else {
  console.log("Try it from any terminal: hf --version");
}
if (platform() === "android") {
  console.log("Termux: open a NEW session for PATH changes to take effect.");
}
