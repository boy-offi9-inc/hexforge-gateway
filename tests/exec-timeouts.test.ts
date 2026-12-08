// Exec timeouts on the local-tool agents.
//
// adb, jadx and apktool drive real binaries through execFile; before this
// suite existed none of them bounded how long a hung binary could keep a
// task running (apksigner/ghidra/frida already did). These tests mock
// node:child_process the way apksigner.test.ts does and assert the exact
// `timeout` option every invocation carries, plus that the agents still
// succeed end-to-end with a cooperative fake. Real binary behavior (what
// actually hangs) is covered by the runtime smoke checks, not unit tests.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { McpTask } from "../src/core/types.js";

type ExecResult = { stdout?: string; stderr?: string } | void;

function makeTask(operation: string, payload: Record<string, unknown>): McpTask {
  return {
    id: "t-timeout",
    workspaceId: "ws-timeout",
    agent: "adb",
    operation,
    payload,
    status: "queued",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  } as unknown as McpTask;
}

// Vite can't resolve variable dynamic imports, so keep the module loading
// per-agent but with fully static import() calls.
async function loadAgent(
  name: "adb" | "jadx" | "apktool",
  impl: (file: string, args: string[]) => ExecResult,
) {
  // The agents shell out through execFileTree (spawn-based, process-group
  // kill on timeout), so the fake stands in for spawn: the third argument
  // is the exec options object the assertions below check for `timeout`.
  const execMock = vi.fn(
    (file: string, args: string[], opts: unknown, cb?: (...a: unknown[]) => void) => {
      // Serves both shapes: callback-style execFile (adb/jadx) and the
      // spawn-style child execFileTree needs.
      const child = (() => {
        const listeners: Record<string, ((...a: unknown[]) => void)[]> = {};
        const c = {
          pid: 4242,
          stdout: { on: () => undefined },
          stderr: { on: () => undefined },
          on: (ev: string, fn: (...a: unknown[]) => void) => {
            (listeners[ev] ??= []).push(fn);
            return c;
          },
          kill: vi.fn(),
        };
        return c;
      })();
      const emit = (ev: string, ...a: unknown[]) => queueMicrotask(() => {
        const listeners: Record<string, ((...a: unknown[]) => void)[]> = (child as never as { __l: Record<string, ((...a: unknown[]) => void)[]> }).__l;
        listeners[ev]?.forEach((fn) => fn(...a));
      });
      (child as never as { __l: Record<string, ((...a: unknown[]) => void)[]> }).__l = {};
      const on = (ev: string, fn: (...a: unknown[]) => void) => {
        ((child as never as { __l: Record<string, ((...a: unknown[]) => void)[]> }).__l)[ev] ??= [];
        ((child as never as { __l: Record<string, ((...a: unknown[]) => void)[]> }).__l)[ev].push(fn);
        return child;
      };
      (child as { on: typeof on }).on = on;
      if (cb) {
        try {
          const r = impl(file, args) ?? {};
          queueMicrotask(() => cb(null, { stdout: r.stdout ?? "", stderr: r.stderr ?? "" }));
        } catch (err) {
          queueMicrotask(() => cb(err));
        }
      } else {
        try {
          impl(file, args);
          emit("close", 0, null);
        } catch (err) {
          emit("error", err);
        }
      }
      return child;
    },
  );
  vi.resetModules();
  vi.stubEnv("DATA_DIR", path.join(root, "data"));
  vi.stubEnv("WORKSPACES_ROOT", path.join(root, "workspaces"));
  vi.doMock("node:child_process", () => ({
    spawn: execMock,
    // adb/jadx still shell out through plain execFile (out of scope here);
    // the same fake serves the callback shape.
    execFile: execMock,
  }));
  const mod =
    name === "adb"
      ? await import("../src/modules/mcp/agents/adb.agent.js")
      : name === "jadx"
        ? await import("../src/modules/mcp/agents/jadx.agent.js")
        : await import("../src/modules/mcp/agents/apktool.agent.js");
  const handler = ((mod as Record<string, unknown>)[`${name}Handler`] ??
    (mod as Record<string, unknown>).apktoolHandler) as (task: McpTask) => Promise<unknown>;
  return { handler, execMock };
}

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(os.tmpdir(), "hexforge-exec-timeout-"));
});

afterEach(async () => {
  vi.doUnmock("node:child_process");
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

describe("exec timeouts", () => {
  it("adb devices carries a 10 minute timeout", async () => {
    const listing = "List of devices attached\nSERIAL1\tdevice usb:1 product:x\n";
    const { handler, execMock } = await loadAgent("adb", () => ({ stdout: listing }));

    const result = (await handler(makeTask("devices", {}))) as { devices: unknown[] };

    expect(result.devices).toHaveLength(1);
    const [file, , opts] = execMock.mock.calls[0];
    expect(file).toBe("adb");
    expect(opts).toMatchObject({ timeout: 10 * 60 * 1000 });
  });

  it("jadx decompile carries a 10 minute timeout", async () => {
    const apk = path.join(root, "app.apk");
    await writeFile(apk, "apk bytes");
    const { handler, execMock } = await loadAgent("jadx", (_file, args) => {
      const dir = args[args.indexOf("-d") + 1];
      // jadx "produces" output; the handler lists the dir afterwards.
      writeFileSync(path.join(dir, "Class.java"), "class Class {}\n");
    });

    await handler(makeTask("decompile", { apkPath: apk }));

    const [, , opts] = execMock.mock.calls[0];
    expect(opts).toMatchObject({ timeout: 10 * 60 * 1000 });
  });

  it("apktool decode carries a 10 minute timeout", async () => {
    const apk = path.join(root, "app.apk");
    await writeFile(apk, "apk bytes");
    const { handler, execMock } = await loadAgent("apktool", (_file, args) => {
      const dir = args[args.indexOf("-o") + 1];
      // apktool itself creates the -o directory; the fake has to do it here.
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, "AndroidManifest.xml"), "<manifest/>\n");
    });

    const result = (await handler(makeTask("decode", { apkPath: apk }))) as {
      fileCount: number;
    };

    expect(result.fileCount).toBe(1);
    const [, , opts] = execMock.mock.calls[0];
    expect(opts).toMatchObject({ timeout: 10 * 60 * 1000 });
  });

  it("apktool build carries a 15 minute timeout", async () => {
    const projectDir = path.join(root, "project");
    await mkdir(projectDir, { recursive: true });
    await writeFile(path.join(projectDir, "apktool.yml"), "apkFormat: single\n");
    await writeFile(
      path.join(projectDir, "AndroidManifest.xml"),
      '<?xml version="1.0" encoding="utf-8"?>\n<manifest package="com.example.app"/>\n',
    );
    const { handler, execMock } = await loadAgent("apktool", (_file, args) => {
      const out = args[args.indexOf("-o") + 1];
      writeFileSync(out, "rebuilt apk bytes");
    });

    const result = (await handler(makeTask("build", { inputDir: projectDir }))) as {
      outputPath: string;
    };

    expect(result.outputPath).toContain("rebuilt.apk");
    const [, , opts] = execMock.mock.calls[0];
    expect(opts).toMatchObject({ timeout: 15 * 60 * 1000 });
  });
});
