import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// resolveWithinReal is pure fs, so those tests need no config. The filesystem
// agent tests do: config reads WORKSPACES_ROOT at import time, so it is
// stubbed (and the module freshly imported) in beforeAll below.
let wsRoot: string;
let escapeDir: string;

beforeAll(async () => {
  wsRoot = await mkdtemp(path.join(tmpdir(), "hexforge-symlink-ws-"));
  escapeDir = await mkdtemp(path.join(tmpdir(), "hexforge-symlink-out-"));
  vi.stubEnv("WORKSPACES_ROOT", wsRoot);
});

afterEach(async () => {
  vi.resetModules();
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await rm(wsRoot, { recursive: true, force: true });
  await rm(escapeDir, { recursive: true, force: true });
});

describe("resolveWithinReal", () => {
  it("allows a target inside the root, existing or not", async () => {
    const { resolveWithinReal } = await import("../src/utils/path-guard.js");
    const inside = path.join(wsRoot, "ws1", "a.txt");
    await expect(resolveWithinReal(wsRoot, inside)).resolves.toBe(path.resolve(inside));
  });

  it("refuses a plain traversal out of the root", async () => {
    const { resolveWithinReal } = await import("../src/utils/path-guard.js");
    await expect(resolveWithinReal(wsRoot, path.join(wsRoot, "..", "x"))).rejects.toThrow(
      /Refusing path outside/,
    );
  });

  it("refuses an existing symlink inside the root pointing outside", async () => {
    const { resolveWithinReal } = await import("../src/utils/path-guard.js");
    await mkdir(path.join(wsRoot, "ws1"), { recursive: true });
    await symlink(escapeDir, path.join(wsRoot, "ws1", "escape"));
    await expect(
      resolveWithinReal(wsRoot, path.join(wsRoot, "ws1", "escape", "x.txt")),
    ).rejects.toThrow(/Refusing path outside/);
  });

  it("accepts a non-existing file under a symlinked ancestor that stays inside", async () => {
    const { resolveWithinReal } = await import("../src/utils/path-guard.js");
    await symlink(path.join(wsRoot, "ws1"), path.join(wsRoot, "ws1-link"));
    await expect(
      resolveWithinReal(wsRoot, path.join(wsRoot, "ws1-link", "b.txt")),
    ).resolves.toBe(path.resolve(path.join(wsRoot, "ws1-link", "b.txt")));
  });
});

describe("filesystem agent write/delete symlink sandbox", () => {
  const task = (operation: string, payload: Record<string, unknown>) =>
    ({
      id: "t1",
      workspaceId: "ws1",
      agent: "filesystem",
      operation,
      payload,
      status: "completed",
      createdAt: "",
      updatedAt: "",
    }) as Parameters<typeof import("../src/modules/mcp/agents/filesystem.agent.js").filesystemHandler>[0];

  it("write to a new file inside the workspace still works", async () => {
    const { filesystemHandler } = await import(
      "../src/modules/mcp/agents/filesystem.agent.js"
    );
    const target = path.join(wsRoot, "ws1", "ok.txt");
    const result = (await filesystemHandler(
      task("write", { filePath: target, content: "hello" }),
    )) as { filePath: string; bytesWritten: number };
    expect(existsSync(target)).toBe(true);
    expect(result.bytesWritten).toBe(5);
  });

  it("refuses a write through a symlink that points outside the workspace", async () => {
    const { filesystemHandler } = await import(
      "../src/modules/mcp/agents/filesystem.agent.js"
    );
    const escapee = path.join(escapeDir, "written-outside.txt");
    await mkdir(path.join(wsRoot, "ws1"), { recursive: true });
    const escapeLink = path.join(wsRoot, "ws1", "escape");
    if (!existsSync(escapeLink)) await symlink(escapeDir, escapeLink);

    await expect(
      filesystemHandler(task("write", { filePath: path.join(wsRoot, "ws1", "escape", "x.txt"), content: "no" })),
    ).rejects.toThrow(/Refusing to write\/delete outside/);
    await expect(
      filesystemHandler(task("write", { filePath: escapee, content: "no" })),
    ).rejects.toThrow(/Refusing to write\/delete outside/);
    expect(existsSync(escapee)).toBe(false);
  });

  it("refuses a delete through a symlink that points outside, leaving the target intact", async () => {
    const { filesystemHandler } = await import(
      "../src/modules/mcp/agents/filesystem.agent.js"
    );
    await mkdir(path.join(wsRoot, "ws1"), { recursive: true });
    const escapeLink = path.join(wsRoot, "ws1", "escape");
    if (!existsSync(escapeLink)) await symlink(escapeDir, escapeLink);

    await expect(
      filesystemHandler(task("delete", { filePath: path.join(wsRoot, "ws1", "escape") })),
    ).rejects.toThrow(/Refusing to write\/delete outside/);
    expect(existsSync(escapeDir)).toBe(true);
  });
});
