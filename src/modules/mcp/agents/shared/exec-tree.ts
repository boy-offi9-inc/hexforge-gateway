import { spawn } from "node:child_process";
import type { ExecFailure } from "./exec-error.js";

export interface ExecTreeOptions {
  timeout?: number;
  maxBuffer?: number;
  killSignal?: NodeJS.Signals;
}

/**
 * execFile equivalent that bounds runtime AND actually kills the whole
 * process tree when the bound hits. Node's own execFile `timeout` only
 * signals the direct child, so a wrapper binary that launched a JVM (or
 * any other grandchild) leaks the grandchild alive. Here the child is
 * spawned as a detached group leader, and on timeout (or buffer overflow)
 * the negative pid signals the entire group - SIGKILL as the fallback if
 * the group ignored the first signal. Rejections carry the same
 * killed/signal/stdout/stderr shape Node's execFile failures do, so
 * friendlyExecError and the timeout-aware callers keep working.
 */
export function execFileTree(
  file: string,
  args: string[],
  opts: ExecTreeOptions = {},
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(file, args, {
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
      ...opts,
    });
    const maxBuffer = opts.maxBuffer ?? 1024 * 1024;
    const killSignal = opts.killSignal ?? "SIGTERM";
    const timeout = opts.timeout ?? 0;

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let done = false;
    let killer: NodeJS.Timeout | undefined;

    const killTree = (signal: string) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        child.kill(signal as NodeJS.Signals);
      }
    };

    const finish = (err?: (Error & ExecFailure) | undefined) => {
      if (done) return;
      done = true;
      if (killer) clearTimeout(killer);
      if (err) reject(err);
      else resolve({ stdout, stderr });
    };

    child.on("error", (err: Error & { code?: string }) => finish(err));

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      if (stdout.length > maxBuffer) overflow("stdout");
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      if (stderr.length > maxBuffer) overflow("stderr");
    });

    function overflow(which: "stdout" | "stderr") {
      if (done) return;
      timedOut = false;
      killTree("SIGKILL");
      const err = new Error(`${which} maxBuffer length exceeded`) as Error & ExecFailure;
      finish(err);
    }

    child.on("close", (code, signal) => {
      if (timedOut) {
        const err = new Error(`Command timed out: ${file} ${args.join(" ")}`) as Error & ExecFailure;
        err.killed = true;
        err.signal = killSignal;
        err.stdout = stdout;
        err.stderr = stderr;
        return finish(err);
      }
      if (code === 0) return finish();
      const err = new Error(`Command failed: ${file} ${args.join(" ")}`) as Error & ExecFailure;
      err.code = String(code ?? undefined) || undefined;
      err.signal = signal ?? undefined;
      err.stdout = stdout;
      err.stderr = stderr;
      finish(err);
    });

    if (timeout > 0) {
      killer = setTimeout(() => {
        timedOut = true;
        killTree(killSignal);
        setTimeout(() => {
          if (!done) killTree("SIGKILL");
        }, 2000).unref();
      }, timeout);
      killer.unref();
    }
  });
}
