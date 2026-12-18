import type { FastifyInstance } from "fastify";
import { z } from "zod";
import * as workspaceService from "../../modules/workspace/workspace.service.js";
import * as graphService from "../../graph/graph.service.js";
import { ENTITY_TYPES, RELATIONS } from "../../graph/types.js";

const entityTypeSchema = z.enum(ENTITY_TYPES);
const relationSchema = z.enum(RELATIONS);

const upsertEntitySchema = z.object({
  type: entityTypeSchema,
  name: z.string().min(1).max(500),
  attributes: z
    .record(z.string().min(1).max(100), z.union([z.string().max(2000), z.number(), z.boolean()]))
    .refine((a) => Object.keys(a).length <= 20, { message: "At most 20 attributes" })
    .optional(),
  artifactIds: z.array(z.string().min(1)).max(50).optional(),
});

const addEdgeSchema = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  relation: relationSchema,
});

const listEntitiesQuerySchema = z.object({
  type: entityTypeSchema.optional(),
  q: z.string().min(1).optional(),
});

const listEdgesQuerySchema = z.object({
  entityId: z.string().min(1).optional(),
  relation: relationSchema.optional(),
});

export async function graphRoutes(app: FastifyInstance) {
  app.post("/workspaces/:id/graph/entities", async (req, reply) => {
    const { id } = req.params as { id: string };
    const workspace = await workspaceService.getWorkspace(id);
    if (!workspace) return reply.code(404).send({ error: "Workspace not found" });

    const parsed = upsertEntitySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      const { entity, created } = await graphService.upsertEntity({
        workspaceId: id,
        ...parsed.data,
      });
      return reply.code(created ? 201 : 200).send(entity);
    } catch (err) {
      if (err instanceof graphService.GraphError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.get("/workspaces/:id/graph/entities", async (req, reply) => {
    const { id } = req.params as { id: string };
    const workspace = await workspaceService.getWorkspace(id);
    if (!workspace) return reply.code(404).send({ error: "Workspace not found" });

    const parsed = listEntitiesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return graphService.listEntities(id, parsed.data);
  });

  app.get("/graph/entities/:entityId", async (req, reply) => {
    const { entityId } = req.params as { entityId: string };
    const result = await graphService.getEntityWithEdges(entityId);
    if (!result) return reply.code(404).send({ error: "Entity not found" });
    return result;
  });

  const traverseQuerySchema = z.object({
    workspace: z.string().min(1),
    relation: relationSchema.optional(),
    direction: z.enum(["out", "in", "both"]).optional(),
    depth: z.coerce.number().int().min(1).max(3).optional(),
    maxEdges: z.coerce.number().int().min(1).max(2000).optional(),
  });

  app.get("/graph/entities/:entityId/traverse", async (req, reply) => {
    const { entityId } = req.params as { entityId: string };
    const parsed = traverseQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    // `workspace` arrives as a name (what the MCP tool and clients hold) or
    // an id - resolve it to the record, traverse by the record's id. Passing
    // the name straight through made every traverse 404 against a real
    // workspace (1.13.0 shipped with mocked-service tests that hid this).
    const w =
      (await workspaceService.getWorkspaceByName(parsed.data.workspace)) ??
      (await workspaceService.getWorkspace(parsed.data.workspace));
    if (!w) return reply.code(404).send({ error: "Workspace not found" });
    const result = await graphService.traverseGraph(
      w.id,
      entityId,
      parsed.data,
    );
    if (!result) return reply.code(404).send({ error: "Entity not found in this workspace" });
    return result;
  });

  const diffQuerySchema = z.object({
    from: z.string().min(1),
    to: z.string().min(1),
    maxEntities: z.coerce.number().int().min(1).max(1000).optional(),
  });

  // Knowledge-graph diff between two workspaces - the shape behind APK
  // version diffing: decompile version A into one workspace, version B into
  // another. Both `from` and `to` arrive as a name or an id.
  app.get("/graph/diff", async (req, reply) => {
    const parsed = diffQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    const resolve = async (ref: string) =>
      (await workspaceService.getWorkspaceByName(ref)) ??
      (await workspaceService.getWorkspace(ref));
    const from = await resolve(parsed.data.from);
    const to = await resolve(parsed.data.to);
    if (!from) return reply.code(404).send({ error: `Workspace not found: ${parsed.data.from}` });
    if (!to) return reply.code(404).send({ error: `Workspace not found: ${parsed.data.to}` });
    return graphService.diffGraph(from.id, to.id, { maxEntities: parsed.data.maxEntities });
  });

  app.post("/workspaces/:id/graph/edges", async (req, reply) => {
    const { id } = req.params as { id: string };
    const workspace = await workspaceService.getWorkspace(id);
    if (!workspace) return reply.code(404).send({ error: "Workspace not found" });

    const parsed = addEdgeSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    try {
      const { edge, created } = await graphService.addEdge({ workspaceId: id, ...parsed.data });
      return reply.code(created ? 201 : 200).send(edge);
    } catch (err) {
      if (err instanceof graphService.GraphError) {
        return reply.code(400).send({ error: err.message });
      }
      throw err;
    }
  });

  app.get("/workspaces/:id/graph/edges", async (req, reply) => {
    const { id } = req.params as { id: string };
    const workspace = await workspaceService.getWorkspace(id);
    if (!workspace) return reply.code(404).send({ error: "Workspace not found" });

    const parsed = listEdgesQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.flatten() });
    }
    return graphService.listEdges(id, parsed.data);
  });
}
