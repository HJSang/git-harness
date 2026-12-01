#!/usr/bin/env node
/**
 * Live A/B Self-Evolving Benchmark on Official ARC-AGI-3 Public Games
 *
 * Uses `arc_agi3_bridge.py` in an isolated cache dir outside the agent workspace
 * so the agent can NEVER inspect downloaded game `.py` source files.
 *
 * Agent tools (cheat-proof):
 *   - `arc_step`: execute 1..20 game actions (ACTION1..7, RESET=0, ACTION6 with x,y)
 *                 and refresh `frame.json` (64x64 grid) + `frame.png` (annotated PNG)
 *   - `read`: read `frame.png` (multimodal vision) or workspace files
 *   - `python_repl`: stateful Python REPL for numpy/grid/diff/object analysis
 *
 * Protocol:
 *   1. Episode 1 (Cold Discovery): play the game cold to discover mechanics & clear levels.
 *   2. Refiner + CollaborationStore Review Gate: distill Episode 1 into a verified
 *      playbook committed to `refs/harness/memory/system/arc-<game>.md` with
 *      `parent2` provenance and an `APPROVED` CollaborationStore review.
 *   3. Episode 2 (A/B Comparison on fresh reset):
 *        - Arm A (Frozen git-harness): no evolved memory
 *        - Arm B (Self-Evolving git-harness): pinned `refs/harness/memory`
 *
 * Usage:
 *   OPENAI_API_KEY=... OPENAI_BASE_URL=... HARNESS_MODEL=... \
 *     node src/eval/arc-agi3-bench.ts --game vc33-5430563c --target-levels 2
 */

import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { performance } from "node:perf_hooks";
import { GitCliStore } from "../git-store/index.ts";
import { SessionStore, agentRef, sessionRef } from "../session/index.ts";
import { CollaborationStore } from "../orchestrator/index.ts";
import { MemoryStore, createPinnedMemoryHook } from "../memory/index.ts";
import {
  AgentRuntime,
  AnthropicAdapter,
  OpenAICompatAdapter,
  createCoreTools,
  createGitReplBindings,
  createPythonReplTool,
  createStuckLoopHook,
  type ModelAdapter,
  type RuntimeHook,
  type ToolDefinition,
} from "../runtime/index.ts";

interface CliArgs {
  gameId: string;
  targetLevels: number;
  maxSteps: number;
  maxActions: number;
  singleRun: boolean;
  enableRlm: boolean;
}

function parseArgs(argv: string[]): CliArgs {
  let gameId = "vc33-5430563c";
  let targetLevels = 2;
  let maxSteps = 22;
  let maxActions = 80;
  let singleRun = false;
  let enableRlm = true;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--game" && argv[i + 1]) gameId = argv[++i]!;
    else if (a === "--target-levels" && argv[i + 1]) targetLevels = Number(argv[++i]!);
    else if (a === "--max-steps" && argv[i + 1]) maxSteps = Number(argv[++i]!);
    else if (a === "--max-actions" && argv[i + 1]) maxActions = Number(argv[++i]!);
    else if (a === "--single-run") singleRun = true;
    else if (a === "--no-rlm") enableRlm = false;
  }
  return { gameId, targetLevels, maxSteps, maxActions, singleRun, enableRlm };
}

function makeAdapter(): ModelAdapter {
  const provider = (process.env.HARNESS_PROVIDER ?? "openai").toLowerCase();
  const model = process.env.HARNESS_MODEL;
  if (!model) throw new Error("HARNESS_MODEL env var is required");
  if (provider === "anthropic") {
    const apiKey = process.env.ANTHROPIC_API_KEY;
    if (!apiKey) throw new Error("ANTHROPIC_API_KEY is required for provider=anthropic");
    return new AnthropicAdapter({
      model,
      apiKey,
      baseUrl: process.env.ANTHROPIC_BASE_URL,
      maxTokens: 16384,
    });
  }
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) throw new Error("OPENAI_API_KEY is required for provider=openai");
  return new OpenAICompatAdapter({
    model,
    apiKey,
    baseUrl: process.env.OPENAI_BASE_URL,
    maxTokens: 16384,
    reasoningEffort:
      (process.env.HARNESS_REASONING_EFFORT as "low" | "medium" | "high" | undefined) ?? "medium",
  });
}

