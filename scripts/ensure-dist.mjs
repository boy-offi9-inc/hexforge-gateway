#!/usr/bin/env node
/**
 * Builds dist/ only when it's missing, so `npm start` works on a fresh
 * clone without a manual `npm run build` - and without paying a full
 * tsc pass on every start when dist/ is already current.
 */
import { existsSync } from "node:fs";
import { spawnSync } from "node:child_process";

if (existsSync(new URL("../dist/index.js", import.meta.url))) {
  process.exit(0);
}
console.log("dist/ missing - building once (this can take ~30s)...");
const res = spawnSync("npm", ["run", "build"], { stdio: "inherit" });
process.exit(res.status ?? 1);
