import { describe, expect, it, vi } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";

/**
 * The apkmcp payload can carry the MT bearer token (payload.authToken). The
 * job engine keeps it in memory and in persisted storage - the running
 * handler and resume need it - but no API response may echo it back. These
 * tests pin the redaction on every read path of job.routes.ts, with the
 * job engine mocked so no real dispatch happens.
 */

const SECRET = "mt-secret-token-value";

async function buildApp() {
  vi.resetModules();
  const jobEngine = {
    submit: vi.fn().mockImplementation((spec: { payload?: Record<string, unknown> }) => ({
      id: "job-1",
      workspaceId: "ws1",
      agent: "apk-mcp",
      operation: "device-info",
      status: "queued",
      payload: spec.payload ?? {},
      createdAt: "1",
      attempts: [],
    })),
    listJobsForWorkspace: vi.fn().mockImplementation(() => [
      {
        id: "job-1",
        workspaceId: "ws1",
        status: "running",
        payload: { authToken: SECRET, baseUrl: "http://127.0.0.1:8787/mcp" },
      },
    ]),
    resume: vi.fn().mockImplementation(() => ({
      job: {
        id: "job-1",
        workspaceId: "ws1",
        status: "queued",
        payload: { authToken: SECRET },
      },
    })),
    getJob: vi.fn().mockImplementation((id: string) =>
      id === "job-1"
        ? {
            id,
            workspaceId: "ws1",
            status: "running",
            payload: { authToken: SECRET, baseUrl: "http://127.0.0.1:8787/mcp" },
          }
        : undefined,
    ),
  };
  const workspaces = { getWorkspace: vi.fn().mockResolvedValue({ id: "ws1" }) };
  vi.doMock("../src/modules/workspace/workspace.service.js", () => workspaces);
  vi.doMock("../src/modules/jobs/job-engine.js", () => ({ jobEngine }));

  const { jobRoutes } = await import("../src/api/v1/job.routes.js");
  const app = Fastify();
  await app.register(jobRoutes);
  await app.ready();
  return { app, jobEngine };
}

describe("job route token redaction", () => {
  it("does not echo the token on the 202 submit response", async () => {
    const { app } = await buildApp();
    const res = await app.inject({
      method: "POST",
      url: "/workspaces/ws1/jobs",
      payload: {
        agent: "apk-mcp",
        operation: "device-info",
        payload: { authToken: SECRET, baseUrl: "http://127.0.0.1:8787/mcp" },
      },
    });
    expect(res.statusCode).toBe(202);
    expect(res.body).not.toContain(SECRET);
    // other payload fields survive
    expect(res.json().payload.baseUrl).toBe("http://127.0.0.1:8787/mcp");
    app.close();
  });

  it("does not echo the token on GET /jobs/:id", async () => {
    const { app } = await buildApp();
    const res = await app.inject({ method: "GET", url: "/jobs/job-1" });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(SECRET);
    expect(res.json().payload.baseUrl).toBe("http://127.0.0.1:8787/mcp");
    app.close();
  });

  it("does not echo the token on the workspace job list", async () => {
    const { app } = await buildApp();
    const res = await app.inject({ method: "GET", url: "/workspaces/ws1/jobs" });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toContain(SECRET);
    app.close();
  });

  it("does not echo the token on the resume response", async () => {
    const { app } = await buildApp();
    const res = await app.inject({ method: "POST", url: "/jobs/job-1/resume" });
    expect(res.statusCode).toBe(202);
    expect(res.body).not.toContain(SECRET);
    app.close();
  });
});
