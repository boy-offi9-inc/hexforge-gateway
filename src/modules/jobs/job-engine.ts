import { nanoid } from "nanoid";
import type { Job, JobSpec } from "../../core/types.js";
import { eventBus } from "../../events/event-bus.js";
import type { EventMap } from "../../events/types.js";
import { orchestrator } from "../mcp/orchestrator.js";
import * as jobService from "./job.service.js";

function persist(job: Job) {
  // Fire and forget, same pattern as runAttempt() below - a failed write
  // shouldn't stall or crash the live job, it just means this snapshot
  // won't survive a restart. jobService already falls back to local
  // storage internally, so this only rejects on a genuinely unexpected
  // error (e.g. disk full).
  void jobService.persistJob(job).catch((err) => {
    console.warn(`[job-engine] failed to persist job ${job.id}:`, err);
  });
}

/**
 * How many jobs stay in the in-memory Map (retaining payloads/results).
 * Configurable via JOB_RETENTION_LIMIT; persisted storage keeps everything,
 * so eviction only bounds memory - a GET of an evicted old job just
 * returns 404 the way any unknown id would. Queued/running jobs are never
 * evicted, so an in-flight job is always retrievable.
 */
const DEFAULT_JOB_RETENTION_LIMIT = 200;
function jobRetentionLimit(): number {
  const parsed = Number.parseInt(process.env.JOB_RETENTION_LIMIT ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_JOB_RETENTION_LIMIT;
}

/**
 * JobEngine wraps a single MCP task dispatch with retry logic. Per the
 * Workspace -> Workflow -> Jobs -> Tasks -> MCP Agents flow, a Job is
 * the retryable unit; the Workflow Engine
 * composes several Jobs together, calling jobEngine.submit() the same
 * way a route can directly for a single-step case.
 *
 * A Job creates a fresh McpTask on each attempt (via the orchestrator) and
 * listens for that specific task's terminal state on the Event Bus. On
 * failure, if attempts remain, it dispatches a new task and tries again;
 * once attempts are exhausted (or the task succeeds), the Job reaches its
 * own terminal state and publishes job.completed / job.failed.
 */
class JobEngine {
  private jobs = new Map<string, Job>();

  getJob(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  /**
   * Repopulates the in-memory Map from persisted storage. Call once at
   * boot, before the server starts accepting requests. Any job left
   * "running" or "queued" from before the restart has no live McpTask
   * behind it (Tasks aren't persisted), so there's nothing to resume -
   * it's marked "failed" instead of silently pretending to still be in
   * flight forever.
   */
  async hydrate(): Promise<void> {
    const jobs = await jobService.listAllJobs();
    // Same retention window as runtime: only the N most recent jobs (by
    // createdAt) are loaded into memory at boot, so a large persisted
    // history can't balloon startup memory. Older jobs remain in storage.
    const limit = jobRetentionLimit();
    const sorted = [...jobs].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    const loaded = sorted.slice(-limit);
    for (const job of loaded) {
      if (job.status === "running" || job.status === "queued") {
        const corrected: Job = {
          ...job,
          status: "failed",
          error: "Interrupted by a Gateway restart before this job finished; not resumed.",
          updatedAt: new Date().toISOString(),
        };
        this.jobs.set(job.id, corrected);
        persist(corrected);
      } else {
        this.jobs.set(job.id, job);
      }
    }
    this.evictOldJobs();
  }

  /**
   * Continues a failed job from the beginning (attempt 1 again, same payload)
   * - for a job that failed on its own or was failed by a Gateway restart.
   * The in-flight task backing a failed attempt may have half-run, so this is
   * an explicit caller decision, exactly like WorkflowEngine.resume().
   */
  resume(id: string): { job: Job } | { error: "not_found" | "not_resumable" } {
    const existing = this.jobs.get(id);
    if (!existing) return { error: "not_found" };
    if (existing.status !== "failed") return { error: "not_resumable" };
    const updated = this.update(id, {
      status: "queued",
      attempts: 0,
      currentTaskId: undefined,
      result: undefined,
      error: undefined,
      resumeCount: (existing.resumeCount ?? 0) + 1,
    });
    if (!updated) return { error: "not_found" };
    void this.runAttempt(id);
    return { job: updated };
  }

  listJobsForWorkspace(workspaceId: string): Job[] {
    return Array.from(this.jobs.values()).filter((j) => j.workspaceId === workspaceId);
  }

  submit(spec: JobSpec): Job {
    const now = new Date().toISOString();
    const job: Job = {
      id: nanoid(12),
      workspaceId: spec.workspaceId,
      agent: spec.agent,
      operation: spec.operation,
      payload: spec.payload ?? {},
      status: "queued",
      attempts: 0,
      maxAttempts: spec.maxAttempts && spec.maxAttempts > 0 ? spec.maxAttempts : 1,
      createdAt: now,
      updatedAt: now,
    };
    this.jobs.set(job.id, job);
    this.evictOldJobs();
    persist(job);
    eventBus.emit("job.created", { job });
    eventBus.emit("job.updated", { job });

    // Fire and forget - the first attempt (and any retries) run async;
    // updates flow out via job.* events, same pattern as the orchestrator.
    void this.runAttempt(job.id);

    return job;
  }

  /**
   * Keeps the Map bounded: while over the retention limit, drops the oldest
   * job that has already reached a terminal state (oldest by insertion
   * order, which matches createdAt since submit() appends and hydrate()
   * loads oldest-first). Terminal jobs are done, so eviction only means a
   * later GET by id misses - a queued or running job is never dropped, and
   * the full history stays in persisted storage.
   */
  private evictOldJobs() {
    const limit = jobRetentionLimit();
    while (this.jobs.size > limit) {
      let evicted = false;
      for (const [id, job] of this.jobs) {
        if (job.status === "completed" || job.status === "failed") {
          this.jobs.delete(id);
          evicted = true;
          break;
        }
      }
      if (!evicted) break;
    }
  }

  private update(id: string, patch: Partial<Job>): Job | undefined {
    const existing = this.jobs.get(id);
    if (!existing) return undefined;
    const updated = {
      ...existing,
      ...patch,
      updatedAt: new Date().toISOString(),
    };
    this.jobs.set(id, updated);
    this.evictOldJobs();
    persist(updated);

    eventBus.emit("job.updated", { job: updated });
    if (updated.status === "completed") eventBus.emit("job.completed", { job: updated });
    if (updated.status === "failed") eventBus.emit("job.failed", { job: updated });

    return updated;
  }

  private async runAttempt(jobId: string) {
    const job = this.jobs.get(jobId);
    if (!job) return;

    const attempts = job.attempts + 1;
    this.update(jobId, { status: "running", attempts });

    const task = await orchestrator.dispatch({
      workspaceId: job.workspaceId,
      agent: job.agent,
      operation: job.operation,
      payload: job.payload,
    });

    this.update(jobId, { currentTaskId: task.id });

    const handleTerminal = (latestTask: NonNullable<ReturnType<typeof orchestrator.getTask>>) => {
      if (latestTask.status === "completed") {
        this.update(jobId, {
          status: "completed",
          result: latestTask.result,
          error: undefined,
        });
        return true;
      }
      if (latestTask.status === "failed") {
        const current = this.jobs.get(jobId);
        if (current && current.attempts < current.maxAttempts) {
          void this.runAttempt(jobId); // retry with a fresh task
        } else {
          this.update(jobId, { status: "failed", error: latestTask.error });
        }
        return true;
      }
      return false;
    };

    // Fast-failing tasks (e.g. an immediate validation error, no real I/O
    // wait) can reach a terminal state before we finish awaiting dispatch()
    // above - the orchestrator's own map is authoritative and synchronous
    // to read, so check it before subscribing rather than assuming we'll
    // always catch the event live.
    const maybeAlreadySettled = orchestrator.getTask(task.id);
    if (maybeAlreadySettled && handleTerminal(maybeAlreadySettled)) return;

    const onTaskUpdate = (payload: EventMap["mcp.task.updated"]) => {
      if (payload.task.id !== task.id) return; // not this attempt's task
      if (handleTerminal(payload.task)) {
        eventBus.off("mcp.task.updated", onTaskUpdate);
      }
    };

    eventBus.on("mcp.task.updated", onTaskUpdate);
  }
}

export const jobEngine = new JobEngine();
