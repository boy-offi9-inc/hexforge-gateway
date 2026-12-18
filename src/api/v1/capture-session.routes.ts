import { z } from "zod";
import type { FastifyInstance } from "fastify";
import * as workspaceService from "../../modules/workspace/workspace.service.js";
import {
  CaptureSessionError,
  CaptureSessionImpl,
  listSessions,
  sanitize,
} from "../../modules/traffic-proxy/capture-sessions.js";

/**
 * Capture-session routes (private roadmap 4A - the capture producer):
 * start a recording proxy for a workspace, drive client traffic through
 * it, stop it, and the recorded JSONL lands as a traffic-capture artifact
 * exactly like a manual import. Routes validate + resolve; the session
 * registry owns sockets and artifacts.
 */

const startSchema = z.object({
  port: z.number().int().min(1024).max(65535).optional(),
  host: z.string().max(200).optional(),
  source: z.string().max(200).optional(),
});

export async function captureSessionRoutes(app: FastifyInstance) {
  app.post("/workspaces/:id/capture-sessions", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!sanitize(id)) return reply.code(400).send({ error: "Invalid workspace id" });
    const workspace = await workspaceService.getWorkspace(id);
    if (!workspace) return reply.code(404).send({ error: "Workspace not found" });
    const parsed = startSchema.safeParse(req.body ?? {});
    if (!parsed.success) return reply.code(400).send({ error: parsed.error.flatten() });
    try {
      const session = await CaptureSessionImpl.start(id, parsed.data);
      return reply.code(201).send(session);
    } catch (err) {
      if (err instanceof CaptureSessionError) return reply.code(400).send({ error: err.message });
      throw err;
    }
  });

  app.get("/workspaces/:id/capture-sessions", async (req, reply) => {
    const { id } = req.params as { id: string };
    if (!sanitize(id)) return reply.code(400).send({ error: "Invalid workspace id" });
    return listSessions(id);
  });

  app.post("/workspaces/:id/capture-sessions/:sid/stop", async (req, reply) => {
    const { id, sid } = req.params as { id: string; sid: string };
    if (!sanitize(id) || !/^[0-9a-f]{8}$/.test(sid)) {
      return reply.code(400).send({ error: "Invalid workspace or session id" });
    }
    const session = CaptureSessionImpl.get(id, sid);
    if (!session) return reply.code(404).send({ error: "Capture session not found" });
    const parsed = startSchema.pick({ source: true }).safeParse(req.body ?? {});
    const source = parsed.success ? parsed.data.source : undefined;
    return session.stop(source);
  });
}
