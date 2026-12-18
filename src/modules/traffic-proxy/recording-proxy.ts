import http from "node:http";
import net from "node:net";
import type { AddressInfo } from "node:net";
import { MAX_TRAFFIC_EVENTS } from "../../graph/traffic-indexer.js";

/**
 * The traffic-capture producer (private roadmap 4A): an HTTP recording
 * proxy. Point any client's proxy setting at it, and every request that
 * flows through lands as one JSONL traffic event - exactly the shape the
 * traffic-capture import route and indexer already eat. On stop() the JSONL
 * is returned, and the caller turns it into a `traffic-capture` artifact;
 * the event-driven indexer does the graph work on its own.
 *
 * Two honest limits, both deliberate:
 * - Plain HTTP is recorded in full ({ method, url, status, contentType,
 *   durationMs }). TLS is never intercepted - CONNECT tunnels are recorded
 *   as their own event (host:port contacted, duration) and the bytes are
 *   piped blindly. That still feeds the graph domain/host signal without
 *   this service ever holding a CA key.
 * - Recording is bounded: MAX_TRAFFIC_EVENTS events and a 5 MB byte cap,
 *   mirroring the import route's ceiling. Past either, further requests are
 *   answered 503 and `truncated` reports the cut.
 *
 * Redaction happens downstream in the indexer's entities, never here - the
 * JSONL is the evidence file, same as an imported capture.
 */

const MAX_CAPTURE_BYTES = 5 * 1024 * 1024;

export interface RecordingProxyResult {
  content: string;
  events: number;
  truncated: boolean;
}

interface RecOptions {
  host?: string;
  port?: number;
}

export class RecordingProxy {
  private server = http.createServer();
  private events: string[] = [];
  private bytes = 0;
  private truncated = false;
  private tunnels = 0;
  private readonly opts: RecOptions;

  constructor(opts: RecOptions = {}) {
    this.opts = opts;
    this.server.on("request", (req, res) => void this.handleRequest(req, res));
    this.server.on(
      "connect",
      (req: http.IncomingMessage, socket: import("node:net").Socket, head: Buffer) =>
        void this.handleConnect(req, socket, head),
    );
    // a proxy must outlive client aborts; never let one socket kill the server
    this.server.on("clientError", (_err, socket) => {
      if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    });
  }

  /** Ephemeral port (0) unless one is asked for; resolves with the real port. */
  start(): Promise<number> {
    return new Promise((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.opts.port ?? 0, this.opts.host ?? "127.0.0.1", () => {
        this.server.off("error", reject);
        resolve((this.server.address() as AddressInfo).port);
      });
    });
  }

  private stopped = false;

  /** Close the listener and flush the recorded capture. A second stop()
   * throws instead of resolving twice - one capture, one flush. */
  stop(): Promise<RecordingProxyResult> {
    if (this.stopped) return Promise.reject(new Error("Recording proxy already stopped"));
    this.stopped = true;
    return new Promise((resolve, reject) => {
      // linger: in-flight upstream responses get a moment to land so a
      // client's final request is not dropped from the capture
      const deadline = Date.now() + 1500;
      const finish = () => {
        const content = this.events.join("\n") + (this.events.length ? "\n" : "");
        resolve({ content, events: this.events.length, truncated: this.truncated });
      };
      const tryClose = () => {
        if (this.tunnels > 0 && Date.now() < deadline) {
          setTimeout(tryClose, 100);
          return;
        }
        // force-kill keep-alive sockets so close() never hangs
        this.server.closeAllConnections?.();
        this.server.close(() => finish());
      };
      tryClose();
      this.server.once("error", reject);
    });
  }

  private canRecord(): boolean {
    return this.events.length < MAX_TRAFFIC_EVENTS && this.bytes < MAX_CAPTURE_BYTES;
  }

  private record(event: Record<string, unknown>): void {
    const line = JSON.stringify(event);
    this.events.push(line);
    this.bytes += line.length;
  }

  /** Resolve the target for a proxy-style absolute URI or an origin-form path. */
  private targetUrl(req: http.IncomingMessage): URL | null {
    try {
      const raw = req.url ?? "";
      if (/^https?:\/\//i.test(raw)) return new URL(raw);
      const host = req.headers.host;
      if (!host) return null;
      return new URL(`http://${host}${raw}`);
    } catch {
      return null;
    }
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse) {
    const target = this.targetUrl(req);
    if (!target) {
      res.writeHead(400).end("recording proxy: unresolvable request target");
      return;
    }
    if (!this.canRecord()) {
      this.truncated = true;
      res.writeHead(503, { "content-type": "text/plain" });
      res.end("recording proxy: capture ceiling reached");
      return;
    }
    const started = Date.now();
    const upstream = http.request(
      target,
      { method: req.method, headers: { ...req.headers, host: target.host } },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
        up.on("end", () => {
          this.record({
            method: req.method,
            url: target.toString(),
            status: up.statusCode,
            contentType: up.headers["content-type"],
            durationMs: Date.now() - started,
          });
        });
      },
    );
    upstream.on("error", () => {
      if (!res.headersSent) res.writeHead(502);
      res.end("recording proxy: upstream failed");
    });
    req.pipe(upstream);
  }

  private handleConnect(
    req: http.IncomingMessage,
    socket: import("node:net").Socket,
    head: Buffer,
  ) {
    const [host, port] = (req.url ?? "").split(":");
    if (!host) {
      socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
      return;
    }
    if (!this.canRecord()) {
      this.truncated = true;
      socket.end("HTTP/1.1 503 Service Unavailable\r\n\r\n");
      return;
    }
    const started = Date.now();
    this.tunnels += 1;
    const upSocket = net.connect(Number(port) || 443, host, () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upSocket.write(head);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
    });
    const done = () => {
      this.record({ method: "CONNECT", url: `${host}:${port}`, durationMs: Date.now() - started });
      this.tunnels -= 1;
    };
    upSocket.on("close", done);
    upSocket.on("error", () => {
      socket.end("HTTP/1.1 502 Bad Gateway\r\n\r\n");
      this.tunnels -= 1;
    });
    socket.on("error", () => upSocket.destroy());
  }
}
