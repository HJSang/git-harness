import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { SessionStore } from "../session/session-store.ts";
import { agentRef } from "../session/session-store.ts";
import type { RecallIndex } from "../memory/recall-index.ts";
import type { PythonReplRpcHandler } from "./python-repl-tool.ts";

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
const MAX_VIEW_IMAGE_BYTES = 5 * 1024 * 1024;

export interface GitReplSubagentRequest {
  parentSessionRef: string;
  branchRef: string;
  name: string;
  task: string;
  maxSteps: number;
  readOnly: boolean;
  depth: number;
  signal?: AbortSignal;
}

export interface GitReplSubagentResult {
  ok: boolean;
  branch_ref: string;
  head_sha: string;
  summary: string;
  steps?: number;
  error?: string;
}

export interface GitReplBindingsOptions {
  sessions: SessionStore;
  recall?: RecallIndex;
  /**
   * Optional sub-agent runner for `harness.subagent(...)` and `harness.parallel([...])`.
   * Each call is assigned an isolated `refs/harness/agents/<name>` branch ref and
   * enforced against `maxDepth` and `maxParallel`.
   */
  runSubagent?: (req: GitReplSubagentRequest) => Promise<GitReplSubagentResult>;
  /** Current recursion depth (default: `0`). */
  depth?: number;
  /** Maximum recursion depth for nested sub-agent calls (default: `2`). */
  maxDepth?: number;
  /** Maximum concurrent sub-agents in `harness.parallel([...])` (default: `6`). */
  maxParallel?: number;
}

export interface GitReplBindingsHandle {
  rpcHandlers: Record<string, PythonReplRpcHandler>;
  /** Short schema hint to pass as `extraDescription` into `createPythonReplTool`. */
  extraDescription: string;
  /** All sub-agent branches spawned via `harness.subagent()` / `harness.parallel()`. */
  getSpawnedSubagents(): GitReplSubagentResult[];
}

function sanitizeAgentName(raw: unknown, fallbackPrefix = "rlm"): string {
  const base =
    typeof raw === "string" && raw.trim().length > 0
      ? raw
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^-+|-+$/g, "")
          .slice(0, 32)
      : fallbackPrefix;
  const suffix = crypto.randomBytes(3).toString("hex");
  return `${base || fallbackPrefix}-${suffix}`;
}

export const RLM_REPL_ONLY_SYSTEM_PROMPT = [
  "You are an autonomous coding & reasoning agent operating inside a single persistent Python REPL (`python_repl`).",
  "Everything is programmatic: use Python (`subprocess`, `pathlib`, `json`, `numpy`, etc.) to inspect files, run CLI commands, compute diffs, and write/verify solvers inside a single REPL call rather than spending one LLM turn per shell command.",
  "Variables, helper functions, and imports persist across `python_repl` calls. The pre-imported Git-native `harness` module (`harness.log()`, `harness.read_file(sha, path)`, `harness.view_image(path, sha=None)`, `harness.diff()`, `harness.subagent()`, `harness.parallel()`) gives you immutable access to prior workspace snapshots, multimodal image viewing (e.g. `harness.view_image('frame.png')` or plots you render), and parallel offline sub-agents.",
  "Workflow: write small reusable helper functions in Python (e.g. `status()`, `step(...)`, `find_objects(grid)`), call `harness.view_image(...)` whenever visual inspection helps, test hypotheses programmatically, and batch deterministic action sequences in code.",
].join("\n");

/**
 * Create Git-native RLM (Recursive Language Model) host-RPC bindings for `python_repl`.
 *
 * Exposes the pre-imported `harness` object in Python:
 *   - `harness.log(limit=20)` — walk immutable session commits on the current Git ref
 *   - `harness.read_file(sha, path)` — read any historical file snapshot from Git
 *   - `harness.read_events(sha)` — inspect raw turn events at a commit
 *   - `harness.diff(from_sha, to_sha)` — diff workspace files between two commits
 *   - `harness.recall(query, top_k=5)` — cold search via `RecallIndex`
 *   - `harness.subagent(task, name=None, max_steps=12, read_only=True)` — isolated child branch
 *   - `harness.parallel(tasks)` — concurrent fan-out of isolated child branches
 */
