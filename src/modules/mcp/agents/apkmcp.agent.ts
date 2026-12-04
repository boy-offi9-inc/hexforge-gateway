import { readSSE } from "@boy-offi9-inc/reqkit";
import type { McpTask } from "../../../core/types.js";
import { urlGuardAllowedHosts } from "../../../core/config.js";
import { assertPublicHttpUrl } from "../../../utils/url-guard.js";

/**
 * Generic client for the Model Context Protocol's "Streamable HTTP"
 * transport, plus convenience operations tailored to MT Manager's "APK MCP"
 * tool surface (mt_apk_*). Works with any MCP server, but the named
 * operations below assume MT's tool names and required-field conventions
 * (MT's schemas require every field to be present, even trivial ones like
 * editSessionId="" or startColumn=0 - the helpers below fill those in).
 *
 * Supported operations (set via task.operation):
 *   - "list_tools"           -> generic: lists all tools the server exposes
 *   - "call_tool"             -> generic escape hatch: { tool, arguments }
 *   - "list_available_apks"   -> mt_apk_list_available_apks
 *   - "open"                  -> mt_apk_workspace_open (older MT: mt_apk_open)
 *   - "list"                  -> mt_apk_list (zip_entries | dex_classes | resource_table)
 *   - "outline_class"         -> mt_apk_dex_read_class_outline (older MT: mt_apk_outline_class)
 *   - "read_text"             -> mt_apk_read_text
 *   - "search"                -> mt_apk_search
 *   - "close"                 -> mt_apk_workspace_delete (older MT: mt_apk_close)
 *
 * MT has renamed tools between versions, so the three operations above carry
 * a list of names, newest first, and use whichever one MT's `tools/list`
 * reports (see TOOL_NAMES and resolveToolName).
 *
 * `close` is mt_apk_workspace_delete on current MT, which deletes the workspace
 * and everything saved under it - so it refuses to delete a saved
 * (non-temporary) workspace unless the payload says `force: true`.
 *
 * Anything involving edits, builds, or the file and zip tools (mt_apk_*edit*,
 * mt_apk_patch_*, mt_apk_build, mt_file_*, mt_zip_*) is intentionally NOT
 * wrapped with a convenience operation - those mutate APKs and files, so
 * callers should use "call_tool" directly and pass MT's full argument shape
 * explicitly. That capability should only be pointed at apps and files you own
 * or are authorized to modify. docs/MT_TOOLS.md lists every tool.
 */

const DEFAULT_BASE_URL = "http://127.0.0.1:8787/mcp";

/**
 * MT Manager 2.26+ can require Bearer token authentication for its MCP
 * service. The token comes from the payload ("authToken") or the
 * HEXFORGE_MT_MCP_TOKEN environment variable; when neither is set the
 * request goes out unauthenticated, which still works against MT
 * instances with auth disabled.
 */
export function resolveAuthToken(payload?: { authToken?: string }): string | undefined {
  return payload?.authToken?.trim() || process.env.HEXFORGE_MT_MCP_TOKEN?.trim() || undefined;
}
const PROTOCOL_VERSION = "2025-03-26";

// How long to wait for the matching response on an event-stream reply.
const SSE_RESPONSE_TIMEOUT_MS = 30_000;

// initSession always uses id 1 for "initialize". Every request after that
// - list_tools, and each callTool() - needs its own unique id so the SSE
// reader in sendMcpMessage() matches the right response back to the right
// request; a shared hardcoded id only "worked" because today's handler
// makes exactly one such call per task. A monotonically increasing counter
// keeps that true even if a future operation ever needs to chain more than
// one call within a single apkMcpHandler invocation.
let nextRequestId = 2;
function newRequestId(): number {
  return nextRequestId++;
}

interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: number;
  method: string;
  params?: Record<string, unknown>;
}

// Same deadline for plain-JSON (non-event-stream) replies and for the fetch
// itself - a server that accepts the request then goes quiet must not hang
// the task forever (the SSE path has its own deadline below).
const JSON_RESPONSE_TIMEOUT_MS = 30_000;

