import { open, readFile, writeFile, mkdir, rm, readdir, stat } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import type { McpTask } from "../../../core/types.js";
import { config } from "../../../core/config.js";
import { resolveWithin, resolveWithinReal, sanitizeWorkspaceId } from "../../../utils/path-guard.js";
import { withSavedOutput } from "./task-output.js";
import { DETECTORS, detect, type SecretCandidate } from "./secret-detectors.js";

// Trust model: "list"/"read"/"stat"/"search" accept any absolute path,
// same as jadx/apktool already trust an arbitrary "apkPath" - this is a
// local, single-user dev tool, and browsing a decompiled output dir
// anywhere on disk is the whole point of this agent. "write"/"delete" are
// destructive, so they're sandboxed to the calling workspace's own
// directory under WORKSPACES_ROOT rather than trusting any path. If this
// Gateway is ever exposed beyond localhost, add auth + real path
// sandboxing before relying on this distinction for anything.

const MAX_READ_BYTES = 512 * 1024; // 512KB - past this, read in chunks yourself or use "stat" first
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_RESULTS = 200;
// A pathological regex (catastrophic backtracking) can hang a single
// RegExp.test() call indefinitely, and JS can't interrupt a synchronous
// call once started - see filesystem.search.worker.ts for why this runs
// in a worker thread instead of inline.
const SEARCH_TIMEOUT_MS = 10_000;
const SEARCH_WORKER_PATH = fileURLToPath(new URL("./filesystem.search.worker.js", import.meta.url));

interface ListPayload {
  dirPath: string;
  recursive?: boolean;
  limit?: number;
}

interface ReadPayload {
  filePath: string;
  encoding?: "utf8" | "base64";
}

interface WritePayload {
  filePath: string;
  content: string;
  encoding?: "utf8" | "base64";
}

interface DeletePayload {
  filePath: string;
}

interface StatPayload {
  filePath: string;
}

interface SearchPayload {
  dirPath: string;
  pattern: string;
  caseSensitive?: boolean;
  extensions?: string[]; // e.g. [".java", ".xml"] - if omitted, searches all non-binary-looking files
  maxResults?: number;
}

async function assertWithinWorkspace(filePath: string, workspaceId: string): Promise<string> {
  const workspaceRoot = resolveWithin(config.WORKSPACES_ROOT, sanitizeWorkspaceId(workspaceId));
  try {
    // Realpath-aware: a symlink inside the workspace pointing outside it must
    // not become a write/delete target, so containment is proven on the real
    // location, not the lexical one.
    return await resolveWithinReal(workspaceRoot, filePath);
  } catch (err) {
    throw new Error(
      `Refusing to write/delete outside this workspace's directory (${workspaceRoot}). ` +
        `Got: ${path.resolve(filePath)}. Reads/lists/search aren't restricted this way - only destructive operations are.` +
        (err instanceof Error ? ` (${err.message})` : ""),
    );
  }
}

async function listHandler(task: McpTask): Promise<unknown> {
  const payload = task.payload as unknown as ListPayload;
  if (!payload.dirPath) throw new Error('list requires "dirPath" in the task payload');

  const dirPath = path.resolve(payload.dirPath);
  if (!existsSync(dirPath)) throw new Error(`Directory not found at path: ${dirPath}`);

  const limit =
    payload.limit && payload.limit > 0
      ? Math.min(payload.limit, MAX_LIST_ENTRIES)
      : MAX_LIST_ENTRIES;
  const entries: { path: string; isDirectory: boolean; size: number }[] = [];
  let truncated = false;

  async function walk(current: string) {
    if (entries.length >= limit) {
      truncated = true;
      return;
    }
    const items = await readdir(current, { withFileTypes: true });
    for (const item of items) {
      if (entries.length >= limit) {
        truncated = true;
        return;
      }
      const full = path.join(current, item.name);
      const rel = path.relative(dirPath, full);
      if (item.isDirectory()) {
        entries.push({ path: rel, isDirectory: true, size: 0 });
        if (payload.recursive) await walk(full);
      } else {
        const s = await stat(full);
        entries.push({ path: rel, isDirectory: false, size: s.size });
      }
    }
  }

  await walk(dirPath);
  return { dirPath, count: entries.length, entries, truncated };
}

