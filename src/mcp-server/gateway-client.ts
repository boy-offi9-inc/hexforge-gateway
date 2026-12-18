/**
 * Thin HTTP client the MCP server frontend uses to talk to an already-
 * running HexForge Gateway. Deliberately doesn't reimplement any
 * business logic (retries, workflow sequencing, workspace resolution) -
 * all of that already exists in the Gateway itself and stays there. This
 * file's only job is translating an MCP tool call into the right HTTP
 * request and waiting for a settled result, the same way scripts/hf.sh
 * and scripts/smoke-test.sh already do from the outside.
 *
 * Same env vars as those scripts: HEXFORGE_URL (default localhost:8080),
 * HEXFORGE_API_KEY (only needed if the Gateway has AUTH_ENABLED=true).
 */

const BASE_URL = process.env.HEXFORGE_URL ?? "http://localhost:8080";
const API_KEY = process.env.HEXFORGE_API_KEY;

function authHeaders(): Record<string, string> {
  return API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {};
}

/** Sends the request and throws, with the Gateway's own message, if it wasn't a success. */
async function send(method: string, path: string, body?: unknown): Promise<Response> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method,
    headers: { "Content-Type": "application/json", ...authHeaders() },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let message = text;
    try {
      const parsed = JSON.parse(text);
      message =
        typeof parsed.error === "string" ? parsed.error : JSON.stringify(parsed.error ?? parsed);
    } catch {
      // not JSON, use the raw text
    }
    throw new Error(`Gateway ${method} ${path} -> ${res.status}: ${message || res.statusText}`);
  }
  return res;
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const res = await send(method, path, body);
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

/** For the endpoints that return text (a Markdown or SARIF report) instead of JSON. */
async function requestText(method: string, path: string): Promise<string> {
  return (await send(method, path)).text();
}

export interface Workspace {
  id: string;
  name: string;
  targetLabel: string;
  status: string;
}

export interface Job {
  id: string;
  status: "queued" | "running" | "completed" | "failed";
  result?: unknown;
  error?: string;
}

export interface Workflow {
  id: string;
  status: "queued" | "running" | "completed" | "failed";
  steps: { status: string; result?: unknown; error?: string }[];
  error?: string;
}

/** Get-or-create a workspace by name - every tool call resolves its `workspace` argument through this. */
export async function getOrCreateWorkspace(name: string, targetLabel = name): Promise<Workspace> {
  return request<Workspace>("PUT", `/workspaces/by-name/${encodeURIComponent(name)}`, {
    targetLabel,
  });
}

export async function listWorkspaces(): Promise<Workspace[]> {
  return request<Workspace[]>("GET", "/workspaces");
}

export async function listKnowledge(workspaceId: string, type?: string): Promise<unknown[]> {
  const qs = type ? `?type=${encodeURIComponent(type)}` : "";
  return request<unknown[]>("GET", `/workspaces/${workspaceId}/knowledge${qs}`);
}

/** `?a=1&b=2` from the defined values only, or an empty string. */
function queryString(params: Record<string, string | undefined>): string {
  const pairs = Object.entries(params).filter((e): e is [string, string] => e[1] !== undefined);
  return pairs.length > 0 ? `?${new URLSearchParams(pairs).toString()}` : "";
}

export async function getReport(
  workspaceId: string,
  options: { format?: string; status?: string; verify?: boolean } = {},
): Promise<string> {
  const { format, status, verify } = options;
  const query = queryString({
    format,
    status,
    verify: verify === undefined ? undefined : String(verify),
  });
  return requestText("GET", `/workspaces/${workspaceId}/report${query}`);
}

export async function listCapabilities(): Promise<unknown> {
  return request<unknown>("GET", "/capabilities");
}

export async function listArtifacts(workspaceId: string, kind?: string): Promise<unknown[]> {
  return request<unknown[]>("GET", `/workspaces/${workspaceId}/artifacts${queryString({ kind })}`);
}

export async function listGraphEntities(
  workspaceId: string,
  filter: { type?: string; q?: string } = {},
): Promise<unknown[]> {
  return request<unknown[]>(
    "GET",
    `/workspaces/${workspaceId}/graph/entities${queryString(filter)}`,
  );
}

export async function getGraphEntity(entityId: string): Promise<unknown> {
  return request<unknown>("GET", `/graph/entities/${encodeURIComponent(entityId)}`);
}

export async function recordTrafficCapture(
  workspaceId: string,
  body: { content: string; source?: string },
): Promise<unknown> {
  return request<unknown>("POST", `/workspaces/${workspaceId}/traffic-captures`, body);
}