async function sendMcpMessage(
  baseUrl: string,
  message: JsonRpcMessage,
  sessionId?: string,
  authToken?: string,
): Promise<{ result?: any; error?: any; sessionId?: string }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["Mcp-Session-Id"] = sessionId;
  if (authToken) headers["Authorization"] = `Bearer ${authToken}`;

  const deadline = new AbortController();
  const deadlineTimer = setTimeout(() => deadline.abort(), JSON_RESPONSE_TIMEOUT_MS);
  try {
    const res = await fetch(baseUrl, {
      method: "POST",
      headers,
      body: JSON.stringify(message),
      signal: deadline.signal,
    });

    const returnedSessionId = res.headers.get("mcp-session-id") ?? undefined;

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`MCP server responded ${res.status}: ${text.slice(0, 500)}`);
    }

    // Notifications get no body back.
    if (message.id === undefined) {
      return { sessionId: returnedSessionId };
    }

    const contentType = res.headers.get("content-type") ?? "";

    if (contentType.includes("text/event-stream")) {
      // The stream may stay open indefinitely for future server pushes, so we
      // can't wait for it to close (res.text() would hang forever). Read events
      // as they arrive and stop at the one answering this request's id.
      //
      // The deadline has to abort the read itself: a check between reads never
      // runs when the server goes quiet, because the read just waits. readSSE
      // cancels the stream when the signal fires. It also handles CRLF framing
      // and multi-line data fields, which splitting on "\n\n" did not.
      if (!res.body) throw new Error("MCP server returned an event-stream with no body");

      const timeoutMs = SSE_RESPONSE_TIMEOUT_MS;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        for await (const evt of readSSE(res, { signal: controller.signal })) {
          let parsed: any;
          try {
            parsed = JSON.parse(evt.data);
          } catch {
            continue;
          }

          if (parsed?.id === message.id) {
            return {
              result: parsed.result,
              error: parsed.error,
              sessionId: returnedSessionId,
            };
          }
        }
      } catch (err) {
        if (controller.signal.aborted) {
          throw new Error(
            `Timed out waiting for MCP response to "${message.method}" after ${timeoutMs}ms`,
          );
        }
        throw err;
      } finally {
        clearTimeout(timer);
      }

      throw new Error(`MCP stream ended before a response to "${message.method}" arrived`);
    }

    const parsed = await res.json();
    return {
      result: parsed.result,
      error: parsed.error,
      sessionId: returnedSessionId,
    };
  } catch (err) {
    if (deadline.signal.aborted) {
      throw new Error(
        `Timed out waiting for MCP response to "${message.method}" after ${JSON_RESPONSE_TIMEOUT_MS}ms`,
      );
    }
    throw err;
  } finally {
    clearTimeout(deadlineTimer);
  }
}

async function initSession(baseUrl: string, authToken?: string): Promise<string | undefined> {
  const initResult = await sendMcpMessage(
    baseUrl,
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: "hexforge-gateway", version: "0.1.0" },
      },
    },
    undefined,
    authToken,
  );

  if (initResult.error) {
    throw new Error(`MCP initialize failed: ${JSON.stringify(initResult.error)}`);
  }

  const sessionId = initResult.sessionId;
  await sendMcpMessage(
    baseUrl,
    { jsonrpc: "2.0", method: "notifications/initialized" },
    sessionId,
    authToken,
  );
  return sessionId;
}

/**
 * Tool call results may arrive as `structuredContent` (when the tool
 * declares an outputSchema, as MT's tools all do), as a `content` array
 * with a text block containing JSON, or occasionally as a raw object.
 * This normalizes all of those into MT's {ok, data, error, nextActions}
 * shape (or whatever the tool actually returns) so callers get clean data
 * instead of having to unwrap MCP's transport envelope themselves.
 */
function unwrapToolResult(result: any): unknown {
  if (result && typeof result === "object" && "structuredContent" in result) {
    return result.structuredContent;
  }
  if (Array.isArray(result?.content)) {
    const textBlock = result.content.find((c: any) => c?.type === "text");
    if (textBlock?.text) {
      try {
        return JSON.parse(textBlock.text);
      } catch {
        return textBlock.text;
      }
    }
  }
  return result;
}

async function callTool(
  baseUrl: string,
  sessionId: string | undefined,
  toolName: string,
  args: Record<string, unknown>,
  authToken?: string,
): Promise<unknown> {
  const { result, error } = await sendMcpMessage(
    baseUrl,
    {
      jsonrpc: "2.0",
      id: newRequestId(),
      method: "tools/call",
      params: { name: toolName, arguments: args },
    },
    sessionId,
    authToken,
  );
  if (error) throw new Error(`${toolName} failed: ${JSON.stringify(error)}`);

  const payload = unwrapToolResult(result);

  // isError is a transport-level flag distinct from the tool's own
  // ok:false business responses; only transport-level errors are worth
  // throwing on here, since ok:false payloads (e.g. RESOURCE_NOT_FOUND)
  // are informative results, not agent failures - the caller/AI driving
  // this can read payload.error and payload.nextActions to decide what to
  // do next.
  if (result?.isError && typeof payload !== "object") {
    throw new Error(`${toolName} reported an error: ${JSON.stringify(payload)}`);
  }

  return payload;
}