export function createGitReplBindings(options: GitReplBindingsOptions): GitReplBindingsHandle {
  const depth = options.depth ?? 0;
  const maxDepth = options.maxDepth ?? 2;
  const maxParallel = options.maxParallel ?? 6;
  const spawned: GitReplSubagentResult[] = [];
  const decoder = new TextDecoder();

  const runOneSubagent = async (
    params: Record<string, unknown>,
    parentSessionRef: string,
    signal?: AbortSignal,
  ): Promise<GitReplSubagentResult> => {
    if (!options.runSubagent) {
      throw new Error("harness.subagent() is not configured on this runtime.");
    }
    if (depth >= maxDepth) {
      throw new Error(`Max subagent recursion depth (${maxDepth}) reached at depth=${depth}.`);
    }
    const task = typeof params.task === "string" ? params.task.trim() : "";
    if (!task) {
      throw new Error("harness.subagent() requires a non-empty 'task' string.");
    }
    const name = sanitizeAgentName(params.name, "rlm");
    const branchRef = agentRef(name);
    const maxSteps =
      typeof params.max_steps === "number" && params.max_steps > 0
        ? Math.min(30, Math.floor(params.max_steps))
        : 12;
    const readOnly = params.read_only !== false;

    const result = await options.runSubagent({
      parentSessionRef,
      branchRef,
      name,
      task,
      maxSteps,
      readOnly,
      depth: depth + 1,
      signal,
    });
    spawned.push(result);
    return result;
  };

  const rpcHandlers: Record<string, PythonReplRpcHandler> = {
    log(params, ctx) {
      const limit =
        typeof params.limit === "number" && params.limit > 0
          ? Math.min(200, Math.floor(params.limit))
          : 20;
      const commits = options.sessions.logFirstParent(ctx.sessionRef, limit);
      return commits.map((c) => ({
        sha: c.sha,
        short_sha: c.sha.slice(0, 8),
        kind: c.kind,
        title: c.title,
        timestamp: c.timestamp,
        event_count: c.events.length,
        parents: c.parents,
      }));
    },

    read_file(params) {
      const sha = typeof params.sha === "string" ? params.sha.trim() : "";
      const relPath = typeof params.path === "string" ? params.path.trim() : "";
      if (!sha || !relPath) {
        throw new Error("harness.read_file(sha, path) requires non-empty 'sha' and 'path'.");
      }
      const bytes =
        options.sessions.readCommitFile(sha, relPath) ??
        (!relPath.startsWith("workspace/")
          ? options.sessions.readCommitFile(sha, `workspace/${relPath}`)
          : null);
      if (!bytes) return null;
      return decoder.decode(bytes);
    },

    read_events(params) {
      const sha = typeof params.sha === "string" ? params.sha.trim() : "";
      if (!sha) {
        throw new Error("harness.read_events(sha) requires a non-empty 'sha'.");
      }
      const fullSha = options.sessions.resolveShortSha(sha);
      const rec = options.sessions.readCommit(fullSha);
      return {
        sha: rec.sha,
        kind: rec.kind,
        title: rec.title,
        parents: rec.parents,
        timestamp: rec.timestamp,
        events: rec.events,
      };
    },

    diff(params) {
      const fromSha = typeof params.from_sha === "string" ? params.from_sha.trim() : "";
      const toSha = typeof params.to_sha === "string" ? params.to_sha.trim() : "";
      if (!fromSha || !toSha) {
        throw new Error("harness.diff(from_sha, to_sha) requires both 'from_sha' and 'to_sha'.");
      }
      return options.sessions.diffCommits(fromSha, toSha);
    },

    recall(params) {
      if (!options.recall) {
        throw new Error("harness.recall() is not enabled (no RecallIndex attached).");
      }
      const query = typeof params.query === "string" ? params.query.trim() : "";
      if (!query) {
        throw new Error("harness.recall(query) requires a non-empty 'query'.");
      }
      const topK =
        typeof params.top_k === "number" && params.top_k > 0
          ? Math.min(20, Math.floor(params.top_k))
          : 5;
      return options.recall.search({ query, topK });
    },

    view_image(params, ctx) {
      const relPath = typeof params.path === "string" ? params.path.trim() : "";
      if (!relPath) {
        throw new Error("harness.view_image(path, sha=None) requires a non-empty 'path'.");
      }
      const ext = path.extname(relPath).toLowerCase();
      const mimeType = IMAGE_MIME_BY_EXT[ext];
      if (!mimeType) {
        throw new Error(
          `harness.view_image unsupported extension '${ext}' (supported: ${Object.keys(IMAGE_MIME_BY_EXT).join(", ")}).`,
        );
      }

      const sha = typeof params.sha === "string" && params.sha.trim().length > 0 ? params.sha.trim() : null;
      let bytes: Uint8Array;
      if (sha) {
        const hit =
          options.sessions.readCommitFile(sha, relPath) ??
          (!relPath.startsWith("workspace/")
            ? options.sessions.readCommitFile(sha, `workspace/${relPath}`)
            : null);
        if (!hit) {
          throw new Error(`Image '${relPath}' not found in commit '${sha}'.`);
        }
        bytes = hit;
      } else {
        const root = path.resolve(ctx.workspaceRoot);
        const resolved = path.resolve(root, relPath);
        if (resolved !== root && !resolved.startsWith(root + path.sep)) {
          throw new Error(`Path '${relPath}' escapes workspace boundary.`);
        }
        if (!fs.existsSync(resolved)) {
          throw new Error(`Image file '${relPath}' does not exist in workspace.`);
        }
        bytes = fs.readFileSync(resolved);
      }

      if (bytes.byteLength > MAX_VIEW_IMAGE_BYTES) {
        throw new Error(
          `Image '${relPath}' is ${bytes.byteLength} bytes (exceeds ${MAX_VIEW_IMAGE_BYTES} byte limit).`,
        );
      }
      ctx.attachImage({
        mimeType,
        data: Buffer.from(bytes).toString("base64"),
      });
      return {
        ok: true,
        path: relPath,
        mime_type: mimeType,
        bytes: bytes.byteLength,
        sha,
      };
    },

    compact(params, ctx) {
      const summary = typeof params.summary === "string" ? params.summary.trim() : "";
      if (!summary) {
        throw new Error("harness.compact(summary, title=None) requires a non-empty 'summary'.");
      }
      const title =
        typeof params.title === "string" && params.title.trim().length > 0
          ? params.title.trim()
          : "model-initiated subtask compaction";
      const anchorSha = options.sessions.compact({
        sessionRef: ctx.sessionRef,
        title,
        summary,
      });
      return { ok: true, anchor_sha: anchorSha, short_sha: anchorSha.slice(0, 8) };
    },

    async subagent(params, ctx) {
      return runOneSubagent(params, ctx.sessionRef, ctx.signal);
    },

    async parallel(params, ctx) {
      const rawTasks = params.tasks;
      if (!Array.isArray(rawTasks) || rawTasks.length === 0) {
        throw new Error("harness.parallel(tasks) requires a non-empty list of task dicts.");
      }
      if (rawTasks.length > maxParallel) {
        throw new Error(
          `harness.parallel() received ${rawTasks.length} tasks, exceeding maxParallel=${maxParallel}.`,
        );
      }
      return Promise.all(
        rawTasks.map((t) =>
          runOneSubagent(
            (typeof t === "object" && t !== null ? t : {}) as Record<string, unknown>,
            ctx.sessionRef,
            ctx.signal,
          ),
        ),
      );
    },
  };

  const parts = [
    "Pre-imported Git-native `harness` module is available:",
    "`harness.log(limit=20)` -> list of `{sha, short_sha, kind, title, event_count}`,",
    "`harness.read_file(sha, path)` -> UTF-8 string or None,",
    "`harness.view_image(path, sha=None)` -> attach a workspace or historical Git image (.png/.jpg/.webp/.gif) directly to this turn for visual inspection,",
    "`harness.read_events(sha)`, `harness.diff(from_sha, to_sha)`.",
  ];
  if (options.recall) parts.push("`harness.recall(query, top_k=5)` -> cold search hits.");
  if (options.runSubagent && depth < maxDepth) {
    parts.push(
      "Offline sub-agents (return `{ok, branch_ref, head_sha, summary, steps}`): " +
        "`harness.subagent(task, name='hyp', max_steps=10)` or " +
        "`res = harness.parallel([{'name': 'hyp1', 'task': '...'}, {'name': 'hyp2', 'task': '...'}]); print([(r['branch_ref'], r['summary']) for r in res])`. " +
        "Trigger: when stuck or facing a complex multi-step problem, call `harness.parallel(...)` to test hypotheses or synthesize a verified solver offline before taking more irreversible actions.",
    );
  }

  return {
    rpcHandlers,
    extraDescription: parts.join(" "),
    getSpawnedSubagents: () => [...spawned],
  };
}