/** Start a recording-proxy capture session for a workspace (4A producer). */
export async function startCaptureSession(
  workspaceId: string,
  body: { port?: number; host?: string; source?: string } = {},
): Promise<unknown> {
  return request<unknown>("POST", `/workspaces/${workspaceId}/capture-sessions`, body);
}

/** Stop a capture session; the recorded JSONL becomes a traffic-capture artifact. */
export async function stopCaptureSession(
  workspaceId: string,
  sessionId: string,
  source?: string,
): Promise<unknown> {
  return request<unknown>("POST", `/workspaces/${workspaceId}/capture-sessions/${sessionId}/stop`, {
    source,
  });
}

export async function queryGraph(
  entityId: string,
  filter: {
    workspace: string;
    relation?: string;
    direction?: string;
    depth?: number;
    maxEdges?: number;
  },
): Promise<unknown> {
  const params: Record<string, string | undefined> = {
    workspace: filter.workspace,
    relation: filter.relation,
    direction: filter.direction,
    depth: filter.depth === undefined ? undefined : String(filter.depth),
    maxEdges: filter.maxEdges === undefined ? undefined : String(filter.maxEdges),
  };
  return request<unknown>(
    "GET",
    `/graph/entities/${encodeURIComponent(entityId)}/traverse${queryString(params)}`,
  );
}

/** Knowledge-graph diff between two workspaces (name or id each). */
export async function diffGraph(
  from: string,
  to: string,
  maxEntities?: number,
): Promise<unknown> {
  const params: Record<string, string | undefined> = {
    from,
    to,
    maxEntities: maxEntities === undefined ? undefined : String(maxEntities),
  };
  return request<unknown>("GET", `/graph/diff${queryString(params)}`);
}

export async function listFindings(
  workspaceId: string,
  filter: { status?: string; entityId?: string } = {},
): Promise<unknown[]> {
  return request<unknown[]>("GET", `/workspaces/${workspaceId}/findings${queryString(filter)}`);
}

export async function createFinding(
  workspaceId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  return request<unknown>("POST", `/workspaces/${workspaceId}/findings`, body);
}

export async function updateFinding(
  findingId: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  return request<unknown>("PATCH", `/findings/${encodeURIComponent(findingId)}`, body);
}

export async function verifyFinding(findingId: string): Promise<unknown> {
  return request<unknown>("GET", `/findings/${encodeURIComponent(findingId)}/verification`);
}

export interface InboxApk {
  fileName: string;
  path: string;
  sizeBytes: number;
  detectedAt: string;
}

/** The "PC-side APK MCP" lookup - see docs/INBOX.md. Whatever's actually in this workspace's inbox/ directory, newest first. */
export async function listInboxApks(workspaceId: string): Promise<InboxApk[]> {
  const { apks } = await request<{ apks: InboxApk[] }>("GET", `/workspaces/${workspaceId}/inbox`);
  return apks;
}

export async function chat(
  workspaceId: string,
  message: string,
): Promise<{ reply: string; entryId: string }> {
  return request("POST", `/workspaces/${workspaceId}/chat`, { message });
}

const POLL_INTERVAL_MS = 500;
const POLL_TIMEOUT_MS = 120_000; // 2 minutes - a jadx decompile of a large APK can genuinely take a while

/**
 * Submits a job and blocks until it settles (completed/failed) or the
 * poll timeout is hit. MCP tool calls are expected to behave like a
 * normal function call - return a real result, not a "queued" status the
 * caller has to check back on - so the waiting happens here rather than
 * being pushed onto whoever's driving the MCP client.
 */
export async function runJob(
  workspaceId: string,
  agent: string,
  operation: string,
  payload: Record<string, unknown>,
  maxAttempts?: number,
): Promise<Job> {
  const job = await request<Job & { id: string }>("POST", `/workspaces/${workspaceId}/jobs`, {
    agent,
    operation,
    payload,
    maxAttempts,
  });

  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let current = job;
  while (current.status !== "completed" && current.status !== "failed") {
    if (Date.now() > deadline) {
      throw new Error(
        `Job ${job.id} (${agent}:${operation}) didn't settle within ${POLL_TIMEOUT_MS / 1000}s - it may still be ` +
          `running. Check "GET /jobs/${job.id}" directly for its current state.`,
      );
    }
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    current = await request<Job>("GET", `/jobs/${job.id}`);
  }
  return current;
}