/**
 * MT Manager's tool names for the operations it has renamed, newest first.
 * Operations not listed here (list_available_apks, list, read_text, search)
 * have kept their names and are called directly.
 */
export const TOOL_NAMES = {
  open: ["mt_apk_workspace_open", "mt_apk_open"],
  outline_class: ["mt_apk_dex_read_class_outline", "mt_apk_outline_class"],
  close: ["mt_apk_workspace_delete", "mt_apk_close"],
} as const;

const TOOL_LIST_TTL_MS = 60_000;
// Cap on how many distinct servers keep a cached tools/list. Without a cap a
// long-lived process fed many unique baseUrl values would grow the map
// forever; Map preserves insertion order, so evicting the first key is a
// simple FIFO eviction.
const TOOL_LIST_CACHE_MAX = 32;
const toolLists = new Map<string, { names: Set<string>; at: number }>();

function rememberToolList(baseUrl: string, names: Set<string>): void {
  while (toolLists.size >= TOOL_LIST_CACHE_MAX) {
    const oldest = toolLists.keys().next().value;
    if (oldest === undefined) break;
    toolLists.delete(oldest);
  }
  toolLists.set(baseUrl, { names, at: Date.now() });
}

/** Current number of cached tool lists. Only tests need this. */
export function availableToolsCacheSize(): number {
  return toolLists.size;
}

// Exposed for tests only: seeding the cache without network access.
export { rememberToolList };

/** Forgets the cached tool lists. Only tests need this. */
export function clearToolListCache(): void {
  toolLists.clear();
}

/** The first of `candidates` that `available` contains, or undefined. */
export function pickToolName(
  candidates: readonly string[],
  available: ReadonlySet<string>,
): string | undefined {
  return candidates.find((name) => available.has(name));
}

/** The tool names MT offers, from `tools/list`, remembered for a minute per server. */
async function availableTools(
  baseUrl: string,
  sessionId: string | undefined,
  authToken?: string,
): Promise<Set<string> | undefined> {
  const cached = toolLists.get(baseUrl);
  if (cached && Date.now() - cached.at < TOOL_LIST_TTL_MS) return cached.names;

  const { result, error } = await sendMcpMessage(
    baseUrl,
    { jsonrpc: "2.0", id: newRequestId(), method: "tools/list" },
    sessionId,
    authToken,
  );
  if (error || !Array.isArray(result?.tools)) return undefined;

  const names = new Set<string>(
    result.tools
      .map((t: { name?: unknown }) => t?.name)
      .filter((n: unknown) => typeof n === "string"),
  );
  rememberToolList(baseUrl, names);
  return names;
}

/**
 * Picks the tool name this MT version uses. If `tools/list` can't be read the
 * newest name is tried; if it can and none of the candidates is there, the
 * error says which names were tried and what MT does offer, instead of
 * surfacing a bare "unknown tool".
 */
async function resolveToolName(
  baseUrl: string,
  sessionId: string | undefined,
  operation: string,
  candidates: readonly string[],
  authToken?: string,
): Promise<string> {
  const available = await availableTools(baseUrl, sessionId, authToken);
  if (!available) return candidates[0] as string;

  const picked = pickToolName(candidates, available);
  if (picked) return picked;

  const offered = [...available].filter((n) => n.startsWith("mt_apk_")).sort();
  const examples = offered.length > 0 ? `, e.g. ${offered.slice(0, 8).join(", ")}` : "";
  throw new Error(
    `This MT Manager has no tool for "${operation}": looked for ${candidates.join(" or ")}. ` +
      `It offers ${offered.length} mt_apk_* tools${examples} - ` +
      `run the list_tools operation for the full list, and use call_tool for anything newer.`,
  );
}

/**
 * Closing a workspace is mt_apk_workspace_delete on current MT, which deletes
 * it and all its edit sessions. MT says to keep ordinary (non-temporary)
 * workspaces for reuse, so refuse to delete one unless the caller said force.
 * If MT can't say whether it's saved, refuse too.
 */