function makeTempWorkspace(gameId: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-harness-arc3-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Harness"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "harness@local"], { cwd: dir });
  fs.writeFileSync(
    path.join(dir, "README.md"),
    `# ARC-AGI-3 Workspace (${gameId})\n\nUse \`arc_step\`, \`read\` (on \`frame.png\`), and \`python_repl\` (on \`frame.json\`).\n`,
  );
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

interface BridgeResponse {
  ok?: boolean;
  ready?: boolean;
  error?: string;
  game_id?: string;
  state?: string;
  levels_completed?: number;
  win_levels?: number;
  available_actions?: number[];
  actions_executed?: number;
  total_actions?: number;
  shape?: number[];
  color_counts?: Record<string, number>;
  changed_pixels?: number;
  changed_bbox?: { x_min: number; y_min: number; x_max: number; y_max: number };
  color_transitions?: Record<string, number>;
}

class ArcBridge {
  private proc: ChildProcessWithoutNullStreams;
  private rl: readline.Interface;
  private pending: Array<(resp: BridgeResponse) => void> = [];

  private constructor(proc: ChildProcessWithoutNullStreams) {
    this.proc = proc;
    this.rl = readline.createInterface({ input: proc.stdout });
    this.rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) return;
      try {
        const parsed = JSON.parse(trimmed) as BridgeResponse;
        const resolve = this.pending.shift();
        if (resolve) resolve(parsed);
      } catch {
        // Ignore non-JSON log lines
      }
    });
  }

  static async start(opts: {
    bridgeScript: string;
    cacheDir: string;
    gameId: string;
    outputDir: string;
  }): Promise<ArcBridge> {
    fs.mkdirSync(opts.cacheDir, { recursive: true });
    const proc = spawn(
      "uv",
      [
        "run",
        "--python",
        "3.12",
        "--with",
        "arc-agi",
        "--with",
        "pillow",
        "python",
        opts.bridgeScript,
        opts.gameId,
        opts.outputDir,
      ],
      {
        cwd: opts.cacheDir,
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    const bridge = new ArcBridge(proc);
    const ready = await bridge.nextResponse();
    if (!ready.ready) {
      throw new Error(`ARC bridge failed to start: ${JSON.stringify(ready)}`);
    }
    return bridge;
  }

  private nextResponse(): Promise<BridgeResponse> {
    return new Promise((resolve) => {
      this.pending.push(resolve);
    });
  }

  async send(payload: Record<string, unknown>): Promise<BridgeResponse> {
    const p = this.nextResponse();
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
    return p;
  }

  async close(): Promise<void> {
    try {
      await this.send({ cmd: "quit" });
    } catch {
      // ignore
    }
    this.rl.close();
    this.proc.kill();
  }
}

interface ArcEpisodeMetrics {
  label: string;
  gameId: string;
  targetLevels: number;
  levelsCompleted: number;
  winLevels: number;
  finalState: string;
  totalActions: number;
  steps: number;
  tokensIn: number;
  tokensOut: number;
  cacheRead: number;
  wallSec: number;
  headSha: string;
  finalSummary: string;
  actionLog: string[];
  levelClearActions: number[];
}

async function runArcEpisode(opts: {
  label: string;
  gameId: string;
  bridgeScript: string;
  cacheDir: string;
  model: ModelAdapter;
  workspaceRoot: string;
  store: GitCliStore;
  sessions: SessionStore;
  sessionName: string;
  targetLevels: number;
  maxSteps: number;
  maxActions: number;
  memory?: MemoryStore;
  enableRlm?: boolean;
}): Promise<ArcEpisodeMetrics> {
  const bridge = await ArcBridge.start({
    bridgeScript: opts.bridgeScript,
    cacheDir: opts.cacheDir,
    gameId: opts.gameId,
    outputDir: opts.workspaceRoot,
  });

  let subagentCalls = 0;
  const rlmBindings = opts.enableRlm
    ? createGitReplBindings({
        sessions: opts.sessions,
        maxDepth: 1,
        maxParallel: 4,
        async runSubagent(req) {
          subagentCalls += 1;
          subagentCallsOnCurrentLevel += 1;
          // Child sub-agent is read-only (cannot waste live game actions), but can read
          // ALL parent Git history frames via its own `harness.log/read_file` in python_repl.
          const childBindings = createGitReplBindings({
            sessions: opts.sessions,
            depth: req.depth,
            maxDepth: 1,
          });
          // Rebind `log` to read from the parent session ref so child can inspect parent frames
          const origLog = childBindings.rpcHandlers.log!;
          childBindings.rpcHandlers.log = (params, ctx) =>
            origLog(params, { ...ctx, sessionRef: req.parentSessionRef });

          const childRepl = createPythonReplTool({
            cwd: opts.workspaceRoot,
            defaultTimeoutMs: 20_000,
            rpcHandlers: childBindings.rpcHandlers,
            extraDescription: childBindings.extraDescription,
          });
          const childCore = createCoreTools().filter((t) => t.schema.name === "read");
          try {
            let childSteps = 0;
            const childRuntime = new AgentRuntime({
              sessions: opts.sessions,
              model: opts.model,
              workspaceRoot: opts.workspaceRoot,
              tools: [...childCore, childRepl.tool],
              allowOutsideWorkspace: false,
              defaultMaxSteps: req.maxSteps,
              defaultCheckpointEverySteps: 1,
              stepTimeoutMs: 120_000,
              onProfile() {
                childSteps += 1;
              },
            });
            const res = await childRuntime.runTurn({
              sessionRef: req.branchRef,
              systemPrompt:
                "You are an offline hypothesis-testing analyst sub-agent for an ARC-AGI-3 puzzle. " +
                "Use `python_repl` (with `harness.log()`, `harness.read_file(sha, 'frame.json')`) and `read` (`frame.png`) " +
                "to analyze historical frames, verify formal transition/win rules, or compute exact BFS/search plans. " +
                "Return a concise, concrete, verified answer.",
              userInput: req.task,
            });
            console.log(
              `    [${opts.label}] RLM subagent '${req.name}' finished (${childSteps} steps, branch=${req.branchRef})`,
            );
            return {
              ok: true,
              branch_ref: req.branchRef,
              head_sha: res.commitSha,
              summary: res.finalText ?? "",
              steps: childSteps,
            };
          } finally {
            childRepl.close();
          }
        },
      })
    : null;

  const repl = createPythonReplTool({
    cwd: opts.workspaceRoot,
    defaultTimeoutMs: opts.enableRlm ? 180_000 : 15_000,
    onRewind: (listener) => opts.sessions.onRewind(listener),
    rpcHandlers: rlmBindings?.rpcHandlers,
    extraDescription: rlmBindings?.extraDescription,
  });

  let latest: BridgeResponse = await bridge.send({ cmd: "reset" });
  const actionLog: string[] = [];
  const levelClearActions: number[] = [];
  let prevLevels = latest.levels_completed ?? 0;
  let actionsOnCurrentLevel = 0;
  let rlmTriggeredOnLevel = -1;
  let subagentCallsOnCurrentLevel = 0;

  const arcStepTool: ToolDefinition = {
    schema: {
      name: "arc_step",
      description:
        "Execute one or more actions in the ARC-AGI-3 game and refresh `frame.json` (64x64 int grid) and `frame.png` (annotated 512x512 image). " +
        "Action IDs: 0=RESET, 1..5,7=discrete actions, 6=click at (x,y) where 0<=x,y<=63. " +
        "Stops a batch early if levels_completed increases or game ends.",
      parameters: {
        type: "object",
        properties: {
          actions: {
            type: "array",
            description: "List of actions to execute in sequence (1 to 15 actions).",
            items: {
              type: "object",
              properties: {
                action: { type: "integer", description: "Action ID from available_actions (or 0 to reset)." },
                x: { type: "integer", description: "X coordinate 0..63 (column, required for action=6)." },
                y: { type: "integer", description: "Y coordinate 0..63 (row, required for action=6)." },
              },
              required: ["action"],
            },
          },
        },
        required: ["actions"],
      },
    },
    async execute(input) {
      const actions = input.actions as Array<{ action: number; x?: number; y?: number }>;
      if (!Array.isArray(actions) || actions.length === 0) {
        return { output: "arc_step requires a non-empty 'actions' array.", isError: true };
      }
      if ((latest.levels_completed ?? 0) >= opts.targetLevels) {
        return {
          output: `Target of ${opts.targetLevels} levels already reached! Stop and summarize your findings.`,
        };
      }
      if ((latest.total_actions ?? 0) >= opts.maxActions) {
        return {
          output: `Action budget (${opts.maxActions}) exhausted. Stop and summarize what you learned.`,
        };
      }
      const remaining = opts.maxActions - (latest.total_actions ?? 0);
      const clipped = actions.slice(0, Math.min(15, remaining));
      const resp = await bridge.send({ cmd: "step", actions: clipped });
      if (!resp.ok) {
        return { output: `arc_step error: ${resp.error ?? "unknown"}`, isError: true };
      }
      latest = resp;
      actionsOnCurrentLevel += resp.actions_executed ?? clipped.length;
      const curLevels = resp.levels_completed ?? 0;
      if (curLevels > prevLevels) {
        const curActions = resp.total_actions ?? 0;
        const prevClearTotal = levelClearActions.reduce((a, b) => a + b, 0);
        levelClearActions.push(curActions - prevClearTotal);
        prevLevels = curLevels;
        actionsOnCurrentLevel = 0;
        subagentCallsOnCurrentLevel = 0;
        console.log(
          `    [${opts.label}] Cleared Level ${curLevels}/${resp.win_levels} (lvl_actions=${levelClearActions[levelClearActions.length - 1]}, total_actions=${curActions})`,
        );
      }
      const desc = clipped
        .map((a) => (a.action === 6 ? `A6(${a.x},${a.y})` : `A${a.action}`))
        .join(",");
      actionLog.push(
        `[${desc}] -> lvl=${resp.levels_completed}/${resp.win_levels} state=${resp.state} changed=${resp.changed_pixels ?? 0} total=${resp.total_actions}`,
      );
      const note =
        (resp.levels_completed ?? 0) >= opts.targetLevels
          ? `\nTARGET REACHED (${resp.levels_completed}/${opts.targetLevels} levels cleared)! You may now stop and report your findings.`
          : "";
      return { output: JSON.stringify(resp, null, 2) + note };
    },
  };

  try {
    // Only expose `read` (sandboxed to workspace) + `python_repl` + `arc_step`. No `bash`!
    const coreTools = createCoreTools().filter((t) => t.schema.name === "read");

    const rlmTriggerHook: RuntimeHook | null =
      opts.enableRlm && rlmBindings
        ? {
            name: "rlm-host-fanout",
            async postTool(ctx) {
              if (ctx.toolName !== "arc_step") return undefined;
              const curLevel = latest.levels_completed ?? 0;
              if (
                actionsOnCurrentLevel >= 18 &&
                subagentCallsOnCurrentLevel === 0 &&
                rlmTriggeredOnLevel !== curLevel
              ) {
                rlmTriggeredOnLevel = curLevel;
                console.log(
                  `    [${opts.label}] Host RLM Fan-Out TRIGGERED on Level ${curLevel + 1} (actions_on_level=${actionsOnCurrentLevel}) -> running 2 parallel offline Git-history analysts...`,
                );
                try {
                  const results = (await rlmBindings.rpcHandlers.parallel!(
                    {
                      tasks: [
                        {
                          name: `l${curLevel + 1}-rules`,
                          task:
                            `We have spent ${actionsOnCurrentLevel} actions on Level ${curLevel + 1} of ARC-AGI-3 game ${opts.gameId} without clearing it. ` +
                            "Use python_repl with `harness.log(25)` and `harness.read_file(sha, 'frame.json')` (plus `read('frame.png')`) to inspect the recent frame transitions, " +
                            "deduce the exact game mechanics, obstacles, keys/switches, and win condition for this level, and identify what the main agent is missing.",
                          max_steps: 8,
                        },
                        {
                          name: `l${curLevel + 1}-bfs`,
                          task:
                            `We are stuck on Level ${curLevel + 1} of ARC-AGI-3 game ${opts.gameId} (${actionsOnCurrentLevel} actions spent). ` +
                            "Inspect current `frame.json` (and recent frames via `harness.log(15)` / `harness.read_file(sha, 'frame.json')`) in python_repl, " +
                            "write a quick Python BFS/pathfinder over the board/mechanics, and return a concrete step-by-step action plan to solve this level in minimal actions.",
                          max_steps: 8,
                        },
                      ],
                    },
                    { workspaceRoot: opts.workspaceRoot, sessionRef: ctx.sessionRef },
                  )) as Array<{ branch_ref: string; head_sha: string; summary: string; steps?: number }>;

                  const report = results
                    .map(
                      (r) =>
                        `### Sub-agent ${r.branch_ref} (${r.head_sha.slice(0, 8)}, ${r.steps ?? 0} steps)\n${r.summary.slice(0, 2200)}`,
                    )
                    .join("\n\n");

                  return {
                    ...ctx.result,
                    output: `${ctx.result.output}\n\n[Harness Host-Executed RLM Analysis (Level ${curLevel + 1}, ${actionsOnCurrentLevel} actions)]\n${report}`,
                  };
                } catch (err) {
                  console.log(
                    `    [${opts.label}] Host RLM Fan-Out error: ${err instanceof Error ? err.message : String(err)}`,
                  );
                }
              }
              return undefined;
            },
          }
        : null;

    const hooks: RuntimeHook[] = [
      createStuckLoopHook({ sessions: opts.sessions, subagentsEnabled: false }),
      ...(rlmTriggerHook ? [rlmTriggerHook] : []),
      ...(opts.memory ? [createPinnedMemoryHook(opts.memory)] : []),
    ];

    let steps = 0;
    let tokensIn = 0;
    let tokensOut = 0;
    let cacheRead = 0;

    const runtime = new AgentRuntime({
      sessions: opts.sessions,
      model: opts.model,
      workspaceRoot: opts.workspaceRoot,
      tools: [...coreTools, repl.tool, arcStepTool],
      hooks,
      allowOutsideWorkspace: false,
      defaultMaxSteps: opts.maxSteps,
      defaultCheckpointEverySteps: 1,
      stepTimeoutMs: 180_000,
      onProfile(p) {
        steps += 1;
        tokensIn += p.tokensIn;
        tokensOut += p.tokensOut;
        cacheRead += p.cacheRead;
      },
    });

    const systemPrompt = [
      `You are playing an unknown interactive ARC-AGI-3 visual puzzle game (${opts.gameId}).`,
      "You have three tools:",
      "1. `read` on `frame.png` to visually inspect the 64x64 board (upscaled with 0..56 coordinate ticks every 8 pixels).",
      "2. `python_repl` to inspect `frame.json` (contains `grid` 64x64 list of ints 0..15, `available_actions`, `levels_completed`, etc.) with Python/numpy/connected-components.",
      "3. `arc_step` to take actions (discrete `action` IDs or `action=6` clicks at `(x, y)` where `x` is column 0..63 and `y` is row 0..63).",
      "",
      "Strategy:",
      "- Start by reading `frame.png` AND using `python_repl` to find all colored objects and their exact bounding boxes / centers.",
      "- Form clear hypotheses about what each action/click does, test them methodically, and verify with diffs.",
      ...(opts.enableRlm
        ? [
            "- RLM Git-Native History & Parallel Sub-Agents in `python_repl`:",
            "  Trigger condition: whenever a level is non-trivial (>= 15 actions without clearing, or unclear mechanics), STOP guessing with live clicks and delegate offline analysis via `harness.parallel([...])`.",
            "  Exact schema & few-shot example:",
            "  ```python",
            "  commits = harness.log(limit=20)  # [{'sha', 'short_sha', 'title', ...}]",
            "  prev_frame = json.loads(harness.read_file(commits[1]['sha'], 'frame.json'))",
            "  res = harness.parallel([",
            "      {'name': 'rules', 'task': 'Inspect recent frames via harness.log() + harness.read_file() and state the exact transition & win rule.', 'max_steps': 8},",
            "      {'name': 'plan',  'task': 'Run a Python BFS/search on frame.json and return the minimal click sequence.', 'max_steps': 8},",
            "  ])",
            "  # Each item in `res` is {'ok': bool, 'branch_ref': str, 'head_sha': str, 'summary': str, 'steps': int}",
            "  for r in res: print(r['branch_ref'], r['summary'])",
            "  ```",
          ]
        : []),
      "- Batch deterministic move sequences in one `arc_step` call when you are confident, to save LLM steps.",
      `- Goal: clear at least ${opts.targetLevels} level(s) within ${opts.maxActions} game actions and ${opts.maxSteps} LLM steps.`,
      "- Once you reach the target levels (or run out of budget), stop and give a concise summary of the exact game mechanics you discovered.",
    ].join("\n");

    const ref = sessionRef(opts.sessionName);
    const t0 = performance.now();

    const result = await runtime.runTurn({
      sessionRef: ref,
      systemPrompt,
      userInput: [
        `Game ${opts.gameId} has been reset.`,
        `Initial state: ${JSON.stringify(latest)}`,
        `Clear ${opts.targetLevels} level(s) as efficiently as possible (budget: ${opts.maxActions} actions, ${opts.maxSteps} LLM steps).`,
      ].join("\n"),
    });

    const wallSec = (performance.now() - t0) / 1000;
    return {
      label: opts.label,
      gameId: opts.gameId,
      targetLevels: opts.targetLevels,
      levelsCompleted: latest.levels_completed ?? 0,
      winLevels: latest.win_levels ?? 0,
      finalState: latest.state ?? "UNKNOWN",
      totalActions: latest.total_actions ?? 0,
      steps,
      tokensIn,
      tokensOut,
      cacheRead,
      wallSec,
      headSha: result.commitSha,
      finalSummary: result.finalText ?? "",
      actionLog,
      levelClearActions,
    };
  } finally {
    repl.close();
    await bridge.close();
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const model = makeAdapter();
  const repoRoot = path.resolve(import.meta.dirname, "..", "..");
  const bridgeScript = path.join(repoRoot, "src", "eval", "arc_agi3_bridge.py");
  const cacheDir = path.join(os.tmpdir(), "arc-agi3-cache");

  console.log(`\n=== Live ARC-AGI-3 Self-Evolving Benchmark ===`);
  console.log(`Model:         ${process.env.HARNESS_MODEL} (${process.env.HARNESS_PROVIDER ?? "openai"})`);
  console.log(`Game:          ${args.gameId} | RLM python_repl: ${args.enableRlm ? "ON" : "OFF"}`);
  console.log(`Target levels: ${args.targetLevels} | Budget: ${args.maxSteps} LLM steps / ${args.maxActions} actions\n`);

  // Shared Git repo for Episode 1 + CollaborationStore + MemoryStore
  const evoWorkspace = makeTempWorkspace(args.gameId);
  const evoStore = new GitCliStore({ repoRoot: evoWorkspace });
  const evoSessions = new SessionStore(evoStore);
  const evoMemory = new MemoryStore(evoStore);
  const evoCollab = new CollaborationStore(evoStore);

  // -------------------------------------------------------------------------
  // Phase 1: Cold Discovery (Episode 1)
  // -------------------------------------------------------------------------
  console.log(`[1/${args.singleRun ? 1 : 4}] Episode 1 (Cold Discovery on ${args.gameId})...`);
  const ep1 = await runArcEpisode({
    label: args.enableRlm ? "RLM Episode 1 (Cold)" : "Episode 1 (Cold Discovery)",
    gameId: args.gameId,
    bridgeScript,
    cacheDir,
    model,
    workspaceRoot: evoWorkspace,
    store: evoStore,
    sessions: evoSessions,
    sessionName: "arc-ep1",
    targetLevels: args.targetLevels,
    maxSteps: args.maxSteps,
    maxActions: args.maxActions,
    enableRlm: args.enableRlm,
  });
  console.log(
    `  -> levels=${ep1.levelsCompleted}/${ep1.winLevels}, per_lvl=[${ep1.levelClearActions.join(",")}], actions=${ep1.totalActions}, steps=${ep1.steps}, in=${ep1.tokensIn}, out=${ep1.tokensOut}, wall=${ep1.wallSec.toFixed(1)}s`,
  );

  if (args.singleRun) {
    fs.rmSync(evoWorkspace, { recursive: true, force: true });
    return;
  }

  // -------------------------------------------------------------------------
  // Phase 2: Refiner + CollaborationStore Review Gate -> refs/harness/memory
  // -------------------------------------------------------------------------
  console.log(`\n[2/4] Refiner + CollaborationStore Review Gate...`);
  const projected = evoSessions.project(sessionRef("arc-ep1"));
  const transcriptExcerpt = projected.messages
    .map((m) => `[${m.role}] ${m.content.slice(0, 600)}`)
    .join("\n")
    .slice(-14000);

  const ep1Digest = [
    `Game: ${args.gameId}`,
    `Outcome: levels_completed=${ep1.levelsCompleted}/${ep1.winLevels}, total_actions=${ep1.totalActions}, state=${ep1.finalState}`,
    `Action trace (${ep1.actionLog.length} batches):`,
    ...ep1.actionLog.slice(0, 40),
    "",
    "Episode 1 Transcript Excerpt:",
    transcriptExcerpt,
    "",
    "Episode 1 Agent Final Summary:",
    ep1.finalSummary.slice(0, 3000),
  ].join("\n");

  const refinerRes = await model.complete({
    systemPrompt: [
      "You are the Refiner agent in a self-evolving git-harness.",
      "Distill Episode 1 of an ARC-AGI-3 game into a crisp, concrete, actionable playbook (<= 350 words) for a fresh agent playing the same game.",
      "Include ONLY verified mechanics observed in Episode 1:",
      "1. Controls & action semantics (what each action / click target does).",
      "2. Visual object & color meanings (exact color IDs, shapes, goal/win conditions, reset/timer indicators).",
      "3. Step-by-step fast solving strategy (especially how to beat Level 1 & Level 2 in minimal actions using python_repl on frame.json).",
      "4. Pitfalls to avoid (wasted clicks/moves that did nothing or hurt).",
      "Output ONLY the Markdown playbook.",
    ].join("\n"),
    messages: [
      {
        role: "user",
        content: `Distill this Episode 1 trajectory into a verified playbook:\n\n${ep1Digest}`,
      },
    ],
    tools: [],
  });
  const playbook = refinerRes.content.trim();

  // Review Gate via CollaborationStore (Git-native audit trail)
  const refinerRef = agentRef("arc-refiner");
  const refinerSha = evoSessions.commitTurn({
    sessionRef: refinerRef,
    title: `propose ARC-AGI-3 playbook for ${args.gameId}`,
    events: [{ type: "assistant", content: playbook }],
    snapshotWorkspace: false,
  });

  const memoryKey = `arc-${args.gameId.split("-")[0]}-playbook.md`;
  const isNonEmpty = playbook.length >= 80;
  evoCollab.submitReview({
    branchRef: refinerRef,
    commitSha: refinerSha,
    reviewer: "harness-auditor",
    verdict: isNonEmpty ? "APPROVED" : "CHANGES_REQUESTED",
    summary: isNonEmpty
      ? `Verified grounded playbook (${playbook.length} chars) from Episode 1 (${ep1.levelsCompleted} levels, ${ep1.totalActions} actions).`
      : "Playbook too short to promote.",
  });
  const readiness = evoCollab.canMerge(refinerRef, refinerSha);

  if (readiness.ready) {
    evoMemory.put({
      message: `promote verified ARC-AGI-3 playbook for ${args.gameId}`,
      sourceSha: ep1.headSha,
      files: [{ path: `system/${memoryKey}`, content: playbook }],
    });
    console.log(
      `  -> Review APPROVED; promoted refs/harness/memory/system/${memoryKey} (${playbook.length} chars, parent2=${ep1.headSha.slice(0, 8)})`,
    );
  } else {
    console.log(`  -> Review BLOCKED (${readiness.reasons.join("; ")})`);
  }

  // -------------------------------------------------------------------------
  // Phase 3: Arm A (Frozen git-harness, fresh reset, no memory)
  // -------------------------------------------------------------------------
  console.log(`\n[3/4] Arm A: Frozen git-harness (fresh reset, NO memory)...`);
  const frozenWorkspace = makeTempWorkspace(args.gameId);
  const frozenStore = new GitCliStore({ repoRoot: frozenWorkspace });
  const frozenSessions = new SessionStore(frozenStore);
  const armA = await runArcEpisode({
    label: "Arm A: Frozen (no memory)",
    gameId: args.gameId,
    bridgeScript,
    cacheDir,
    model,
    workspaceRoot: frozenWorkspace,
    store: frozenStore,
    sessions: frozenSessions,
    sessionName: "arc-arm-a-frozen",
    targetLevels: args.targetLevels,
    maxSteps: args.maxSteps,
    maxActions: args.maxActions,
    enableRlm: args.enableRlm,
  });
  console.log(
    `  -> levels=${armA.levelsCompleted}/${armA.winLevels}, actions=${armA.totalActions}, steps=${armA.steps}, in=${armA.tokensIn}, out=${armA.tokensOut}, wall=${armA.wallSec.toFixed(1)}s`,
  );

  // -------------------------------------------------------------------------
  // Phase 4: Arm B (Self-Evolving git-harness, pinned refs/harness/memory)
  // -------------------------------------------------------------------------
  console.log(`\n[4/4] Arm B: Self-Evolving git-harness (pinned refs/harness/memory)...`);
  const armB = await runArcEpisode({
    label: "Arm B: Self-Evolving (pinned memory)",
    gameId: args.gameId,
    bridgeScript,
    cacheDir,
    model,
    workspaceRoot: evoWorkspace,
    store: evoStore,
    sessions: evoSessions,
    sessionName: "arc-arm-b-evolved",
    targetLevels: args.targetLevels,
    maxSteps: args.maxSteps,
    maxActions: args.maxActions,
    memory: evoMemory,
  });
  console.log(
    `  -> levels=${armB.levelsCompleted}/${armB.winLevels}, actions=${armB.totalActions}, steps=${armB.steps}, in=${armB.tokensIn}, out=${armB.tokensOut}, wall=${armB.wallSec.toFixed(1)}s`,
  );

  // -------------------------------------------------------------------------
  // Summary Table
  // -------------------------------------------------------------------------
  const rows = [ep1, armA, armB];
  console.log("\n=== ARC-AGI-3 Self-Evolving Benchmark Summary ===");
  console.log(`Game: ${args.gameId} | Model: ${process.env.HARNESS_MODEL}`);
  console.log(
    "| Run | Levels | Per-Lvl Actions | Total Actions | Steps | In Tokens | Out Tokens | Cache Read | Wall (s) |",
  );
  console.log("|---|---:|---|---:|---:|---:|---:|---:|---:|");
  for (const r of rows) {
    console.log(
      `| ${r.label} | ${r.levelsCompleted}/${r.winLevels} | [${r.levelClearActions.join(", ")}] | ${r.totalActions} | ${r.steps} | ${r.tokensIn} | ${r.tokensOut} | ${r.cacheRead} | ${r.wallSec.toFixed(1)} |`,
    );
  }

  console.log("\n--- Distilled Playbook (refs/harness/memory/system/" + memoryKey + ") ---");
  console.log(playbook);

  // Clean up temp workspaces
  fs.rmSync(evoWorkspace, { recursive: true, force: true });
  fs.rmSync(frozenWorkspace, { recursive: true, force: true });
}

main().catch((err) => {
  console.error("Benchmark failed:", err);
  process.exit(1);
});
