import { createHash } from "node:crypto";
import { localStorageProvider } from "../providers/storage.provider.js";
import { eventBus } from "../events/event-bus.js";
import { missingArtifactIds } from "../artifacts/artifact.service.js";
import type {
  BatchInput,
  BatchResult,
  EdgeInput,
  EntityInput,
  EntityType,
  GraphEdge,
  GraphEntity,
  Relation,
} from "./types.js";

// Local storage only, like artifacts and findings: no database tables yet.
const ENTITIES = "graph_entities";
const EDGES = "graph_edges";

const localStore = localStorageProvider();

/**
 * The storage layer's collection lock only covers a single file write, not
 * the read -> merge -> write span these merges do. Two concurrent merges on
 * the same entity would both read the same base record and the second write
 * would silently drop the first's artifactIds/attribute overlay. Serializing
 * the whole merge span closes that window (same in-process-only caveat as
 * the storage lock).
 */
let mergeQueue: Promise<unknown> = Promise.resolve();
function withMergeLock<T>(fn: () => Promise<T>): Promise<T> {
  const next = mergeQueue.then(fn, fn);
  mergeQueue = next.catch(() => undefined);
  return next;
}

/** A reference in the graph is invalid. Callers (the routes) turn this into a 400. */
export class GraphError extends Error {}

/**
 * Ids come from what the record *is*, not from a counter, so upserting the
 * same entity (or adding the same edge) twice finds the existing record with
 * a single lookup instead of scanning the collection.
 */
/** The stable entity id for a workspace + type + name (same derivation the upserts use). */
export function entityId(workspaceId: string, ref: { type: EntityType; name: string }): string {
  return stableId(workspaceId, ref.type, ref.name);
}

function stableId(...parts: string[]): string {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 16);
}

/**
 * Creates the entity, or - if this workspace already has one of that type and
 * name - merges into it: attributes are overlaid (new values win) and artifact
 * ids are unioned. Cited artifacts must exist in the same workspace.
 */
export async function upsertEntity(
  input: EntityInput,
): Promise<{ entity: GraphEntity; created: boolean }> {
  const artifactIds = [...new Set(input.artifactIds ?? [])];
  const missing = await missingArtifactIds(input.workspaceId, artifactIds);
  if (missing.length > 0) {
    throw new GraphError(
      `Entity cites artifact(s) not found in this workspace: ${missing.join(", ")}`,
    );
  }

  const id = stableId(input.workspaceId, input.type, input.name);
  const now = new Date().toISOString();
  return withMergeLock(async () => {
    const existing = await localStore.getRecord<GraphEntity>(ENTITIES, id);

    if (existing) {
      const entity: GraphEntity = {
        ...existing,
        attributes: { ...existing.attributes, ...input.attributes },
        artifactIds: [...new Set([...existing.artifactIds, ...artifactIds])],
        updatedAt: now,
      };
      await localStore.upsertRecord(ENTITIES, entity);
      eventBus.emit("graph.entity_upserted", { entity, created: false });
      return { entity, created: false };
    }

    const entity: GraphEntity = {
      id,
      workspaceId: input.workspaceId,
      type: input.type,
      name: input.name,
      attributes: input.attributes ?? {},
      artifactIds,
      createdAt: now,
      updatedAt: now,
    };
    await localStore.upsertRecord(ENTITIES, entity);
    eventBus.emit("graph.entity_upserted", { entity, created: true });
    return { entity, created: true };
  });
}

export async function getEntity(id: string): Promise<GraphEntity | null> {
  return localStore.getRecord<GraphEntity>(ENTITIES, id);
}

