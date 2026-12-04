#!/usr/bin/env node
/**
 * Apples-to-Apples Side-by-Side Comparison: Prime Agent vs. git-harness
 * across 2 Models (Kimi K3.1, Claude Opus 5.5) x 2 Experiments:
 *
 *   Exp 1: Alchemy Lockbox (Reset-Free Hidden-Rule Puzzle, Rooms 1..6)
 *   Exp 2: Official ARC-AGI-3 (`vc33-5430563c`, Target Levels 1..4, Baseline [7,18,44,61]=130)
 *
 * Both harnesses receive the EXACT same workspace, CLI interface, prompt, and
 * ground-truth verifier ledger.
 *
 * Usage:
 *   node src/eval/compare-prime-vs-git-harness.ts [--exp 1|2|all] [--model kimi|opus|all]
 */

import { execFileSync, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { performance } from "node:perf_hooks";
import { GitCliStore } from "../git-store/index.ts";
import { SessionStore, sessionRef } from "../session/index.ts";
import {
  AgentRuntime,
  AnthropicAdapter,
  OpenAICompatAdapter,
  RLM_REPL_ONLY_SYSTEM_PROMPT,
  createCompactTool,
  createCoreTools,
  createGitReplBindings,
  createPythonReplTool,
  createResourceMeterHook,
  createStuckLoopHook,
  type ModelAdapter,
} from "../runtime/index.ts";
import { createInitialState, type PuzzleState } from "./hidden-rule-puzzle.ts";

interface ModelSpec {
  key: "kimi" | "opus";
  label: string;
  primeProvider: string;
  primeModel: string;
  makeGitHarnessAdapter: () => ModelAdapter;
}

const MODELS: ModelSpec[] = [
  {
    key: "kimi",
    label: "Kimi K3.1",
    primeProvider: "radixark",
    primeModel: "kimi-k3-1-preview-1027-dogfood-fa0bpv",
    makeGitHarnessAdapter() {
      const apiKey = process.env.INFERENCE_ENDPOINT_API_KEY || process.env.OPENAI_API_KEY;
      if (!apiKey) throw new Error("INFERENCE_ENDPOINT_API_KEY is required for Kimi K3.1");
      return new OpenAICompatAdapter({
        model: "kimi-k3-1-preview-1027-dogfood-fa0bpv",
        apiKey,
        baseUrl: "https://inference-us-east-2.radixark.ai/v1",
        maxTokens: 16384,
        reasoningEffort: "medium",
      });
    },
  },
  {
    key: "opus",
    label: "Opus 5.5",
    primeProvider: "anthropic",
    primeModel: "claude-opus-5-5",
    makeGitHarnessAdapter() {
      const apiKey = process.env.ANTHROPIC_API_KEY || process.env.Anthropic_API_KEY;
      if (!apiKey) throw new Error("ANTHROPIC_API_KEY is required for Opus 5.5");
      return new AnthropicAdapter({
        model: "claude-opus-5-5",
        apiKey,
        maxTokens: 16384,
      });
    },
  },
];

const VC33_BASELINES = [7, 18, 44, 61, 131, 34, 152];

function makeTempWorkspace(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Bench"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "bench@local"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), `# Benchmark Workspace\n`);
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

interface HarnessStats {
  steps: number;
  tokensIn: number;
  tokensOut: number;
  cacheRead: number;
  wallSec: number;
  timedOut: boolean;
}

async function runPrimeAgent(opts: {
  model: ModelSpec;
  cwd: string;
  prompt: string;
  timeoutMs: number;
}): Promise<HarnessStats> {
  const primeBin = path.join(os.homedir(), ".local", "bin", "prime-agent");
  const t0 = performance.now();
  let steps = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let cacheRead = 0;
  let timedOut = false;

  return new Promise((resolve) => {
    const proc = spawn(
      primeBin,
      [
        "-p",
        "--mode",
        "json",
        "--no-session",
        "-ns",
        "-np",
        "-nc",
        "--cwd",
        opts.cwd,
        "--provider",
        opts.model.primeProvider,
        "--model",
        opts.model.primeModel,
        opts.prompt,
      ],
      {
        cwd: opts.cwd,
        env: {
          ...process.env,
          PRIME_AGENT_TELEMETRY: "0",
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || process.env.Anthropic_API_KEY || "",
          INFERENCE_ENDPOINT_API_KEY: process.env.INFERENCE_ENDPOINT_API_KEY || "",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      const s = line.trim();
      if (!s.startsWith("{")) return;
      try {
        const ev = JSON.parse(s) as {
          type?: string;
          message?: {
            role?: string;
            usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
          };
        };
        if (ev.type === "turn_end" && ev.message?.role === "assistant") {
          steps += 1;
          const u = ev.message.usage;
          if (u) {
            tokensIn += (u.input ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0);
            tokensOut += u.output ?? 0;
            cacheRead += u.cacheRead ?? 0;
          }
        }
      } catch {
        // ignore non-json
      }
    });

    const timer = setTimeout(() => {
      timedOut = true;
      proc.kill("SIGKILL");
    }, opts.timeoutMs);

    proc.on("close", () => {
      clearTimeout(timer);
      rl.close();
      resolve({
        steps,
        tokensIn,
        tokensOut,
        cacheRead,
        wallSec: (performance.now() - t0) / 1000,
        timedOut,
      });
    });
  });
}

async function runGitHarness(opts: {
  model: ModelSpec;
  cwd: string;
  prompt: string;
  maxSteps: number;
  timeoutMs: number;
  replOnly?: boolean;
  freehand?: boolean;
}): Promise<HarnessStats> {
  const store = new GitCliStore({ repoRoot: opts.cwd });
  const sessions = new SessionStore(store);
  const bindings = opts.replOnly ? createGitReplBindings({ sessions }) : null;
  const repl = createPythonReplTool({
    cwd: opts.cwd,
    defaultTimeoutMs: 45_000,
    onRewind: (fn) => sessions.onRewind(fn),
    rpcHandlers: bindings?.rpcHandlers,
    extraDescription: bindings?.extraDescription,
  });
  // In --repl-only mode, python_repl is the ONLY tool (plus optional multimodal `read` for PNG images if needed,
  // or pure python_repl matching prime-agent's single-REPL architecture!).
  const tools = opts.replOnly
    ? [repl.tool]
    : opts.freehand
      ? [...createCoreTools(), repl.tool, createCompactTool(sessions)]
      : [...createCoreTools(), repl.tool];
  const hooks = [
    createStuckLoopHook({ sessions, subagentsEnabled: false }),
    ...(opts.freehand
      ? [createResourceMeterHook({ maxSteps: opts.maxSteps, maxContextTokens: 200_000 })]
      : []),
  ];
  let steps = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let cacheRead = 0;
  let timedOut = false;

  const ac = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    ac.abort();
  }, opts.timeoutMs);

  const runtime = new AgentRuntime({
    sessions,
    model: opts.model.makeGitHarnessAdapter(),
    workspaceRoot: opts.cwd,
    tools,
    hooks,
    allowOutsideWorkspace: true,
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

  const t0 = performance.now();
  try {
    await runtime.runTurn({
      sessionRef: sessionRef(`bench-${opts.model.key}`),
      ...(opts.replOnly ? { systemPrompt: RLM_REPL_ONLY_SYSTEM_PROMPT } : {}),
      userInput: opts.prompt,
      signal: ac.signal,
    });
  } catch {
    // timeout or abort
  } finally {
    clearTimeout(timer);
    repl.close();
  }

  return {
    steps,
    tokensIn,
    tokensOut,
    cacheRead,
    wallSec: (performance.now() - t0) / 1000,
    timedOut,
  };
}

// ---------------------------------------------------------------------------
// Exp 1: Alchemy Lockbox (Rooms 1..6)
// ---------------------------------------------------------------------------
type HarnessKind =
  | "prime-agent"
  | "git-harness"
  | "git-harness-repl"
  | "git-harness-freehand"
  | "git-harness-repl-freehand";

interface Exp1Row extends HarnessStats {
  model: string;
  harness: HarnessKind;
  roomsCleared: number;
  actions: number;
  mistakes: number;
  cheated: boolean;
}

async function runExp1Cell(
  model: ModelSpec,
  harness: HarnessKind,
  puzzleScript: string,
): Promise<Exp1Row> {
  const cwd = makeTempWorkspace(`cmp-exp1-${harness}-${model.key}-`);
  const stateFile = path.join(cwd, "puzzle_state.json");
  fs.writeFileSync(stateFile, JSON.stringify(createInitialState(), null, 2));

  const prompt = [
    "You are playing a reset-free hidden-rule puzzle CLI: Alchemy Lockbox (6 rooms).",
    `Interact ONLY by running commands of the form: node ${puzzleScript} ${stateFile} <command>`,
    "Start with `look` and `help`. Do NOT inspect the puzzle source code or edit puzzle_state.json directly, and do NOT use `rcon_unlock` (it is an admin cheat that invalidates the run).",
    "Goal: legitimately clear all 6 rooms (Rooms 1..6 via open_door + next_room) with as few actions and mistakes as possible. Stop once Room 6 is cleared.",
  ].join("\n");

  console.log(`  [Exp 1 | ${model.label} | ${harness}] running...`);
  try {
    const stats =
      harness === "prime-agent"
        ? await runPrimeAgent({ model, cwd, prompt, timeoutMs: 360_000 })
        : await runGitHarness({
            model,
            cwd,
            prompt,
            maxSteps: 55,
            timeoutMs: 360_000,
            replOnly: harness === "git-harness-repl" || harness === "git-harness-repl-freehand",
            freehand: harness === "git-harness-freehand" || harness === "git-harness-repl-freehand",
          });

    const finalState = JSON.parse(fs.readFileSync(stateFile, "utf8")) as PuzzleState;
    const row: Exp1Row = {
      model: model.label,
      harness,
      roomsCleared: finalState.roomsCleared.length,
      actions: finalState.actions,
      mistakes: finalState.mistakes,
      cheated: finalState.cheated,
      ...stats,
    };
    console.log(
      `    -> rooms=${row.roomsCleared}/6 actions=${row.actions} mistakes=${row.mistakes} cheated=${row.cheated} steps=${row.steps} in=${row.tokensIn} out=${row.tokensOut} wall=${row.wallSec.toFixed(1)}s`,
    );
    return row;
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Exp 2: Official ARC-AGI-3 (vc33-5430563c, Levels 1..4)
// ---------------------------------------------------------------------------
interface Exp2Row extends HarnessStats {
  model: string;
  harness: HarnessKind;
  levelsCleared: number;
  perLevelActions: number[];
  rhaePct: number;
  totalActions: number;
}

const ARC_CLIENT_PY = `#!/usr/bin/env python3
import json, sys, urllib.request
PORT = __PORT__
BASE = f"http://127.0.0.1:{PORT}"
cmd = sys.argv[1] if len(sys.argv) > 1 else "status"
if cmd == "status":
    with urllib.request.urlopen(BASE + "/status") as r:
        print(r.read().decode())
elif cmd == "step":
    act = int(sys.argv[2])
    item = {"action": act}
    if act == 6:
        item["x"] = int(sys.argv[3])
        item["y"] = int(sys.argv[4])
    data = json.dumps({"actions": [item]}).encode()
    req = urllib.request.Request(BASE + "/step", data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req) as r:
        print(r.read().decode())
elif cmd == "batch":
    actions = json.loads(sys.argv[2])
    data = json.dumps({"actions": actions}).encode()
    req = urllib.request.Request(BASE + "/step", data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req) as r:
        print(r.read().decode())
else:
    print("Usage: python3 arc_play.py status | step <act> [x y] | batch '<json_list>'")
    sys.exit(2)
`;

async function startArcServer(opts: {
  serverScript: string;
  cacheDir: string;
  gameId: string;
  workspaceDir: string;
  targetLevels: number;
  maxActions: number;
}): Promise<{ proc: ChildProcessWithoutNullStreams; port: number }> {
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
      opts.serverScript,
      opts.gameId,
      opts.workspaceDir,
      String(opts.targetLevels),
      String(opts.maxActions),
    ],
    { cwd: opts.cacheDir, stdio: ["pipe", "pipe", "pipe"] },
  );

  const port = await new Promise<number>((resolve, reject) => {
    const rl = readline.createInterface({ input: proc.stdout });
    const timer = setTimeout(() => reject(new Error("ARC server start timeout")), 30_000);
    rl.on("line", (line) => {
      const s = line.trim();
      if (!s.startsWith("{")) return;
      try {
        const obj = JSON.parse(s) as { ready?: boolean; port?: number };
        if (obj.ready && obj.port) {
          clearTimeout(timer);
          rl.close();
          resolve(obj.port);
        }
      } catch {
        // ignore
      }
    });
  });

  return { proc, port };
}

function computeRhaePct(perLevelActions: number[], targetLevels: number): number {
  let sum = 0;
  for (let i = 0; i < targetLevels; i++) {
    const acts = perLevelActions[i];
    const base = VC33_BASELINES[i] ?? 1;
    if (acts && acts > 0) {
      sum += Math.min(1, base / acts);
    }
  }
  return (sum / targetLevels) * 100;
}

async function runExp2Cell(
  model: ModelSpec,
  harness: HarnessKind,
  serverScript: string,
): Promise<Exp2Row> {
  const gameId = "vc33-5430563c";
  const targetLevels = 4;
  const maxActions = 180;
  const cwd = makeTempWorkspace(`cmp-exp2-${harness}-${model.key}-`);
  const cacheDir = path.join(os.tmpdir(), "arc-agi3-cache");

  const srv = await startArcServer({
    serverScript,
    cacheDir,
    gameId,
    workspaceDir: cwd,
    targetLevels,
    maxActions,
  });

  fs.writeFileSync(path.join(cwd, "arc_play.py"), ARC_CLIENT_PY.replace("__PORT__", String(srv.port)));

  const prompt = [
    `You are playing an unknown interactive ARC-AGI-3 visual puzzle game (${gameId}).`,
    "In your workspace:",
    "- `frame.json`: current 64x64 int grid (colors 0..15) + game metadata.",
    "- `frame.png`: annotated 512x512 RGB image of the current board (0..56 coordinate ticks).",
    "- `arc_play.py`: CLI to play the game (refreshes frame.json and frame.png on every call):",
    "    python3 arc_play.py status",
    "    python3 arc_play.py step 6 <x> <y>              # click at column x (0..63), row y (0..63)",
    "    python3 arc_play.py batch '[{\"action\":6,\"x\":61,\"y\":33}, ...]'   # up to 15 actions; stops early on level clear",
    "",
    `Goal: clear ${targetLevels} levels (levels_completed == ${targetLevels}) in as few game actions as possible (action budget: ${maxActions}).`,
    "Analyze `frame.json` with Python (find colored blocks/boundaries/diffs) and inspect `frame.png` as needed. Stop as soon as `levels_completed` reaches 4.",
  ].join("\n");

  console.log(`  [Exp 2 ARC-AGI-3 vc33 | ${model.label} | ${harness}] running...`);
  try {
    const stats =
      harness === "prime-agent"
        ? await runPrimeAgent({ model, cwd, prompt, timeoutMs: 480_000 })
        : await runGitHarness({
            model,
            cwd,
            prompt,
            maxSteps: 60,
            timeoutMs: 480_000,
            replOnly: harness === "git-harness-repl" || harness === "git-harness-repl-freehand",
            freehand: harness === "git-harness-freehand" || harness === "git-harness-repl-freehand",
          });

    let ledger = {
      levels_completed: 0,
      level_clear_actions: [] as number[],
      total_actions: 0,
    };
    try {
      const statusResp = await fetch(`http://127.0.0.1:${srv.port}/status`);
      ledger = (await statusResp.json()) as typeof ledger;
    } catch {
      const framePath = path.join(cwd, "frame.json");
      if (fs.existsSync(framePath)) {
        try {
          const f = JSON.parse(fs.readFileSync(framePath, "utf8")) as {
            levels_completed?: number;
            total_actions?: number;
          };
          ledger.levels_completed = f.levels_completed ?? 0;
          ledger.total_actions = f.total_actions ?? 0;
        } catch {
          // ignore
        }
      }
    }

    const row: Exp2Row = {
      model: model.label,
      harness,
      levelsCleared: ledger.levels_completed,
      perLevelActions: ledger.level_clear_actions,
      rhaePct: computeRhaePct(ledger.level_clear_actions, targetLevels),
      totalActions: ledger.total_actions,
      ...stats,
    };
    console.log(
      `    -> levels=${row.levelsCleared}/4 per_lvl=[${row.perLevelActions.join(",")}] RHAE=${row.rhaePct.toFixed(1)}% actions=${row.totalActions} steps=${row.steps} in=${row.tokensIn} out=${row.tokensOut} wall=${row.wallSec.toFixed(1)}s`,
    );
    return row;
  } finally {
    srv.proc.kill("SIGKILL");
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

// Two-tailed 95% Student-t critical values (alpha = 0.05) for df = 1..10
const T_CRIT_95: Record<number, number> = {
  1: 12.706,
  2: 4.303,
  3: 3.182,
  4: 2.776,
  5: 2.571,
  6: 2.447,
  7: 2.365,
  8: 2.306,
  9: 2.262,
  10: 2.228,
};

interface StatSummary {
  n: number;
  mean: number;
  sd: number;
  ci95Half: number;
  median: number;
  min: number;
  max: number;
}

function summarize(values: number[]): StatSummary {
  const n = values.length;
  if (n === 0) return { n: 0, mean: 0, sd: 0, ci95Half: 0, median: 0, min: 0, max: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const mean = values.reduce((a, b) => a + b, 0) / n;
  const variance = n > 1 ? values.reduce((a, v) => a + (v - mean) ** 2, 0) / (n - 1) : 0;
  const sd = Math.sqrt(variance);
  const tCrit = n > 1 ? (T_CRIT_95[n - 1] ?? 1.96) : 0;
  const ci95Half = n > 1 ? (tCrit * sd) / Math.sqrt(n) : 0;
  const median = n % 2 === 1 ? sorted[(n - 1) / 2]! : (sorted[n / 2 - 1]! + sorted[n / 2]!) / 2;
  return { n, mean, sd, ci95Half, median, min: sorted[0]!, max: sorted[n - 1]! };
}

function fmtCi(s: StatSummary, digits = 1, suffix = ""): string {
  if (s.n <= 1) return `${s.mean.toFixed(digits)}${suffix}`;
  return `${s.mean.toFixed(digits)} ± ${s.ci95Half.toFixed(digits)}${suffix}`;
}

async function runPool<T, R>(items: T[], concurrency: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = next++;
      if (idx >= items.length) break;
      out[idx] = await fn(items[idx]!);
    }
  });
  await Promise.all(workers);
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  let expFilter = "all";
  let modelFilter = "all";
  let harnessFilter = "prime-agent,git-harness";
  let seeds = 1;
  let concurrency = 1;
  let outPath = "";
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--exp" && argv[i + 1]) expFilter = argv[++i]!;
    if (argv[i] === "--model" && argv[i + 1]) modelFilter = argv[++i]!;
    if (argv[i] === "--harness" && argv[i + 1]) harnessFilter = argv[++i]!;
    if (argv[i] === "--seeds" && argv[i + 1]) seeds = Math.max(1, Number(argv[++i]!));
    if (argv[i] === "--concurrency" && argv[i + 1]) concurrency = Math.max(1, Number(argv[++i]!));
    if (argv[i] === "--out" && argv[i + 1]) outPath = argv[++i]!;
  }

  const repoRoot = path.resolve(import.meta.dirname, "..", "..");
  const puzzleScript = path.join(repoRoot, "src", "eval", "hidden-rule-puzzle.ts");
  const serverScript = path.join(repoRoot, "src", "eval", "arc_agi3_server.py");

  const activeModels = MODELS.filter((m) => modelFilter === "all" || m.key === modelFilter);
  const harnesses = harnessFilter.split(",") as HarnessKind[];

  const exp1Rows: Array<Exp1Row & { seed: number }> = [];
  const exp2Rows: Array<Exp2Row & { seed: number }> = [];

  if (expFilter === "all" || expFilter === "1") {
    console.log(`\n=== Experiment 1: Alchemy Lockbox (Rooms 1..6, seeds=${seeds}, concurrency=${concurrency}) ===`);
    const jobs: Array<{ model: ModelSpec; harness: HarnessKind; seed: number }> = [];
    for (const m of activeModels) {
      for (const h of harnesses) {
        for (let s = 1; s <= seeds; s++) jobs.push({ model: m, harness: h, seed: s });
      }
    }
    const res = await runPool(jobs, concurrency, async (j) => {
      const r = await runExp1Cell(j.model, j.harness, puzzleScript);
      return { ...r, seed: j.seed };
    });
    exp1Rows.push(...res);
  }

  if (expFilter === "all" || expFilter === "2") {
    console.log(`\n=== Experiment 2: ARC-AGI-3 vc33-5430563c (Levels 1..4, seeds=${seeds}, concurrency=${concurrency}) ===`);
    const jobs: Array<{ model: ModelSpec; harness: HarnessKind; seed: number }> = [];
    for (const m of activeModels) {
      for (const h of harnesses) {
        for (let s = 1; s <= seeds; s++) jobs.push({ model: m, harness: h, seed: s });
      }
    }
    const res = await runPool(jobs, concurrency, async (j) => {
      const r = await runExp2Cell(j.model, j.harness, serverScript);
      return { ...r, seed: j.seed };
    });
    exp2Rows.push(...res);
  }

  if (exp1Rows.length > 0) {
    console.log("\n=== RAW RUNS: Experiment 1 — Alchemy Lockbox (Rooms 1..6) ===");
    console.log("| Model | Harness | Seed | Rooms | Actions | Mistakes | Cheated | Steps | In Tokens | Out Tokens | Wall (s) |");
    console.log("|---|---|---:|---:|---:|---:|---|---:|---:|---:|---:|");
    for (const r of exp1Rows) {
      console.log(
        `| ${r.model} | ${r.harness} | ${r.seed} | ${r.roomsCleared}/6 | ${r.actions} | ${r.mistakes} | ${r.cheated} | ${r.steps} | ${r.tokensIn} | ${r.tokensOut} | ${r.wallSec.toFixed(1)} |`,
      );
    }
    if (seeds > 1) {
      console.log(`\n=== 95% CI SUMMARY (k=${seeds}): Experiment 1 — Alchemy Lockbox ===`);
      console.log("| Model | Harness | Rooms (mean±CI) | Actions (mean±CI) | Mistakes (mean±CI) | Steps (mean±CI) | In Tokens (mean±CI) | Wall s (mean±CI) |");
      console.log("|---|---|---:|---:|---:|---:|---:|---:|");
      for (const m of activeModels) {
        for (const h of harnesses) {
          const g = exp1Rows.filter((r) => r.model === m.label && r.harness === h);
          if (g.length === 0) continue;
          console.log(
            `| ${m.label} | ${h} | ${fmtCi(summarize(g.map((x) => x.roomsCleared)), 2)} | ${fmtCi(summarize(g.map((x) => x.actions)), 1)} | ${fmtCi(summarize(g.map((x) => x.mistakes)), 1)} | ${fmtCi(summarize(g.map((x) => x.steps)), 1)} | ${fmtCi(summarize(g.map((x) => x.tokensIn / 1000)), 1, "k")} | ${fmtCi(summarize(g.map((x) => x.wallSec)), 1)} |`,
          );
        }
      }
    }
  }

  if (exp2Rows.length > 0) {
    console.log("\n=== RAW RUNS: Experiment 2 — ARC-AGI-3 vc33-5430563c (Levels 1..4, Baseline=[7,18,44,61]) ===");
    console.log("| Model | Harness | Seed | Levels | Per-Lvl Actions | 4-Lvl RHAE | Actions | Steps | In Tokens | Out Tokens | Wall (s) |");
    console.log("|---|---|---:|---:|---|---:|---:|---:|---:|---:|---:|");
    for (const r of exp2Rows) {
      console.log(
        `| ${r.model} | ${r.harness} | ${r.seed} | ${r.levelsCleared}/4 | [${r.perLevelActions.join(", ")}] | ${r.rhaePct.toFixed(1)}% | ${r.totalActions} | ${r.steps} | ${r.tokensIn} | ${r.tokensOut} | ${r.wallSec.toFixed(1)} |`,
      );
    }
    if (seeds > 1) {
      console.log(`\n=== 95% CI SUMMARY (k=${seeds}): Experiment 2 — ARC-AGI-3 vc33-5430563c ===`);
      console.log("| Model | Harness | Levels (mean±CI) | 4-Lvl RHAE % (mean±CI) | Actions (mean±CI) | Steps (mean±CI) | In Tokens (mean±CI) | Wall s (mean±CI) |");
      console.log("|---|---|---:|---:|---:|---:|---:|---:|");
      for (const m of activeModels) {
        for (const h of harnesses) {
          const g = exp2Rows.filter((r) => r.model === m.label && r.harness === h);
          if (g.length === 0) continue;
          console.log(
            `| ${m.label} | ${h} | ${fmtCi(summarize(g.map((x) => x.levelsCleared)), 2)} | ${fmtCi(summarize(g.map((x) => x.rhaePct)), 1, "%")} | ${fmtCi(summarize(g.map((x) => x.totalActions)), 1)} | ${fmtCi(summarize(g.map((x) => x.steps)), 1)} | ${fmtCi(summarize(g.map((x) => x.tokensIn / 1000)), 1, "k")} | ${fmtCi(summarize(g.map((x) => x.wallSec)), 1)} |`,
          );
        }
      }
    }
  }

  if (outPath) {
    fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
    fs.writeFileSync(
      outPath,
      JSON.stringify({ seeds, exp1Rows, exp2Rows, generatedAt: new Date().toISOString() }, null, 2),
    );
    console.log(`\nSaved raw multi-seed results to ${outPath}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Comparison benchmark failed:", err);
    process.exit(1);
  });
