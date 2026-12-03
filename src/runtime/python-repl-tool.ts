import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import type { ImageAttachment, Tool, ToolExecutionContext, ToolResult } from "./types.ts";

export interface PythonReplRpcContext extends ToolExecutionContext {
  /** Attach a multimodal image to the current `python_repl` ToolResult. */
  attachImage(img: ImageAttachment): void;
}

export type PythonReplRpcHandler = (
  params: Record<string, unknown>,
  ctx: PythonReplRpcContext,
) => Promise<unknown> | unknown;

export interface PythonReplToolOptions {
  /** Python executable (default: `"python3"`). */
  pythonBin?: string;
  /** Default per-execution timeout in milliseconds (default: `60_000`). */
  defaultTimeoutMs?: number;
  /** Working directory for the persistent worker (defaults to `ctx.workspaceRoot`). */
  cwd?: string;
  /**
   * Optional rewind subscription (e.g. `(fn) => sessions.onRewind(fn)`).
   * When a session rewinds, the background Python worker is killed immediately
   * so stale RAM state never drifts out of sync with the Git commit DAG.
   */
  onRewind?: (listener: (event: { toSha: string }) => void) => () => void;
  /**
   * Optional Git-native RLM host-RPC handlers exposed to Python via the pre-imported
   * `harness` object (`harness.log()`, `harness.read_file()`, `harness.subagent()`,
   * `harness.parallel()`, etc.). All calls execute in the TypeScript host over the
   * existing stdin/stdout pipe so Python never holds API keys or mutates `.git`.
   */
  rpcHandlers?: Record<string, PythonReplRpcHandler>;
  /** Optional extra description appended to the `python_repl` tool schema. */
  extraDescription?: string;
}

export interface PythonReplToolHandle {
  tool: Tool;
  /** Kill the worker immediately and notify the next call that state was cleared. */
  reset(notice?: string): void;
  /** Terminate the background Python worker process if running and unsubscribe hooks. */
  close(): void;
}

const PYTHON_DRIVER = `
import io, json, sys, traceback, contextlib

_ORIG_STDOUT = sys.stdout
_ORIG_STDIN = sys.stdin
_SENTINEL = sys.argv[1]
_RPC_SENTINEL = sys.argv[2]
_RPC_SEQ = 0

class _HarnessBridge:
    def call(self, method, **params):
        global _RPC_SEQ
        _RPC_SEQ += 1
        req_id = _RPC_SEQ
        payload = {"id": req_id, "method": method, "params": params}
        _ORIG_STDOUT.write(_RPC_SENTINEL + json.dumps(payload) + "\\n")
        _ORIG_STDOUT.flush()
        while True:
            line = _ORIG_STDIN.readline()
            if not line:
                raise RuntimeError("Host RPC channel closed unexpectedly")
            line = line.strip()
            if not line:
                continue
            resp = json.loads(line)
            if resp.get("id") != req_id:
                continue
            if not resp.get("ok"):
                raise RuntimeError(resp.get("error", "Unknown host RPC error"))
            return resp.get("result")

    def log(self, limit=20):
        return self.call("log", limit=limit)

    def read_file(self, sha, path):
        return self.call("read_file", sha=sha, path=path)

    def read_events(self, sha):
        return self.call("read_events", sha=sha)

    def diff(self, from_sha, to_sha):
        return self.call("diff", from_sha=from_sha, to_sha=to_sha)

    def recall(self, query, top_k=5):
        return self.call("recall", query=query, top_k=top_k)

    def subagent(self, task, name=None, max_steps=12, read_only=True):
        return self.call("subagent", task=task, name=name, max_steps=max_steps, read_only=read_only)

    def parallel(self, tasks):
        return self.call("parallel", tasks=tasks)

    def view_image(self, path, sha=None):
        return self.call("view_image", path=path, sha=sha)

    def compact(self, summary, title=None):
        return self.call("compact", summary=summary, title=title)

_HARNESS = _HarnessBridge()
_G = {"__name__": "__main__", "harness": _HARNESS}

while True:
    _raw = _ORIG_STDIN.readline()
    if not _raw:
        break
    _raw = _raw.strip()
    if not _raw:
        continue
    try:
        _req = json.loads(_raw)
    except Exception as _e:
        _ORIG_STDOUT.write(_SENTINEL + json.dumps({"ok": False, "output": f"Malformed REPL request: {_e}"}) + "\\n")
        _ORIG_STDOUT.flush()
        continue
    if _req.get("reset"):
        _G.clear()
        _G["__name__"] = "__main__"
        _G["harness"] = _HARNESS
    _code = _req.get("code", "")
    _buf = io.StringIO()
    _ok = True
    try:
        with contextlib.redirect_stdout(_buf), contextlib.redirect_stderr(_buf):
            exec(compile(_code, "<python_repl>", "exec"), _G, _G)
    except SystemExit as _se:
        _buf.write(f"\\n[SystemExit: {_se.code}]\\n")
        _ok = (_se.code in (None, 0))
    except BaseException:
        _ok = False
        _buf.write(traceback.format_exc())
    _out = _buf.getvalue()
    _ORIG_STDOUT.write(_SENTINEL + json.dumps({"ok": _ok, "output": _out}) + "\\n")
    _ORIG_STDOUT.flush()
`;

