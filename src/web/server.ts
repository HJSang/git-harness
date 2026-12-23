import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { HarnessRpcServer, JsonRpcRequest } from "../rpc/index.ts";

const WEB_DIR = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY_BYTES = 1 << 20;

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

export interface ServeWebOptions {
  rpc: HarnessRpcServer;
  /** 0 picks a free port; the bound port is reported back on the handle. */
  port?: number;
  host?: string;
}

export interface WebHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
}

/**
 * Layer 5 transport — serves the static web client and bridges it onto the same
 * `HarnessRpcServer.handleRequest` dispatcher the stdio transport uses, so the UI
 * gains no privileges and duplicates no dispatch logic.
 *
 * Loopback-bound and Origin-checked on purpose: `turn.run` executes agent tools
 * with the user's credentials, so a page in the user's browser must never drive it.
 */
export function serveWeb(opts: ServeWebOptions): Promise<WebHandle> {
  const host = opts.host ?? "127.0.0.1";
  const requestedPort = opts.port ?? 4173;
  // Filled in once bound, because port 0 means the real port is only known then.
  let allowedOrigins = new Set<string>();

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((err: unknown) => {
      send(res, 500, {}, err instanceof Error ? err.message : String(err));
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", `http://${host}`);

    if (url.pathname === "/rpc") {
      if (req.method !== "POST") return send(res, 405, {}, "POST only");
      // A page on another origin must not be able to trigger tool execution
      // (CSRF / DNS-rebinding). Non-browser callers send no Origin at all.
      const origin = req.headers.origin;
      if (origin !== undefined && !allowedOrigins.has(origin)) {
        return send(res, 403, {}, "Forbidden origin");
      }
      // application/json forces a CORS preflight, which this server never answers;
      // text/plain would otherwise slip through as a "simple request".
      if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
        return send(res, 415, {}, "Expected application/json");
      }

      const body = await readBody(req);
      if (body === null) return; // oversized: socket already destroyed

      let parsed: JsonRpcRequest;
      try {
        parsed = JSON.parse(body) as JsonRpcRequest;
      } catch (err) {
        return sendJson(res, 200, {
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: `Parse error: ${(err as Error).message}` },
        });
      }
      return sendJson(res, 200, await opts.rpc.handleRequest(parsed));
    }

    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, {}, "Method not allowed");

    const rel = url.pathname === "/" ? "index.html" : url.pathname.replace(/^\/+/, "");
    const file = path.resolve(WEB_DIR, rel);
    // Keep `/../../etc/passwd` inside the asset directory.
    if (file !== WEB_DIR && !file.startsWith(WEB_DIR + path.sep)) return send(res, 403, {}, "Forbidden");
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, {}, "Not found");

    send(res, 200, { "content-type": CONTENT_TYPES[path.extname(file)] ?? "application/octet-stream" },
      fs.readFileSync(file));
  }

  function readBody(req: http.IncomingMessage): Promise<string | null> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          req.destroy();
          resolve(null);
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }

  function send(
    res: http.ServerResponse,
    status: number,
    headers: Record<string, string>,
    body: string | Buffer,
  ): void {
    if (res.writableEnded) return;
    res.writeHead(status, { "cache-control": "no-store", ...headers });
    res.end(body);
  }

  function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
    send(res, status, { "content-type": "application/json; charset=utf-8" }, JSON.stringify(payload));
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr !== null ? addr.port : requestedPort;
      allowedOrigins = new Set([
        `http://${host}:${port}`,
        `http://localhost:${port}`,
        `http://127.0.0.1:${port}`,
      ]);
      resolve({
        url: `http://${host}:${port}`,
        port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}
