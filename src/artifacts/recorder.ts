import { eventBus } from "../events/event-bus.js";
import type { EventMap } from "../events/types.js";
import { capabilityRegistry, type CapabilityRegistry } from "../capabilities/registry.js";
import { resolveToolVersions } from "../capabilities/tool-versions.js";
import type { McpTask } from "../core/types.js";
import { config } from "../core/config.js";
import { resolveWithin, resolveWithinReal, sanitizeWorkspaceId } from "../utils/path-guard.js";
import * as artifactService from "./artifact.service.js";
import type { ArtifactInput } from "./types.js";

/**
 * Works out which artifacts a completed task produced, from its adapter
 * descriptor and result. Pure: no storage, no events.
 *
 * The convention is deliberately narrow for now: an operation that declares
 * exactly one output kind, and whose result carries `outputPath` (a file) or
 * `outputDir` (a directory) - which is how jadx and apktool already report
 * theirs. Operations that declare no outputs, several outputs, or return
 * neither key record nothing rather than guessing a mapping.
 */
export function extractArtifacts(
  task: McpTask,
  registry: CapabilityRegistry = capabilityRegistry,
): ArtifactInput[] {
  if (task.status !== "completed") return [];

  const operation = registry
    .getAdapter(task.agent)
    ?.operations.find((op) => op.name === task.operation);
  if (!operation?.outputs || operation.outputs.length !== 1) return [];

  const result = task.result;
  if (typeof result !== "object" || result === null) return [];
  const { outputPath, outputDir } = result as { outputPath?: unknown; outputDir?: unknown };

  const [kind] = operation.outputs;
  if (!kind) return [];
  const base = {
    workspaceId: task.workspaceId,
    kind,
    source: {
      taskId: task.id,
      agent: task.agent,
      operation: task.operation,
      capability: operation.capability,
    },
  };

  if (typeof outputPath === "string" && outputPath) {
    return [{ ...base, path: outputPath, pathType: "file" }];
  }
  if (typeof outputDir === "string" && outputDir) {
    return [{ ...base, path: outputDir, pathType: "directory" }];
  }
  return [];
}

/**
 * Agent-reported paths are untrusted: before recording one, prove it lives
 * inside WORKSPACES_ROOT/<workspaceId>/ (realpath-aware, so a symlink out of
 * the workspace doesn't launder an outside location into a trusted root).
 * Rejected paths are dropped with a logged warning instead of recorded -
 * the verifier treats a recorded artifact's path as its evidence root.
 */
async function rejectOutsideWorkspace(
  taskId: string,
  inputs: ArtifactInput[],
): Promise<ArtifactInput[]> {
  const kept: ArtifactInput[] = [];
  for (const input of inputs) {
    try {
      const workspaceRoot = resolveWithin(
        config.WORKSPACES_ROOT,
        sanitizeWorkspaceId(input.workspaceId),
      );
      await resolveWithinReal(workspaceRoot, input.path);
      kept.push(input);
    } catch (err) {
      console.warn(
        `[artifact-recorder] task ${taskId} reported ${input.pathType} artifact at ` +
          `${input.path}, outside its workspace ${input.workspaceId}; refusing to record it:`,
        err instanceof Error ? err.message : err,
      );
    }
  }
  return kept;
}

/**
 * Subscribes to finished tasks and records their artifacts. Like the
 * knowledge indexer it is never called directly: registered once at startup
 * (see core/server.ts) so the agents stay unaware of it. A failure here is
 * logged and never affects the task that produced the output.
 */
export function register() {
  eventBus.on("mcp.task.completed", onTaskCompleted);
}

async function onTaskCompleted({ task }: EventMap["mcp.task.completed"]) {
  try {
    const inputs = await rejectOutsideWorkspace(task.id, extractArtifacts(task));
    if (inputs.length === 0) return;

    // Which versions of the backend tools were installed when this was produced.
    const tools = await resolveToolVersions(capabilityRegistry.getAdapter(task.agent)?.backends);
    for (const input of inputs) {
      await artifactService.recordArtifact(tools ? { ...input, tools } : input);
    }
  } catch (err) {
    console.warn(
      `[artifact-recorder] could not record artifacts for task ${task.id}:`,
      err instanceof Error ? err.message : err,
    );
  }
}
