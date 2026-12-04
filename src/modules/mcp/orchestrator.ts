import { nanoid } from "nanoid";
import type { McpTask, TaskDispatchRequest, McpAgentKind } from "../../core/types.js";
import { eventBus } from "../../events/event-bus.js";
import { capabilityRegistry } from "../../capabilities/registry.js";
import type { AdapterDescriptor } from "../../capabilities/types.js";
import { builtinDescriptors as d } from "../../capabilities/builtin.js";
import { ghidraHandler } from "./agents/ghidra.agent.js";
import { jadxHandler } from "./agents/jadx.agent.js";
import { apkMcpHandler } from "./agents/apkmcp.agent.js";
import { apktoolHandler } from "./agents/apktool.agent.js";
import { apksignerHandler } from "./agents/apksigner.agent.js";
import { aiHandler } from "./agents/ai.agent.js";
import { filesystemHandler } from "./agents/filesystem.agent.js";
import { adbHandler } from "./agents/adb.agent.js";
import { fridaHandler } from "./agents/frida.agent.js";
import { apkidHandler } from "./agents/apkid.agent.js";
import { verifyClaimsHandler } from "./agents/verify-claims.agent.js";
import { triageHandler } from "./agents/triage.agent.js";
import { resilienceHandler } from "./agents/resilience.agent.js";

/**
 * McpOrchestrator dispatches tasks to registered agent handlers and tracks
 * their lifecycle. Agent handlers are pluggable - each one wraps a local tool
 * (APKTool, JADX, Frida, ADB, filesystem ops) and runs in the MCP runtime.
 *
 * This no longer emits its own events directly - it publishes to the
 * shared Event Bus instead, so other
 * modules (WebSocket gateway, Job Engine, Knowledge Indexer) can
 * subscribe without holding a reference to the orchestrator.
 */
export type AgentHandler = (task: McpTask) => Promise<unknown>;

/**
 * How many finished tasks stay in memory (retaining their full results).
 * Configurable via MCP_TASK_RETENTION_LIMIT; a sensible default otherwise.
 * Queued/running tasks are never evicted, so an in-flight task's GET always
 * works; only old terminal tasks are dropped.
 */
const DEFAULT_TASK_RETENTION_LIMIT = 200;
function taskRetentionLimit(): number {
  const parsed = Number.parseInt(process.env.MCP_TASK_RETENTION_LIMIT ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TASK_RETENTION_LIMIT;
}

class McpOrchestrator {
  private tasks = new Map<string, McpTask>();
  private handlers = new Map<McpAgentKind, AgentHandler>();

  /**
   * `descriptor` is optional so existing agents and plugins keep working
   * unchanged; pass it to also join the capability registry. It is validated
   * first, so an invalid descriptor registers nothing.
   */
  registerAgent(
    kind: McpAgentKind,
    handler: AgentHandler,
    descriptor?: Omit<AdapterDescriptor, "kind">,
  ) {
    if (descriptor) capabilityRegistry.register({ ...descriptor, kind });
    this.handlers.set(kind, handler);
  }

  getTask(id: string): McpTask | undefined {
    return this.tasks.get(id);
  }

  listTasksForWorkspace(workspaceId: string): McpTask[] {
    return Array.from(this.tasks.values()).filter((t) => t.workspaceId === workspaceId);
  }

  async dispatch(req: TaskDispatchRequest): Promise<McpTask> {
    const now = new Date().toISOString();
    const task: McpTask = {
      id: nanoid(12),
      workspaceId: req.workspaceId,
      agent: req.agent,
      operation: req.operation,
      payload: req.payload ?? {},
      status: "queued",
      createdAt: now,
      updatedAt: now,
    };
    this.tasks.set(task.id, task);
    this.evictOldTasks();
    eventBus.emit("mcp.task.created", { task });
    eventBus.emit("mcp.task.updated", { task });

    // Fire and forget - execution happens async, updates flow via events.
    void this.execute(task);

    return task;
  }

  private async execute(task: McpTask) {
    const handler = this.handlers.get(task.agent);
    this.updateTask(task.id, { status: "running" });

    if (!handler) {
      this.updateTask(task.id, {
        status: "failed",
        error: `No handler registered for agent "${task.agent}"`,
      });
      return;
    }

    try {
      const result = await handler(task);
      this.updateTask(task.id, { status: "completed", result });
    } catch (err) {
      this.updateTask(task.id, {
        status: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Keeps the Map bounded: while over the retention limit, drops the oldest
   * task that has already reached a terminal state (oldest by insertion
   * order, which matches createdAt since dispatch() appends). Terminal tasks
   * are done - their result has already been consumed/published via events -
   * so dropping them only means a later GET by id returns undefined, never
   * that a live task is disturbed. If nothing is terminal yet (a burst of
   * concurrent running tasks with a tiny limit), we keep them all rather
   * than evict something still in flight.
   */
  private evictOldTasks() {
    const limit = taskRetentionLimit();
    while (this.tasks.size > limit) {
      let evicted = false;
      for (const [id, task] of this.tasks) {
        if (task.status === "completed" || task.status === "failed") {
          this.tasks.delete(id);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  private updateTask(id: string, patch: Partial<McpTask>) {
    const existing = this.tasks.get(id);
    if (!existing) return;
    const updated = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.tasks.set(id, updated);
    this.evictOldTasks();

    eventBus.emit("mcp.task.updated", { task: updated });
    if (updated.status === "completed") eventBus.emit("mcp.task.completed", { task: updated });
    if (updated.status === "failed") eventBus.emit("mcp.task.failed", { task: updated });
  }
}

export const orchestrator = new McpOrchestrator();

// --- Real agent handlers -------------------------------------------------
orchestrator.registerAgent("ghidra", ghidraHandler, d.ghidra);
orchestrator.registerAgent("jadx", jadxHandler, d.jadx);
orchestrator.registerAgent("apkmcp", apkMcpHandler, d.apkmcp);
orchestrator.registerAgent("apktool", apktoolHandler, d.apktool);
orchestrator.registerAgent("apksigner", apksignerHandler, d.apksigner);
orchestrator.registerAgent("ai", aiHandler, d.ai);
orchestrator.registerAgent("filesystem", filesystemHandler, d.filesystem);
orchestrator.registerAgent("adb", adbHandler, d.adb);
orchestrator.registerAgent("frida", fridaHandler, d.frida);
orchestrator.registerAgent("apkid", apkidHandler, d.apkid);
orchestrator.registerAgent("triage", triageHandler, d.triage);
orchestrator.registerAgent("resilience", resilienceHandler, d.resilience);
orchestrator.registerAgent("verify-claims", verifyClaimsHandler, d.verifyClaims);