async function assertSafeToDelete(
  baseUrl: string,
  sessionId: string | undefined,
  workspaceId: string,
  authToken?: string,
): Promise<void> {
  let saved: unknown;
  try {
    saved = await callTool(baseUrl, sessionId, "mt_apk_workspace_list", {}, authToken);
  } catch (err) {
    throw new Error(
      `close would delete workspace ${workspaceId}, and MT couldn't confirm it is temporary (${
        err instanceof Error ? err.message : String(err)
      }). Pass "force": true to delete it anyway.`,
    );
  }
  const items = (saved as { data?: { items?: { workspaceId?: string }[] } })?.data?.items;
  if (!Array.isArray(items)) {
    throw new Error(
      `close would delete workspace ${workspaceId}, and MT's saved-workspace list wasn't readable. Pass "force": true to delete it anyway.`,
    );
  }
  if (items.some((item) => item?.workspaceId === workspaceId)) {
    throw new Error(
      `Workspace ${workspaceId} is a saved (non-temporary) workspace; close would permanently delete it and its edit sessions. Pass "force": true to delete it anyway, or open APKs with "temporary": true when you only need them for a moment.`,
    );
  }
}

interface ApkMcpPayload {
  baseUrl?: string;
  authToken?: string; // overrides HEXFORGE_MT_MCP_TOKEN for this task
  tool?: string;
  arguments?: Record<string, unknown>;
  // convenience-operation fields
  path?: string;
  temporary?: boolean;
  workspaceId?: string;
  force?: boolean; // close: allow deleting a saved (non-temporary) workspace
  editSessionId?: string;
  view?: "zip_entries" | "dex_classes" | "resource_table";
  prefix?: string;
  limit?: number;
  locator?: string;
  target?: string;
  query?: string;
  queryType?: "literal" | "regex";
  caseSensitive?: boolean;
  matchMode?: "contains" | "exact";
}