async function readHandler(task: McpTask): Promise<unknown> {
  const payload = task.payload as unknown as ReadPayload;
  if (!payload.filePath) throw new Error('read requires "filePath" in the task payload');

  const filePath = path.resolve(payload.filePath);
  if (!existsSync(filePath)) throw new Error(`File not found at path: ${filePath}`);

  const s = await stat(filePath);
  if (s.isDirectory())
    throw new Error(`"${filePath}" is a directory, not a file - use "list" instead`);

  const encoding = payload.encoding ?? "utf8";
  const truncated = s.size > MAX_READ_BYTES;
  const handle = await open(filePath, "r");
  let slice: Buffer;
  try {
    slice = truncated
      ? await handle.read(Buffer.alloc(MAX_READ_BYTES), 0, MAX_READ_BYTES, 0).then((r) => r.buffer)
      : await handle.readFile();
  } finally {
    await handle.close();
  }

  return {
    filePath,
    size: s.size,
    truncated,
    encoding,
    content: encoding === "base64" ? slice.toString("base64") : slice.toString("utf8"),
  };
}

async function writeHandler(task: McpTask): Promise<unknown> {
  const payload = task.payload as unknown as WritePayload;
  if (!payload.filePath) throw new Error('write requires "filePath" in the task payload');
  if (payload.content === undefined)
    throw new Error('write requires "content" in the task payload');

  const filePath = await assertWithinWorkspace(payload.filePath, task.workspaceId);
  await mkdir(path.dirname(filePath), { recursive: true });

  const encoding = payload.encoding ?? "utf8";
  const buffer =
    encoding === "base64"
      ? Buffer.from(payload.content, "base64")
      : Buffer.from(payload.content, "utf8");
  await writeFile(filePath, buffer);

  return { filePath, bytesWritten: buffer.length };
}

async function deleteHandler(task: McpTask): Promise<unknown> {
  const payload = task.payload as unknown as DeletePayload;
  if (!payload.filePath) throw new Error('delete requires "filePath" in the task payload');

  const filePath = await assertWithinWorkspace(payload.filePath, task.workspaceId);
  if (!existsSync(filePath)) return { filePath, deleted: false, reason: "did not exist" };

  await rm(filePath, { recursive: true, force: true });
  return { filePath, deleted: true };
}

async function statHandler(task: McpTask): Promise<unknown> {
  const payload = task.payload as unknown as StatPayload;
  if (!payload.filePath) throw new Error('stat requires "filePath" in the task payload');

  const filePath = path.resolve(payload.filePath);
  if (!existsSync(filePath)) return { filePath, exists: false };

  const s = await stat(filePath);
  return {
    filePath,
    exists: true,
    isDirectory: s.isDirectory(),
    size: s.size,
    modifiedAt: s.mtime.toISOString(),
  };
}

interface SearchWorkerResult {
  dirPath: string;
  filesScanned: number;
  matchCount: number;
  matches: { file: string; line: number; text: string; name: string }[];
  truncated: boolean;
}

function runSearchWorker(data: {
  dirPath: string;
  pattern?: string;
  patterns?: { name: string; pattern: string }[];
  caseSensitive?: boolean;
  extensions?: string[];
  maxResults: number;
}): Promise<SearchWorkerResult> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(SEARCH_WORKER_PATH, { workerData: data });
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      worker.terminate();
      reject(
        new Error(
          `Search timed out after ${SEARCH_TIMEOUT_MS / 1000}s - the pattern may be catastrophically slow ` +
            `(e.g. nested quantifiers like "(a+)+"). Try a simpler or more specific pattern.`,
        ),
      );
    }, SEARCH_TIMEOUT_MS);

    worker.once("message", (msg: SearchWorkerResult | { __error: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate();
      if ("__error" in msg) reject(new Error(msg.__error));
      else resolve(msg);
    });

    worker.once("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
  });
}