/** Sorted by name. `q` is a case-insensitive substring of the name. */
export async function listEntities(
  workspaceId: string,
  filter: { type?: EntityType; q?: string } = {},
): Promise<GraphEntity[]> {
  const q = filter.q?.toLowerCase();
  const all = await localStore.listRecords<GraphEntity>(ENTITIES);
  return all
    .filter(
      (e) =>
        e.workspaceId === workspaceId &&
        (!filter.type || e.type === filter.type) &&
        (!q || e.name.toLowerCase().includes(q)),
    )
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Adds a directed edge. Both ends must be entities of this workspace; the
 * only allowed self-edge is `invokes` (reflection's whole-file marker). Adding
 * an edge that already exists changes nothing and reports `created: false`.
 */
export async function addEdge(input: EdgeInput): Promise<{ edge: GraphEdge; created: boolean }> {
  // Reflection is recorded as a self-looped `invokes` edge on the calling
  // class (see calls-indexer.ts) - the one sanctioned self-edge.
  if (input.from === input.to && input.relation !== "invokes") {
    throw new GraphError("An edge can't connect an entity to itself");
  }
  for (const entityId of [input.from, input.to]) {
    const entity = await getEntity(entityId);
    if (!entity || entity.workspaceId !== input.workspaceId) {
      throw new GraphError(`Entity not found in this workspace: ${entityId}`);
    }
  }

  const id = stableId(input.workspaceId, input.from, input.relation, input.to);
  const existing = await localStore.getRecord<GraphEdge>(EDGES, id);
  if (existing) return { edge: existing, created: false };

  const edge: GraphEdge = {
    id,
    workspaceId: input.workspaceId,
    from: input.from,
    to: input.to,
    relation: input.relation,
    createdAt: new Date().toISOString(),
  };
  await localStore.upsertRecord(EDGES, edge);
  eventBus.emit("graph.edge_created", { edge });
  return { edge, created: true };
}

/** `entityId` matches an edge at either end. */
export async function listEdges(
  workspaceId: string,
  filter: { entityId?: string; relation?: Relation } = {},
): Promise<GraphEdge[]> {
  const all = await localStore.listRecords<GraphEdge>(EDGES);
  return all
    .filter(
      (e) =>
        e.workspaceId === workspaceId &&
        (!filter.relation || e.relation === filter.relation) &&
        (!filter.entityId || e.from === filter.entityId || e.to === filter.entityId),
    )
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** The entity and every edge touching it, or null if it doesn't exist. */
export async function getEntityWithEdges(
  id: string,
): Promise<{ entity: GraphEntity; edges: GraphEdge[] } | null> {
  const entity = await getEntity(id);
  if (!entity) return null;
  return { entity, edges: await listEdges(entity.workspaceId, { entityId: id }) };
}

export interface TraverseOptions {
  /** Only walk edges of this relation, e.g. `calls` for a who-calls query. */
  relation?: Relation;
  /** Which way to walk from the start node. Default `out`. */
  direction?: "out" | "in" | "both";
  /** How many hops to walk (1-3). Default 1. */
  depth?: number;
  /** Hard cap on collected edges, so a hub node cannot stall a request. */
  maxEdges?: number;
}

export interface TraversalResult {
  root: GraphEntity;
  /** Every edge found within the depth budget, both ends resolved. */
  edges: { edge: GraphEdge; from: GraphEntity; to: GraphEntity }[];
  /** Distinct entities touched, root included. Sorted by type then name. */
  entities: GraphEntity[];
  /** True when the cap cut the walk short before the depth budget ran out. */
  truncated: boolean;
}

/**
 * Answers graph questions, not list questions: walk the graph out from one
 * entity following `relation` edges (who calls this class, what does this
 * method access, which runtime events hooked it), BFS up to `depth` hops,
 * both ends resolved to full entities so a consumer never needs a second
 * round trip. Bounded by maxEdges - a `contains` walk from a package root
 * must not load the whole graph.
 */
export async function traverseGraph(
  workspaceId: string,
  startId: string,
  { relation, direction = "out", depth = 1, maxEdges = 500 }: TraverseOptions = {},
): Promise<TraversalResult | null> {
  const root = await getEntity(startId);
  if (!root || root.workspaceId !== workspaceId) return null;

  const hops = Math.min(3, Math.max(1, Math.floor(depth)));
  const cap = Math.min(2000, Math.max(1, Math.floor(maxEdges)));

  const entities = new Map<string, GraphEntity>([[root.id, root]]);
  const edges: TraversalResult["edges"] = [];
  let truncated = false;

  // One pass over this workspace's edges builds the adjacency map; the old
  // per-frontier-node listEdges call re-scanned the whole collection for
  // every node, which was O(nodes x edges) on real APK graphs.
  const adjacency = new Map<string, GraphEdge[]>();
  for (const e of await listEdges(workspaceId, { relation })) {
    for (const end of e.from === e.to ? [e.from] : [e.from, e.to]) {
      const list = adjacency.get(end);
      if (list) list.push(e);
      else adjacency.set(end, [e]);
    }
  }

  const seenEdges = new Set<string>();
  const seenNodes = new Set<string>([root.id]);
  let frontier = [root.id];

  for (let hop = 0; hop < hops && frontier.length > 0 && !truncated; hop++) {
    const next: string[] = [];
    for (const nodeId of frontier) {
      for (const edge of adjacency.get(nodeId) ?? []) {
        const outgoing = edge.from === nodeId;
        if (direction === "out" && !outgoing) continue;
        if (direction === "in" && outgoing) continue;
        if (seenEdges.has(edge.id)) continue;
        if (edges.length >= cap) {
          truncated = true;
          break;
        }
        const neighborId = outgoing ? edge.to : edge.from;
        const from = entities.get(edge.from) ?? (await getEntity(edge.from));
        const to = entities.get(edge.to) ?? (await getEntity(edge.to));
        if (!from || !to) continue;
        seenEdges.add(edge.id);
        entities.set(from.id, from);
        entities.set(to.id, to);
        edges.push({ edge, from, to });
        if (!seenNodes.has(neighborId)) {
          seenNodes.add(neighborId);
          next.push(neighborId);
        }
      }
      if (truncated) break;
    }
    frontier = next;
  }

  const sorted = [...entities.values()].sort(
    (a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name),
  );
  return { root, edges, entities: sorted, truncated };
}

/**
 * Adds many entities and edges in one go, for indexers that report thousands
 * of things from a single artifact. Same merge rules as upsertEntity and
 * addEdge, but with one write per collection instead of one per record
 * (every write rewrites the whole collection file), and one `graph.indexed`
 * event instead of one per record.
 *
 * Edges name their ends by type + name and both must be in this batch; the
 * artifact must exist in the workspace. Nothing is written if validation fails.
 */
export async function indexBatch(input: BatchInput): Promise<BatchResult> {
  const missing = await missingArtifactIds(input.workspaceId, [input.artifactId]);
  if (missing.length > 0) {
    throw new GraphError(`Artifact not found in this workspace: ${input.artifactId}`);
  }

  const idOf = (ref: { type: EntityType; name: string }) =>
    stableId(input.workspaceId, ref.type, ref.name);

  const batch = new Map<string, EntityInput>();
  for (const e of input.entities) {
    const id = idOf(e);
    const prior = batch.get(id);
    batch.set(id, {
      workspaceId: input.workspaceId,
      type: e.type,
      name: e.name,
      attributes: { ...prior?.attributes, ...e.attributes },
    });
  }

  const edgeIds = new Map<string, { from: string; to: string; relation: Relation }>();
  for (const e of input.edges) {
    const from = idOf(e.from);
    const to = idOf(e.to);
    if (!batch.has(from) || !batch.has(to)) {
      throw new GraphError(
        `Edge ${e.relation} ${e.from.name} -> ${e.to.name} names an entity that isn't in the batch`,
      );
    }
    // Reflection's `invokes` marker is a sanctioned self-loop; anything
    // else connecting an entity to itself is a parser bug.
    if (from === to && e.relation !== "invokes") {
      throw new GraphError("An edge can't connect an entity to itself");
    }
    const id = stableId(input.workspaceId, from, e.relation, to);
    edgeIds.set(id, { from, to, relation: e.relation });
  }

  const now = new Date().toISOString();
  const entities: GraphEntity[] = [];
  let createdEntities = 0;
  const edgesTotal = edgeIds.size;
  let newEdges: GraphEdge[] = [];
  await withMergeLock(async () => {
    for (const [id, e] of batch) {
      const existing = await localStore.getRecord<GraphEntity>(ENTITIES, id);
      if (existing) {
        entities.push({
          ...existing,
          attributes: { ...existing.attributes, ...e.attributes },
          artifactIds: [...new Set([...existing.artifactIds, input.artifactId])],
          updatedAt: now,
        });
      } else {
        createdEntities++;
        entities.push({
          id,
          workspaceId: input.workspaceId,
          type: e.type,
          name: e.name,
          attributes: e.attributes ?? {},
          artifactIds: [input.artifactId],
          createdAt: now,
          updatedAt: now,
        });
      }
    }

    newEdges = [];
    for (const [id, e] of edgeIds) {
      if (await localStore.getRecord<GraphEdge>(EDGES, id)) continue;
      newEdges.push({ id, workspaceId: input.workspaceId, ...e, createdAt: now });
    }

    await localStore.upsertRecords(ENTITIES, entities);
    await localStore.upsertRecords(EDGES, newEdges);
  });

  const result: BatchResult = {
    entities: { created: createdEntities, updated: entities.length - createdEntities },
    edges: { created: newEdges.length, existing: edgesTotal - newEdges.length },
  };
  eventBus.emit("graph.indexed", {
    workspaceId: input.workspaceId,
    artifactId: input.artifactId,
    ...result,
  });
  return result;
}

export interface GraphDiffSummary {
  added: number;
  removed: number;
  modified: number;
  unchanged: number;
  byType: Record<string, { added: number; removed: number; modified: number }>;
}

export interface GraphDiffResult {
  added: GraphEntity[];
  removed: GraphEntity[];
  /** Entities matched by normalized signature (methods) whose raw names
   * differ between the workspaces - a spelling/param-type change, the
   * "modified" signal. */
  modified?: Array<{ from: GraphEntity; to: GraphEntity }>;
  summary: GraphDiffSummary;
}

/** Entities are matched across workspaces by (type, name) - entity ids hash
 * the workspace id, so the same class in two workspaces never shares an id.
 * Method names carry signature spellings that jadx renders differently
 * between versions (`check(String)` vs `check(java.lang.String)`), so
 * methods match on a normalized signature: param types reduced to their
 * last dotted segment, whitespace dropped. Different param counts stay
 * distinct - that's an overload change, a real diff signal. */
function entityKey(e: GraphEntity): string {
  return `${e.type}:${e.type === "method" ? normalizeSignature(e.name) : e.name}`;
}

export function normalizeSignature(name: string): string {
  const open = name.indexOf("(");
  if (open === -1) return name;
  const close = name.indexOf(")", open);
  const head = name.slice(0, open).replace(/\s+/g, "");
  const params = name
    .slice(open + 1, close === -1 ? name.length : close)
    .split(",")
    .filter((p) => p.trim() !== "")
    .map((p) => {
      const t = p.trim().replace(/\s+/g, "");
      const dot = t.lastIndexOf(".");
      return dot === -1 ? t : t.slice(dot + 1);
    });
  const tail = close === -1 ? "" : name.slice(close + 1);
  return `${head}(${params.join(",")})${tail}`;
}

function summarise(
  added: GraphEntity[],
  removed: GraphEntity[],
  modified: Array<{ from: GraphEntity; to: GraphEntity }>,
  unchangedCount: number,
): GraphDiffSummary {
  const byType: Record<string, { added: number; removed: number; modified: number }> = {};
  for (const [key, list] of [
    ["added", added],
    ["removed", removed],
  ] as const) {
    for (const e of list) {
      const slot = (byType[e.type] ??= { added: 0, removed: 0, modified: 0 });
      slot[key] += 1;
    }
  }
  for (const m of modified) {
    const slot = (byType[m.to.type] ??= { added: 0, removed: 0, modified: 0 });
    slot.modified += 1;
  }
  return {
    added: added.length,
    removed: removed.length,
    modified: modified.length,
    unchanged: unchangedCount,
    byType,
  };
}

/**
 * Diff the knowledge graphs of two workspaces - the shape behind APK version
 * diffing: decompile version A into one workspace, version B into another,
 * and this reports which entities (classes, methods, strings, urls, ...)
 * appeared, disappeared, and how many carried over unchanged. Entities match
 * by (type, name); ids are workspace-scoped. Both added and removed are
 * sorted by type then name, and the arrays are capped with `truncated` when
 * either side exceeds maxEntities - the summary always covers the full sets.
 */
export async function diffGraph(
  fromWorkspaceId: string,
  toWorkspaceId: string,
  { maxEntities = 200 }: { maxEntities?: number } = {},
): Promise<GraphDiffResult> {
  const cap = Math.min(1000, Math.max(1, Math.floor(maxEntities)));
  const [fromEntities, toEntities] = await Promise.all([
    listEntities(fromWorkspaceId),
    listEntities(toWorkspaceId),
  ]);
  const fromKeys = new Map(fromEntities.map((e) => [entityKey(e), e]));
  const toKeys = new Map(toEntities.map((e) => [entityKey(e), e]));

  const added: GraphEntity[] = [];
  const removed: GraphEntity[] = [];
  const modified: Array<{ from: GraphEntity; to: GraphEntity }> = [];
  let unchanged = 0;
  // Keys are normalized for methods, so a signature-spelling change maps
  // both sides to one key: it becomes a modified pair, not add+remove.
  for (const [key, e] of toKeys) {
    const match = fromKeys.get(key);
    if (!match) {
      added.push(e);
    } else if (e.type === "method" && match.name !== e.name) {
      // a modified pair is its own bucket - counting it as unchanged too
      // would make the summary over-count
      modified.push({ from: match, to: e });
    } else {
      unchanged += 1;
    }
  }
  for (const [key, e] of fromKeys) {
    if (!toKeys.has(key)) removed.push(e);
  }
  const byName = (a: GraphEntity, b: GraphEntity) =>
    a.type === b.type ? a.name.localeCompare(b.name) : a.type.localeCompare(b.type);
  added.sort(byName);
  removed.sort(byName);
  modified.sort((a, b) => byName(a.from, b.from));
  const truncated =
    added.length > cap || removed.length > cap || modified.length > cap;
  return {
    added: added.slice(0, cap),
    removed: removed.slice(0, cap),
    modified: modified.slice(0, cap),
    summary: summarise(added, removed, modified, unchanged),
    ...(truncated ? { truncated: true } : {}),
  };
}
