// execFileTree: the process-group-aware execFile. Real behavior (a wrapper
// binary whose grandchild survives Node's plain execFile timeout) is the
// bug these tests pin: on timeout the whole spawned group must be signaled,
// and a surviving grandchild is dead within the SIGKILL fallback window.

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, rm, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { execFileTree } from "../src/modules/mcp/agents/shared/exec-tree.js";

const execFileAsync = promisify(execFile);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "hexforge-exec-tree-"));
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const probe = (pid: number) =>
  new Promise<boolean>((resolve) => {
    try {
      process.kill(pid, 0);
      resolve(true);
    } catch {
      resolve(false);
    }
  });

describe("execFileTree", () => {
  it("returns stdout/stderr and resolves cleanly on exit 0", async () => {
    const { stdout } = await execFileTree("node", ["-e", "console.log('hi')"], {
      maxBuffer: 1024 * 1024,
    });
    expect(stdout.trim()).toBe("hi");
  }, 15000);

  it("rejects with stdout/stderr on non-zero exit (same shape as execFile)", async () => {
    await expect(
      execFileTree("node", ["-e", "console.error('boom'); process.exit(3)"], {
        maxBuffer: 1024 * 1024,
      }),
    ).rejects.toMatchObject({
      message: /Command failed/,
      code: "3",
      stderr: expect.stringContaining("boom"),
    });
  }, 15000);

  it("rejects with ENOENT for a missing binary", async () => {
    await expect(execFileTree("hexforge-definitely-not-here", [])).rejects.toMatchObject({
      code: "ENOENT",
    });
  }, 15000);

  it("on timeout kills the child - and any grandchild it spawned", async () => {
    // execFileTree runs a child that writes its own pid plus (once it has
    // spawned the detached grandchild) the grandchild's pid, then idles.
    // Node's plain execFile timeout leaves the detached grandchild alive;
    // execFileTree signals the whole group, so both must be gone after the
    // rejection.
    const scriptFile = path.join(root, "holder.cjs");
    const pidFile = path.join(root, "pids");
    await writeFile(
      scriptFile,
      [
        "const fs = require('node:fs');",
        "const { spawn } = require('node:child_process');",
        // No string-built code: the pid file path is passed as argv[2], so
        // nothing is interpolated into the generated script (CodeQL
        // js/bad-code-sanitization).
        "const pidFile = process.argv[2];",
        "fs.writeFileSync(pidFile, String(process.pid));",
        "const c = spawn(process.execPath, ['-e', 'setTimeout(() => fs.appendFileSync(process.argv[1], String.fromCharCode(10) + String(process.pid)), 50)', pidFile], { detached: true, stdio: 'ignore' });",
        "c.unref();",
        "setTimeout(() => {}, 60000);",
      ].join("\n"),
    );

    const run = execFileTree("node", [scriptFile, pidFile], { timeout: 1500 }).then(
      () => "resolved" as const,
      () => "rejected" as const,
    );

    let pids = "";
    for (let i = 0; i < 50 && !(pids.match(/\n/g) ?? []).length; i++) {
      await sleep(100);
      pids = await readFile(pidFile, "utf8").catch(() => "");
    }
    const [parentPid, childPid] = pids.trim().split("\n").map(Number);
    expect(parentPid).toBeGreaterThan(0);
    expect(childPid).toBeGreaterThan(0);

    expect(await run).toBe("rejected");
    await sleep(500);
    expect(await probe(parentPid)).toBe(false);
    expect(await probe(childPid)).toBe(false);
  }, 20000);
});