export async function apkMcpHandler(task: McpTask): Promise<unknown> {
  const payload = task.payload as ApkMcpPayload;

  // Token stripping (MEDIUM fix): the orchestrator's McpTask and the job
  // engine's Job both hold THIS payload object by reference, and Job is
  // persisted whole by job-engine persistJob and returned whole by
  // GET /jobs/:id. resolveAuthToken has already captured the token, so
  // deleting the field here means every later serialization of the job
  // (updated snapshots, resume, API responses) sees no token. The one
  // snapshot that still contains it is the initial persist at job submit
  // time, which happens before this handler runs - a redaction pass in
  // job.routes.ts still needs to cover that.
  const authToken = resolveAuthToken(payload);
  if (payload.authToken !== undefined) delete payload.authToken;

  // SSRF guard (MEDIUM fix): payload.baseUrl is caller-controlled and every
  // request below now carries an Authorization header, so it must not be
  // allowed to point at loopback/private/link-local/CGNAT addresses. The
  // built-in DEFAULT_BASE_URL (this device's own MT Manager) and hosts named
  // in URL_GUARD_ALLOWED_HOSTS are the only exemptions - see core/config.ts.
  const rawBaseUrl = payload.baseUrl ?? DEFAULT_BASE_URL;
  const baseUrl = await assertPublicHttpUrl(rawBaseUrl, {
    // The built-in default targets this device's own MT Manager (loopback),
    // and URL_GUARD_ALLOWED_HOSTS lets an operator name real phone hosts -
    // MT Manager's address is LAN/Tailscale-private by nature (see
    // docs/MT_TOOLS.md). Everything else stays blocked.
    allowedHosts: [
      ...(rawBaseUrl === DEFAULT_BASE_URL ? ["127.0.0.1", "localhost"] : []),
      ...urlGuardAllowedHosts,
    ],
  });

  let sessionId: string | undefined;
  try {
    sessionId = await initSession(baseUrl, authToken);
  } catch (err) {
    throw new Error(
      `Could not connect to MCP server at ${baseUrl}. Make sure the APK MCP service is running and reachable from this device/network. (${
        err instanceof Error ? err.message : String(err)
      })`,
    );
  }

  switch (task.operation) {
    case "list_tools": {
      const { result, error } = await sendMcpMessage(
        baseUrl,
        { jsonrpc: "2.0", id: newRequestId(), method: "tools/list" },
        sessionId,
        authToken,
      );
      if (error) throw new Error(`tools/list failed: ${JSON.stringify(error)}`);
      return result;
    }

    case "call_tool": {
      if (!payload.tool) throw new Error('call_tool requires a "tool" name in the payload');
      return callTool(baseUrl, sessionId, payload.tool, payload.arguments ?? {}, authToken);
    }

    case "list_available_apks": {
      return callTool(
        baseUrl,
        sessionId,
        "mt_apk_list_available_apks",
        {
          prefix: payload.prefix ?? "",
          limit: payload.limit ?? 50,
        },
        authToken,
      );
    }

    case "open": {
      if (!payload.path) {
        throw new Error(
          'open requires a "path": a Home-relative APK path from list_available_apks, "mt://current-apk", "mt://workspace/<id>" (with temporary: false) to reopen a saved workspace, or an absolute path MT allows',
        );
      }
      const tool = await resolveToolName(baseUrl, sessionId, "open", TOOL_NAMES.open, authToken);
      return callTool(
        baseUrl,
        sessionId,
        tool,
        {
          path: payload.path,
          temporary: payload.temporary ?? false,
        },
        authToken,
      );
    }

    case "list": {
      if (!payload.workspaceId)
        throw new Error('list requires "workspaceId" from a prior "open" call');
      return callTool(
        baseUrl,
        sessionId,
        "mt_apk_list",
        {
          workspaceId: payload.workspaceId,
          editSessionId: payload.editSessionId ?? "",
          view: payload.view ?? "zip_entries",
          prefix: payload.prefix ?? "",
          limit: payload.limit ?? 200,
        },
        authToken,
      );
    }

    case "outline_class": {
      if (!payload.workspaceId || !payload.locator) {
        throw new Error(
          'outline_class requires "workspaceId" and a "locator" like dex_class:Lcom/example/Foo;',
        );
      }
      const tool = await resolveToolName(
        baseUrl,
        sessionId,
        "outline_class",
        TOOL_NAMES.outline_class,
        authToken,
      );
      return callTool(
        baseUrl,
        sessionId,
        tool,
        {
          workspaceId: payload.workspaceId,
          editSessionId: payload.editSessionId ?? "",
          locator: payload.locator,
          limit: payload.limit ?? 200,
        },
        authToken,
      );
    }

    case "read_text": {
      if (!payload.workspaceId || !payload.locator) {
        throw new Error(
          'read_text requires "workspaceId" and a "locator" (zip_entry:, axml:, dex_class:, dex_method:, or dex_field:)',
        );
      }
      return callTool(
        baseUrl,
        sessionId,
        "mt_apk_read_text",
        {
          workspaceId: payload.workspaceId,
          editSessionId: payload.editSessionId ?? "",
          locator: payload.locator,
          limit: payload.limit ?? 500,
          maxChars: 49152,
          startLine: 0,
          startColumn: 0,
        },
        authToken,
      );
    }

    case "search": {
      if (!payload.workspaceId || !payload.query) {
        throw new Error('search requires "workspaceId" and a "query"');
      }
      return callTool(
        baseUrl,
        sessionId,
        "mt_apk_search",
        {
          workspaceId: payload.workspaceId,
          editSessionId: payload.editSessionId ?? "",
          target: payload.target ?? "overview",
          query: payload.query,
          queryType: payload.queryType ?? "literal",
          caseSensitive: payload.caseSensitive ?? false,
          matchMode: payload.matchMode ?? "contains",
          prefix: payload.prefix ?? "",
          includeMatchOffsets: false,
          limit: payload.limit ?? 50,
          snippetMaxChars: 240,
        },
        authToken,
      );
    }

    case "close": {
      if (!payload.workspaceId) throw new Error('close requires "workspaceId"');
      const tool = await resolveToolName(baseUrl, sessionId, "close", TOOL_NAMES.close, authToken);
      if (tool === "mt_apk_workspace_delete" && !payload.force) {
        await assertSafeToDelete(baseUrl, sessionId, payload.workspaceId, authToken);
      }
      return callTool(
        baseUrl,
        sessionId,
        tool,
        {
          workspaceId: payload.workspaceId,
        },
        authToken,
      );
    }

    default:
      throw new Error(
        `Unsupported apkmcp operation "${task.operation}". Supported: list_tools, call_tool, list_available_apks, open, list, outline_class, read_text, search, close`,
      );
  }
}