/**
 * Layer 2 optional persistent Python REPL tool.
 * Keeps heavy imports (PyTorch, NumPy, SciPy, Stan) and variables resident across turns
 * while remaining zero-dependency and automatically restarting on crash or timeout.
 *
 * When `rpcHandlers` are provided (e.g. via `createGitReplBindings`), Python code can
 * invoke Git-native RLM primitives (`harness.log`, `harness.read_file`, `harness.subagent`,
 * `harness.parallel`) synchronously over the existing stdin/stdout pipe.
 */
export function createPythonReplTool(options: PythonReplToolOptions = {}): PythonReplToolHandle {
  const pythonBin = options.pythonBin ?? "python3";
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
  const sentinel = `__GIT_HARNESS_REPL_${crypto.randomBytes(8).toString("hex")}__`;
  const rpcSentinel = `__GIT_HARNESS_RPC_${crypto.randomBytes(8).toString("hex")}__`;
  const rpcHandlers = options.rpcHandlers ?? {};

  let child: ChildProcessWithoutNullStreams | null = null;
  let stdoutBuffer = "";
  let pendingResolve: ((res: { ok: boolean; output: string }) => void) | null = null;
  let pendingReject: ((err: Error) => void) | null = null;
  let activeCtx: PythonReplRpcContext | null = null;
  let pendingImages: ImageAttachment[] = [];
  let pendingResetNotice: string | null = null;

  function killWorker(reason?: string): void {
    const proc = child;
    child = null;
    stdoutBuffer = "";
    activeCtx = null;
    pendingImages = [];
    if (proc && !proc.killed) {
      try {
        proc.kill("SIGKILL");
      } catch {
        // Ignore kill races
      }
    }
    if (pendingReject && reason) {
      const rej = pendingReject;
      pendingResolve = null;
      pendingReject = null;
      rej(new Error(reason));
    }
  }

  function handleRpcRequest(
    proc: ChildProcessWithoutNullStreams,
    req: { id: number; method: string; params?: Record<string, unknown> },
  ): void {
    const handler = rpcHandlers[req.method];
    const ctx = activeCtx;
    const sendReply = (payload: Record<string, unknown>) => {
      if (child !== proc || proc.killed || proc.exitCode !== null) return;
      try {
        proc.stdin.write(`${JSON.stringify(payload)}\n`);
      } catch {
        // Worker already exited
      }
    };

    if (!handler) {
      sendReply({
        id: req.id,
        ok: false,
        error: `RPC method '${req.method}' is not enabled on this python_repl instance.`,
      });
      return;
    }
    if (!ctx) {
      sendReply({
        id: req.id,
        ok: false,
        error: "No active ToolExecutionContext for RPC call.",
      });
      return;
    }

    Promise.resolve()
      .then(() => handler(req.params ?? {}, ctx))
      .then((result) => sendReply({ id: req.id, ok: true, result }))
      .catch((err) =>
        sendReply({
          id: req.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }),
      );
  }

  function ensureWorker(cwd: string): ChildProcessWithoutNullStreams {
    if (child && !child.killed && child.exitCode === null) {
      return child;
    }
    const proc = spawn(pythonBin, ["-u", "-c", PYTHON_DRIVER, sentinel, rpcSentinel], {
      cwd: options.cwd ?? cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PYTHONUNBUFFERED: "1" },
    });
    stdoutBuffer = "";

    proc.stdout.setEncoding("utf8");
    proc.stdout.on("data", (chunk: string) => {
      stdoutBuffer += chunk;
      let nl = stdoutBuffer.indexOf("\n");
      while (nl !== -1) {
        const line = stdoutBuffer.slice(0, nl);
        stdoutBuffer = stdoutBuffer.slice(nl + 1);

        const rpcIdx = line.indexOf(rpcSentinel);
        if (rpcIdx !== -1) {
          const payload = line.slice(rpcIdx + rpcSentinel.length);
          try {
            const req = JSON.parse(payload) as {
              id: number;
              method: string;
              params?: Record<string, unknown>;
            };
            handleRpcRequest(proc, req);
          } catch {
            // Ignore malformed RPC frame
          }
          nl = stdoutBuffer.indexOf("\n");
          continue;
        }

        const idx = line.indexOf(sentinel);
        if (idx !== -1 && pendingResolve) {
          const payload = line.slice(idx + sentinel.length);
          const resFn = pendingResolve;
          pendingResolve = null;
          pendingReject = null;
          activeCtx = null;
          try {
            const parsed = JSON.parse(payload) as { ok: boolean; output: string };
            resFn(parsed);
          } catch (err) {
            resFn({ ok: false, output: `Failed to parse REPL response: ${(err as Error).message}` });
          }
        }
        nl = stdoutBuffer.indexOf("\n");
      }
    });

    proc.on("exit", (code, signal) => {
      if (child !== proc) return;
      child = null;
      activeCtx = null;
      if (pendingReject) {
        const rej = pendingReject;
        pendingResolve = null;
        pendingReject = null;
        rej(new Error(`Python REPL exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`));
      }
    });

    proc.on("error", (err) => {
      if (child !== proc) return;
      child = null;
      activeCtx = null;
      if (pendingReject) {
        const rej = pendingReject;
        pendingResolve = null;
        pendingReject = null;
        rej(err);
      }
    });

    child = proc;
    return proc;
  }

  const baseDesc =
    "Execute Python code in a persistent stateful interpreter (imports and variables persist across calls; faster than stateless bash for iterative data/ML/scientific work).";
  const description = options.extraDescription ? `${baseDesc} ${options.extraDescription}` : baseDesc;

  const tool: Tool = {
    schema: {
      name: "python_repl",
      description,
      parameters: {
        type: "object",
        properties: {
          code: { type: "string", description: "Python code to execute in the persistent namespace." },
          reset: { type: "boolean", description: "Optional: clear all variables before running." },
          timeoutMs: { type: "number", description: "Optional execution timeout in ms (default 60000)." },
        },
        required: ["code"],
      },
    },
    readOnly: false,
    parallelSafe: false,
    async execute(args, ctx): Promise<ToolResult> {
      if (typeof args.code !== "string") {
        return { output: "python_repl requires a string 'code' argument.", isError: true };
      }
      const reset = Boolean(args.reset);
      const timeoutMs =
        typeof args.timeoutMs === "number" && args.timeoutMs > 0
          ? Math.floor(args.timeoutMs)
          : defaultTimeoutMs;

      let proc: ChildProcessWithoutNullStreams;
      try {
        proc = ensureWorker(ctx.workspaceRoot);
      } catch (err) {
        return { output: `Failed to start python_repl: ${(err as Error).message}`, isError: true };
      }

      try {
        pendingImages = [];
        activeCtx = {
          ...ctx,
          attachImage(img: ImageAttachment) {
            if (pendingImages.length < 4) {
              pendingImages.push(img);
            }
          },
        };
        const result = await new Promise<{ ok: boolean; output: string }>((resolve, reject) => {
          pendingResolve = resolve;
          pendingReject = reject;

          const timer = setTimeout(() => {
            killWorker(`python_repl timed out after ${timeoutMs}ms (interpreter restarted on next call)`);
          }, timeoutMs);

          const onAbort = () => {
            clearTimeout(timer);
            killWorker("python_repl aborted by signal");
          };
          if (ctx.signal) {
            if (ctx.signal.aborted) {
              onAbort();
              return;
            }
            ctx.signal.addEventListener("abort", onAbort, { once: true });
          }

          const origResolve = pendingResolve;
          const origReject = pendingReject;
          pendingResolve = (val) => {
            clearTimeout(timer);
            ctx.signal?.removeEventListener("abort", onAbort);
            origResolve(val);
          };
          pendingReject = (err) => {
            clearTimeout(timer);
            ctx.signal?.removeEventListener("abort", onAbort);
            origReject(err);
          };

          proc.stdin.write(`${JSON.stringify({ code: args.code, reset })}\n`);
        });

        const baseOutput = result.output || (result.ok ? "(no output)" : "(error with no output)");
        const notice = pendingResetNotice;
        pendingResetNotice = null;
        const attached = pendingImages.length > 0 ? [...pendingImages] : undefined;
        pendingImages = [];
        return {
          output: notice ? `${notice}\n${baseOutput}` : baseOutput,
          isError: !result.ok,
          ...(attached ? { images: attached } : {}),
        };
      } catch (err) {
        return { output: (err as Error).message, isError: true };
      }
    },
  };

  function reset(notice?: string): void {
    const wasRunning = child !== null;
    killWorker();
    if (wasRunning && notice) {
      pendingResetNotice = notice;
    }
  }

  const unsubscribeRewind = options.onRewind
    ? options.onRewind((event) => {
        reset(`[python_repl reset after session rewind to ${event.toSha.slice(0, 8)}; previous in-memory variables cleared]`);
      })
    : null;

  return {
    tool,
    reset,
    close() {
      unsubscribeRewind?.();
      killWorker();
    },
  };
}
