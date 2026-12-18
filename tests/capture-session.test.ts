import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { RecordingProxy } from "../src/modules/traffic-proxy/recording-proxy.js";
import * as sessions from "../src/modules/traffic-proxy/capture-sessions.js";

// Real sockets: a tiny upstream server + the real RecordingProxy. Same
// harness as graph-service.test.ts for the store-backed parts.
let dataDir: string;

beforeEach(async () => {
  dataDir = await mkdtemp(path.join(tmpdir(), "hexforge-capture-"));
  vi.resetModules();
  vi.stubEnv("DATA_DIR", dataDir);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dataDir, { recursive: true, force: true });
});

function upstream(): Promise<{ server: http.Server; port: number; hits: number[] }> {
  const hits: number[] = [];
  const server = http.createServer((req, res) => {
    hits.push(1);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, path: req.url }));
  });
  // stand-in TLS: a canned tunnel so the proxy's CONNECT path can be tested
  // without a real certificate
  server.on("connect", (_req, socket) => {
    socket.on("error", () => {});
    socket.end(
      "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n" +
        JSON.stringify({ path: "/tunneled" }) +
        "\r\n\r\n",
    );
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, port: (server.address() as { port: number }).port, hits }),
    );
  });
}

function proxyGet(proxyPort: number, targetPort: number, targetPath: string): Promise<http.IncomingMessage & { body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: proxyPort,
      path: `http://127.0.0.1:${targetPort}${targetPath}`,
      headers: { host: `127.0.0.1:${targetPort}` },
    });
    req.on("response", (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve(Object.assign(res, { body })));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("RecordingProxy", () => {
  it("forwards requests and records one event per request", async () => {
    const up = await upstream();
    const proxy = new RecordingProxy();
    const port = await proxy.start();

    const res = await proxyGet(port, up.port, "/api/login?user=me");
    expect(res.statusCode).toBe(200);
    expect(JSON.parse(res.body).path).toBe("/api/login?user=me");
    expect(up.hits).toEqual([1]);

    await proxyGet(port, up.port, "/other");
    const result = await proxy.stop();
    up.server.close();

    expect(result.events).toBe(2);
    expect(result.truncated).toBe(false);
    const [first] = result.content.trim().split("\n").map((l) => JSON.parse(l));
    expect(first.method).toBe("GET");
    expect(first.url).toBe(`http://127.0.0.1:${up.port}/api/login?user=me`);
    expect(first.status).toBe(200);
    expect(first.contentType).toBe("application/json");
    expect(typeof first.durationMs).toBe("number");
  });

  it("records a CONNECT tunnel as its own event without intercepting TLS", async () => {
    const up = await upstream();
    const proxy = new RecordingProxy();
    const port = await proxy.start();

    // open a tunnel to the plain-HTTP upstream and speak HTTP inside it
    const body = await new Promise<string>((resolve, reject) => {
      const req = http.request({
        host: "127.0.0.1",
        port,
        method: "CONNECT",
        path: `127.0.0.1:${up.port}`,
      });
      req.on("connect", (_res, socket) => {
        // speak raw HTTP through the tunnel - no agent magic, just bytes
        let raw = "";
        socket.on("data", (c) => (raw += c));
        socket.on("close", () => resolve(raw));
        socket.on("error", reject);
        socket.write("GET /tunneled HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n");
      });
      req.on("error", reject);
      req.end();
    });
    expect(body.startsWith("HTTP/1.1 200")).toBe(true);
    expect(body.length).toBeGreaterThan(20); // the upstream answer rode the tunnel

    const result = await proxy.stop();
    up.server.close();
    expect(result.events).toBe(1);
    const ev = JSON.parse(result.content.trim());
    expect(ev.method).toBe("CONNECT");
    expect(ev.url).toBe(`127.0.0.1:${up.port}`);
  });

  it("an idle session stops cleanly with zero events", async () => {
    const proxy = new RecordingProxy();
    await proxy.start();
    const result = await proxy.stop();
    expect(result.events).toBe(0);
    expect(result.content).toBe("");
  });
});

describe("capture sessions (service)", () => {
  it("start/stop records a traffic-capture artifact; empty sessions record none", async () => {
    const { recordArtifact } = await import("../src/artifacts/artifact.service.js");
    const up = await upstream();
    const s = await sessions.CaptureSessionImpl.start("capws");
    expect(s.port).toBeGreaterThan(1023);
    expect(s.host).toBe("127.0.0.1");

    await proxyGet(s.port, up.port, "/x");
    const stop = await sessions.CaptureSessionImpl.get("capws", s.id)!.stop("live traffic");
    up.server.close();
    expect(stop.events).toBe(1);
    expect(stop.artifactId).toBeDefined();
    expect(stop.path).toContain("/traffic/");

    // empty session: closes, no artifact
    const empty = await sessions.CaptureSessionImpl.start("capws");
    const stopEmpty = await sessions.CaptureSessionImpl.get("capws", empty.id)!.stop();
    expect(stopEmpty.events).toBe(0);
    expect(stopEmpty.artifactId).toBeUndefined();

    // session is gone from the registry after stop
    expect(sessions.CaptureSessionImpl.get("capws", s.id)).toBeUndefined();
    expect(sessions.listSessions("capws")).toHaveLength(0);
  });

  it("concurrent stops flush exactly one artifact (stop-race regression)", async () => {
    const up = await upstream();
    const s = await sessions.CaptureSessionImpl.start("capws");
    await proxyGet(s.port, up.port, "/x");
    up.server.close();

    const impl = sessions.CaptureSessionImpl.get("capws", s.id)!;
    const [first, second] = await Promise.allSettled([impl.stop(), impl.stop()]);
    expect(first.status).toBe("fulfilled");
    expect(second.status).toBe("rejected"); // already stopping
    const ok = (first as PromiseFulfilledResult<{ artifactId?: string }>).value;
    expect(ok.artifactId).toBeDefined();

    // and the double-stop after full completion is a not-found, not a re-flush
    await expect(impl.stop()).rejects.toThrow(/not found/);
  });

  it("a proxy.stop() failure keeps the session alive for a retry", async () => {
    const s = await sessions.CaptureSessionImpl.start("capws");
    const impl = sessions.CaptureSessionImpl.get("capws", s.id)!;
    // break the underlying proxy's stop to simulate a flush failure
    (impl as unknown as { proxy: { stop: () => Promise<never> } }).proxy.stop = () =>
      Promise.reject(new Error("boom"));
    await expect(impl.stop()).rejects.toThrow("boom");
    // still registered, still retryable
    expect(sessions.CaptureSessionImpl.get("capws", s.id)).toBeDefined();
  });

  it("refuses a non-loopback bind while auth is off, and bad ports", async () => {
    await expect(
      sessions.CaptureSessionImpl.start("capws", { host: "0.0.0.0" }),
    ).rejects.toThrow(/non-loopback/);
    await expect(
      sessions.CaptureSessionImpl.start("capws", { port: 80 }),
    ).rejects.toThrow(/between 1024 and 65535/);
    await expect(
      sessions.CaptureSessionImpl.start("capws", { port: 70000 }),
    ).rejects.toThrow(/between 1024 and 65535/);
  });
});
