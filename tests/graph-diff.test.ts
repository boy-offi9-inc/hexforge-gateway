import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as graphModule from "../src/graph/graph.service.js";

// Real graph.service against real local storage in a throwaway DATA_DIR with
// a fresh module graph per test - same harness as graph-service.test.ts.
let dataDir: string;
let graph: typeof graphModule;
let artifacts: typeof import("../src/artifacts/artifact.service.js");

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "hexforge-graph-diff-"));
  vi.resetModules();
  vi.stubEnv("DATA_DIR", dataDir);
  graph = await import("../src/graph/graph.service.js");
  artifacts = await import("../src/artifacts/artifact.service.js");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dataDir, { recursive: true, force: true });
});

describe("diffGraph", () => {
  it("classifies added / removed / unchanged entities by (type, name)", async () => {
    await artifacts.recordArtifact({ workspaceId: "ws-from", kind: "java-sources", path: "/f", pathType: "directory" });
    await artifacts.recordArtifact({ workspaceId: "ws-to", kind: "java-sources", path: "/t", pathType: "directory" });
    await graph.upsertEntity({ workspaceId: "ws-from", type: "class", name: "com.acme.Keep" });
    await graph.upsertEntity({ workspaceId: "ws-from", type: "class", name: "com.acme.Dropped" });
    await graph.upsertEntity({ workspaceId: "ws-from", type: "method", name: "com.acme.Keep.run()" });
    await graph.upsertEntity({ workspaceId: "ws-to", type: "class", name: "com.acme.Keep" });
    await graph.upsertEntity({ workspaceId: "ws-to", type: "class", name: "com.acme.NewOne" });
    await graph.upsertEntity({ workspaceId: "ws-to", type: "method", name: "com.acme.Keep.run()" });
    await graph.upsertEntity({ workspaceId: "ws-to", type: "url", name: "https://new.example.com" });

    const diff = await graph.diffGraph("ws-from", "ws-to");
    expect(diff.added.map((e) => `${e.type}:${e.name}`).sort()).toEqual([
      "class:com.acme.NewOne",
      "url:https://new.example.com",
    ]);
    expect(diff.removed.map((e) => `${e.type}:${e.name}`)).toEqual(["class:com.acme.Dropped"]);
    expect(diff.summary).toEqual({
      added: 2,
      removed: 1,
      unchanged: 2,
      byType: {
        class: { added: 1, removed: 1 },
        url: { added: 1, removed: 0 },
      },
    });
    // Sorted by type then name
    expect(diff.added.map((e) => e.type)).toEqual(["class", "url"]);
  });

  it("caps arrays and flags truncation while keeping the summary exact", async () => {
    for (let i = 0; i < 5; i++) {
      await graph.upsertEntity({ workspaceId: "cap-a", type: "class", name: `com.acme.A${i}` });
      await graph.upsertEntity({ workspaceId: "cap-b", type: "class", name: `com.acme.B${i}` });
    }
    const diff = await graph.diffGraph("cap-a", "cap-b", { maxEntities: 2 });
    expect(diff.added).toHaveLength(2);
    expect(diff.removed).toHaveLength(2);
    expect(diff.summary.added).toBe(5);
    expect(diff.summary.removed).toBe(5);
    expect(diff.truncated).toBe(true);
  });

  it("an empty workspace diffs as all-removed / all-added", async () => {
    await graph.upsertEntity({ workspaceId: "empty-from", type: "class", name: "com.acme.Solo" });
    const diff = await graph.diffGraph("empty-from", "empty-to");
    expect(diff.summary.added).toBe(0);
    expect(diff.summary.removed).toBe(1);
    const other = await graph.diffGraph("empty-to", "empty-from");
    expect(other.summary.added).toBe(1);
    expect(other.summary.removed).toBe(0);
  });
});