async function searchHandler(task: McpTask): Promise<unknown> {
  const payload = task.payload as unknown as SearchPayload;
  if (!payload.dirPath) throw new Error('search requires "dirPath" in the task payload');
  if (!payload.pattern) throw new Error('search requires "pattern" in the task payload');

  const dirPath = path.resolve(payload.dirPath);
  if (!existsSync(dirPath)) throw new Error(`Directory not found at path: ${dirPath}`);

  // Validate the pattern compiles before paying for a worker spin-up -
  // an invalid regex should fail fast with a clear message, not a
  // generic worker error.
  try {
    new RegExp(payload.pattern);
  } catch (err) {
    throw new Error(
      `Invalid search pattern (regex): ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  const maxResults =
    payload.maxResults && payload.maxResults > 0
      ? Math.min(payload.maxResults, MAX_SEARCH_RESULTS)
      : MAX_SEARCH_RESULTS;

  return runSearchWorker({
    dirPath,
    pattern: payload.pattern,
    caseSensitive: payload.caseSensitive,
    extensions: payload.extensions,
    maxResults,
  });
}

interface ScanSecretsPayload {
  dirPath: string;
  extensions?: string[];
  maxResults?: number;
}

/**
 * Secret scanning runs the same worker walk as "search" but with the
 * detector registry, then re-scores each raw hit through the
 * candidate model (entropy, context keywords, placeholders) into
 * redacted SecretCandidates - the matched secret text itself never
 * leaves this function.
 */
async function scanSecretsHandler(task: McpTask): Promise<unknown> {
  const payload = task.payload as unknown as ScanSecretsPayload;
  if (!payload.dirPath) throw new Error('scan-secrets requires "dirPath" in the task payload');

  const dirPath = path.resolve(payload.dirPath);
  if (!existsSync(dirPath)) throw new Error(`Directory not found at path: ${dirPath}`);

  const maxResults =
    payload.maxResults && payload.maxResults > 0
      ? Math.min(payload.maxResults, MAX_SEARCH_RESULTS)
      : MAX_SEARCH_RESULTS;

  const raw = await runSearchWorker({
    dirPath,
    patterns: DETECTORS.map((d) => ({ name: d.name, pattern: d.pattern.source })),
    caseSensitive: true,
    extensions: payload.extensions,
    maxResults,
  });

  const rawHits: { file: string; line: number; name: string }[] = raw.matches.map(
    ({ file, line, name }) => ({ file, line, name }),
  );
  const byFile = new Map<string, Map<number, string[]>>();
  const detectionErrors: string[] = [];
  for (const hit of rawHits) {
    let fileMap = byFile.get(hit.file);
    if (!fileMap) {
      fileMap = new Map();
      byFile.set(hit.file, fileMap);
    }
    let lineHits = fileMap.get(hit.line);
    if (!lineHits) {
      lineHits = [];
      fileMap.set(hit.line, lineHits);
    }
    lineHits.push(hit.name);
  }

  const candidates: SecretCandidate[] = [];
  const filesDetected = new Set<string>();
  for (const [file, fileMap] of byFile) {
    const abs = path.join(dirPath, file);
    let text: string;
    try {
      text = await readFile(abs, "utf8");
    } catch {
      detectionErrors.push(file);
      continue;
    }
    const lines = text.split("\n");
    if (fileMap.size > 0) filesDetected.add(file);
    const detected = detect(file, lines);
    for (const c of detected) {
      if (fileMap.get(c.line)?.length && filesDetected.has(file)) candidates.push(c);
    }
    if (candidates.length >= maxResults) break;
  }
  candidates.length = Math.min(candidates.length, maxResults);

  const byConfidence = { high: 0, medium: 0, low: 0 } as Record<
    SecretCandidate["confidence"],
    number
  >;
  for (const c of candidates) byConfidence[c.confidence]++;

  const result = {
    dirPath,
    detectors: DETECTORS.length,
    filesScanned: raw.filesScanned,
    candidateCount: candidates.length,
    byConfidence,
    candidates,
    detectionErrors: detectionErrors.length > 0 ? detectionErrors : undefined,
    truncated: raw.truncated,
  };
  return withSavedOutput(task, "filesystem/scan-secrets", result);
}

export async function filesystemHandler(task: McpTask): Promise<unknown> {
  switch (task.operation) {
    case "list":
      return listHandler(task);
    case "read":
      return readHandler(task);
    case "write":
      return writeHandler(task);
    case "delete":
      return deleteHandler(task);
    case "stat":
      return statHandler(task);
    case "search":
      return searchHandler(task);
    case "scan-secrets":
      return scanSecretsHandler(task);
    default:
      throw new Error(
        `Unsupported filesystem operation "${task.operation}". Supported: "list", "read", "write", "delete", "stat", "search", "scan-secrets"`,
      );
  }
}
