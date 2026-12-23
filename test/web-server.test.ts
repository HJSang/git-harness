import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { InMemoryObjectStore } from "../src/git-store/index.ts";
import { MemoryStore, RecallIndex } from "../src/memory/index.ts";
import { HarnessRpcServer } from "../src/rpc/index.ts";
import { SessionStore } from "../src/session/index.ts";
import { serveWeb } from "../src/web/server.ts";

function buildRpc(): HarnessRpcServer {
  const store = new InMemoryObjectStore();
  const sessions = new SessionStore(store);
  const memory = new MemoryStore(store);
  return new HarnessRpcServer({
    store,
    sessions,
    memory,
    recall: new RecallIndex({ store, sessions, memory }),
  });
}

async function withServer(fn: (url: string) => Promise<void>): Promise<void> {
  // Port 0 lets the OS pick a free port so parallel test runs never collide.
  const handle = await serveWeb({ rpc: buildRpc(), port: 0 });
  try {
    await fn(handle.url);
  } finally {
    await handle.close();
  }
}

function rawGet(base: string, rawPath: string): Promise<number> {
  const { hostname, port } = new URL(base);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname, port, method: "GET", path: rawPath }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
}

const post = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  fetch(`${url}/rpc`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

test("web transport: bridges JSON-RPC onto the same dispatcher as stdio", async () => {
  await withServer(async (url) => {
    const res = await post(url, { jsonrpc: "2.0", id: 1, method: "session.list" });
    assert.equal(res.status, 200);
    const json = (await res.json()) as { id: number; result: unknown[] };
    assert.equal(json.id, 1);
    assert.ok(Array.isArray(json.result));

    const unknown = await post(url, { jsonrpc: "2.0", id: 2, method: "nope.nope" });
    const err = (await unknown.json()) as { error: { code: number } };
    assert.equal(err.error.code, -32601, "unknown methods keep the dispatcher's error code");

    const bad = await post(url, "{not json");
    const parseErr = (await bad.json()) as { error: { code: number } };
    assert.equal(parseErr.error.code, -32700);
  });
});

test("web transport: rejects cross-origin and non-JSON callers (turn.run executes tools)", async () => {
  await withServer(async (url) => {
    const evil = await post(url, { jsonrpc: "2.0", id: 1, method: "session.list" }, {
      origin: "http://evil.example",
    });
    assert.equal(evil.status, 403, "a page on another origin must not drive the harness");

    const sameOrigin = await post(url, { jsonrpc: "2.0", id: 1, method: "session.list" }, {
      origin: url,
    });
    assert.equal(sameOrigin.status, 200);

    const simpleRequest = await fetch(`${url}/rpc`, {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "session.list" }),
    });
    assert.equal(simpleRequest.status, 415, "text/plain would dodge the CORS preflight");

    assert.equal((await fetch(`${url}/rpc`)).status, 405);
  });
});

test("web transport: serves the client and refuses path traversal", async () => {
  await withServer(async (url) => {
    const page = await fetch(url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await page.text(), /git-harness/);

    // fetch() normalises `..` away, so send the raw path the guard actually sees.
    const escaped = await rawGet(url, "/../cli/main.ts");
    assert.ok(escaped === 403 || escaped === 404, `traversal returned ${escaped}`);
    assert.equal((await fetch(`${url}/nope.html`)).status, 404);
  });
});
