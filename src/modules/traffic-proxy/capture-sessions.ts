import { mkdir, writeFile } from "node:fs/promises";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { isIP } from "node:net";
import * as artifactService from "../../artifacts/artifact.service.js";
import { resolveWithin, sanitizeWorkspaceId } from "../../utils/path-guard.js";
import { config, isAuthEffectivelyEnabled } from "../../core/config.js";
import { RecordingProxy, type RecordingProxyResult } from "./recording-proxy.js";

/**
 * Capture-session registry: owns the lifecycle of recording proxies on
 * behalf of workspaces. Start binds a proxy (ephemeral port unless asked),
 * stop flushes its JSONL into the workspace's traffic dir and records the
 * traffic-capture artifact - the exact same file shape and artifact source
 * the manual import route produces, so the downstream indexer cannot tell
 * the producer from an import.
 *
 * Safety: the proxy binds 127.0.0.1 unless the config explicitly opts into
 * another host, and a non-loopback capture bind is refused outright while
 * auth is effectively off - same rule the gateway itself enforces at
 * startup (safe-by-default). A capture session does not get to be the
 * accidentally-public surface. Session count is capped: each one holds a
 * listening port and in-flight sockets, so an unbounded registry would be
 * a slow leak.
 */

const MAX_SESSIONS = 8;

export interface CaptureSession {
  id: string;
  workspaceId: string;
  port: number;
  host: string;
  startedAt: string;
}

export class CaptureSessionError extends Error {}

const sessions = new Map<string, CaptureSessionImpl>();

export function listSessions(workspaceId: string): CaptureSession[] {
  return [...sessions.values()]
    .filter((s) => s.workspaceId === workspaceId)
    .map(({ id, workspaceId, port, host, startedAt }) => ({ id, workspaceId, port, host, startedAt }));
}

export function sessionCount(): number {
  return sessions.size;
}

function assertLoopbackOnly(host: string): void {
  const ip = isIP(host) ? host : null;
  const loopback =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    (ip !== null && (ip === "::1" || /^127\./.test(host)));
  if (!loopback && !isAuthEffectivelyEnabled) {
    throw new CaptureSessionError(
      "Refusing to bind the capture proxy to a non-loopback host while auth is off - set AUTH_ENABLED=true and API_KEYS, or keep the proxy on 127.0.0.1",
    );
  }
}

export class CaptureSessionImpl {
  private constructor(
    readonly id: string,
    readonly workspaceId: string,
    private readonly proxy: RecordingProxy,
    readonly port: number,
    readonly host: string,
    readonly startedAt: string,
  ) {}

  static async start(workspaceId: string, opts: { port?: number; host?: string } = {}): Promise<CaptureSession> {
    if (sessions.size >= MAX_SESSIONS) {
      throw new CaptureSessionError(`Capture session limit reached (${MAX_SESSIONS}) - stop one first`);
    }
    const host = opts.host ?? config.CAPTURE_PROXY_HOST ?? "127.0.0.1";
    assertLoopbackOnly(host);
    if (opts.port !== undefined && (!Number.isInteger(opts.port) || opts.port < 1024 || opts.port > 65535)) {
      throw new CaptureSessionError("port must be an integer between 1024 and 65535, or omitted for an ephemeral port");
    }
    const proxy = new RecordingProxy({ host, port: opts.port });
    let port: number;
    try {
      port = await proxy.start();
    } catch (err) {
      throw new CaptureSessionError(`Could not bind the capture proxy: ${(err as Error).message}`);
    }
    const session = new CaptureSessionImpl(
      randomBytes(4).toString("hex"),
      workspaceId,
      proxy,
      port,
      host,
      new Date().toISOString(),
    );
    sessions.set(session.id, session);
    return { id: session.id, workspaceId, port, host, startedAt: session.startedAt };
  }

  /** Stop the proxy, write the capture, register the artifact. An empty
   * capture closes cleanly but records nothing - an empty artifact would
   * just be noise in the graph. The session leaves the registry only after
   * the flush succeeded: a failed stop must keep the capture reachable for
   * a retry, not swallow it. Concurrent stops are serialized by the
   * stopping flag - one flush, one artifact. */
  private stopping = false;

  async stop(source?: string): Promise<{ artifactId?: string; path?: string; events: number; truncated: boolean }> {
    if (!sessions.has(this.id)) throw new CaptureSessionError("Capture session not found");
    if (this.stopping) throw new CaptureSessionError("Capture session already stopping");
    this.stopping = true;
    let result: RecordingProxyResult;
    try {
      result = await this.proxy.stop();
    } catch (err) {
      this.stopping = false;
      throw err;
    }
    sessions.delete(this.id);
    if (result.events === 0) return { events: 0, truncated: false };

    const file = resolveWithin(
      config.WORKSPACES_ROOT,
      this.workspaceId,
      "traffic",
      `${new Date().toISOString().replace(/[:.]/g, "-")}-${randomBytes(3).toString("hex")}.jsonl`,
    );
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, result.content, "utf8");
    const artifact = await artifactService.recordArtifact({
      workspaceId: this.workspaceId,
      kind: "traffic-capture",
      path: file,
      pathType: "file",
      source: {
        taskId: `traffic-record-${randomBytes(4).toString("hex")}`,
        agent: "traffic",
        operation: "capture.record",
        capability: "traffic.capture",
        ...(source ? { note: source } : {}),
      },
    });
    return { artifactId: artifact.id, path: artifact.path, events: result.events, truncated: result.truncated };
  }

  static get(workspaceId: string, sessionId: string): CaptureSessionImpl | undefined {
    const s = sessions.get(sessionId);
    if (!s || s.workspaceId !== workspaceId) return undefined;
    return s;
  }
}

export function sanitize(id: string): string | null {
  try {
    sanitizeWorkspaceId(id);
    return id;
  } catch {
    return null;
  }
}
