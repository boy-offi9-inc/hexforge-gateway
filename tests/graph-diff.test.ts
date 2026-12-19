import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type * as graphModule from "../src/graph/graph.service.js";

// Real graph.service against real local storage in a throwaway DATA_DIR with
// a fresh module graph per test - same harness as graph-service.test.ts.
let dataDir: string;
let graph: typeof graphModule;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "hexforge-graph-diff-"));
  vi.resetModules();
  vi.stubEnv("DATA_DIR", dataDir);
  graph = await import("../src/graph/graph.service.js");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dataDir, { recursive: true, force: true });
});

describe("normalizeSignature", () => {
  it("reduces param types to their last segment and drops whitespace", () => {
    const n = graph.normalizeSignature;
    expect(n("com.acme.Keep.check(java.lang.String)")).toBe("com.acme.Keep.check(String)");
    expect(n("com.acme.Keep.check(String)")).toBe("com.acme.Keep.check(String)");
    expect(n("com.acme.K.run ( android.content.Context , int[] )")).toBe(
      "com.acme.K.run(Context,int[])",
    );
    // no parens: passthrough; empty params stay empty
    expect(n("com.acme.Plain")).toBe("com.acme.Plain");
    expect(n("com.acme.K.run()")).toBe("com.acme.K.run()");
    // generic bracket belongs to the type's last segment, not stripped blindly
    expect(n("com.acme.K.f(java.util.List<String>)")).toBe("com.acme.K.f(List<String>)");
  });
});

describe("diffGraph", () => {
  it("classifies added / removed / unchanged entities by (type, name)", async () => {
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
      modified: 0,
      unchanged: 2,
      byType: {
        class: { added: 1, removed: 1, modified: 0 },
        url: { added: 1, removed: 0, modified: 0 },
      },
    });
    // Sorted by type then name
    expect(diff.added.map((e) => e.type)).toEqual(["class", "url"]);
  });

  it("reports a signature-spelling change as modified, not add+remove", async () => {
    await graph.upsertEntity({
      workspaceId: "sig-from",
      type: "method",
      name: "com.acme.Keep.check(java.lang.String)",
    });
    await graph.upsertEntity({
      workspaceId: "sig-to",
      type: "method",
      name: "com.acme.Keep.check(String)",
    });
    const diff = await graph.diffGraph("sig-from", "sig-to");
    expect(diff.added).toHaveLength(0);
    expect(diff.removed).toHaveLength(0);
    expect(diff.summary.modified).toBe(1);
    expect(diff.summary.unchanged).toBe(0); // modified is its own bucket
    expect(diff.modified?.[0].from.name).toBe("com.acme.Keep.check(java.lang.String)");
    expect(diff.modified?.[0].to.name).toBe("com.acme.Keep.check(String)");
    expect(diff.summary.byType.method).toEqual({ added: 0, removed: 0, modified: 1 });
  });

  it("modified overflow sets truncated and the summary stays exact", async () => {
    for (let i = 0; i < 4; i++) {
      await graph.upsertEntity({
        workspaceId: "mo-from",
        type: "method",
        name: `com.acme.K.f${i}(java.lang.String)`,
      });
      await graph.upsertEntity({
        workspaceId: "mo-to",
        type: "method",
        name: `com.acme.K.f${i}(String)`,
      });
    }
    const diff = await graph.diffGraph("mo-from", "mo-to", { maxEntities: 2 });
    expect(diff.modified).toHaveLength(2);
    expect(diff.summary.modified).toBe(4);
    expect(diff.truncated).toBe(true);
  });

  it("different param counts stay distinct - an overload change is add+remove", async () => {
    await graph.upsertEntity({ workspaceId: "ov-from", type: "method", name: "com.acme.K.f(String)" });
    await graph.upsertEntity({ workspaceId: "ov-to", type: "method", name: "com.acme.K.f(String,int)" });
    const diff = await graph.diffGraph("ov-from", "ov-to");
    expect(diff.added).toHaveLength(1);
    expect(diff.removed).toHaveLength(1);
    expect(diff.summary.modified).toBe(0);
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
