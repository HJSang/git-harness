import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import crypto from "node:crypto";
import type { Tool, ToolResult } from "./types.ts";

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

_G = {"__name__": "__main__"}
_SENTINEL = sys.argv[1]

for _raw in sys.stdin:
    _raw = _raw.strip()
    if not _raw:
        continue
    try:
        _req = json.loads(_raw)
    except Exception as _e:
        sys.stdout.write(_SENTINEL + json.dumps({"ok": False, "output": f"Malformed REPL request: {_e}"}) + "\\n")
        sys.stdout.flush()
        continue
    if _req.get("reset"):
        _G.clear()
        _G["__name__"] = "__main__"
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
    sys.stdout.write(_SENTINEL + json.dumps({"ok": _ok, "output": _out}) + "\\n")
    sys.stdout.flush()
`;

/**
 * Layer 2 optional persistent Python REPL tool.
 * Keeps heavy imports (PyTorch, NumPy, SciPy, Stan) and variables resident across turns
 * while remaining zero-dependency and automatically restarting on crash or timeout.
 */
export function createPythonReplTool(options: PythonReplToolOptions = {}): PythonReplToolHandle {
  const pythonBin = options.pythonBin ?? "python3";
  const defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
  const sentinel = `__GIT_HARNESS_REPL_${crypto.randomBytes(8).toString("hex")}__`;

  let child: ChildProcessWithoutNullStreams | null = null;
  let stdoutBuffer = "";
  let pendingResolve: ((res: { ok: boolean; output: string }) => void) | null = null;
  let pendingReject: ((err: Error) => void) | null = null;
  let pendingResetNotice: string | null = null;

  function killWorker(reason?: string): void {
    const proc = child;
    child = null;
    stdoutBuffer = "";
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

  function ensureWorker(cwd: string): ChildProcessWithoutNullStreams {
    if (child && !child.killed && child.exitCode === null) {
      return child;
    }
    const proc = spawn(pythonBin, ["-u", "-c", PYTHON_DRIVER, sentinel], {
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
        const idx = line.indexOf(sentinel);
        if (idx !== -1 && pendingResolve) {
          const payload = line.slice(idx + sentinel.length);
          const resFn = pendingResolve;
          pendingResolve = null;
          pendingReject = null;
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

  const tool: Tool = {
    schema: {
      name: "python_repl",
      description:
        "Execute Python code in a persistent stateful interpreter (imports and variables persist across calls; faster than stateless bash for iterative data/ML/scientific work).",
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
        return {
          output: notice ? `${notice}\n${baseOutput}` : baseOutput,
          isError: !result.ok,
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
