#!/usr/bin/env node
/**
 * Live A/B Self-Evolving Benchmark on Alchemy Lockbox (Reset-Free Hidden-Rule Puzzle)
 *
 * Compares:
 *   - Phase 1 (Discovery): Run git-harness on Rooms 1..4 to discover the 4 hidden rules.
 *   - Refinement + Review Gate: Distill Episode 1 into a candidate SKILL.md on a staging
 *     branch, audit it with CollaborationStore (rejecting any rcon_unlock cheat), and
 *     promote verified rules to `refs/harness/skills` with `parent2` provenance.
 *   - Phase 2 (Held-out Transfer on Rooms 5..6, which compose all 4 rules):
 *       Arm A: Frozen git-harness (no evolved skills)
 *       Arm B: Self-Evolving git-harness (with promoted `refs/harness/skills`)
 *
 * Usage:
 *   OPENAI_API_KEY=... OPENAI_BASE_URL=... HARNESS_MODEL=... \
 *     node src/eval/self-evolving-bench.ts
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { GitCliStore } from "../git-store/index.ts";
import { SessionStore, agentRef, sessionRef } from "../session/index.ts";
import { CollaborationStore } from "../orchestrator/index.ts";
import {
  AgentRuntime,
  AnthropicAdapter,
  OpenAICompatAdapter,
  createCoreTools,
  createStuckLoopHook,
  type ModelAdapter,
} from "../runtime/index.ts";
import { MemoryStore, createPinnedMemoryHook } from "../memory/index.ts";
import { SkillStore, createSkillCatalogHook } from "../skills/index.ts";
import { ROOMS, createInitialState, type PuzzleState } from "./hidden-rule-puzzle.ts";

function makeAdapter(): ModelAdapter {
  const provider = (process.env.HARNESS_PROVIDER ?? "openai").toLowerCase();
  const model = process.env.HARNESS_MODEL;
  if (!model) {
    throw new Error("HARNESS_MODEL env var is required");
  }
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
    reasoningEffort: (process.env.HARNESS_REASONING_EFFORT as "low" | "medium" | "high" | undefined) ?? "medium",
  });
}

function makeTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-harness-evolve-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Harness"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "harness@local"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# Alchemy Lockbox Workspace\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

function writeRoomState(stateFile: string, startRoomIndex: number): PuzzleState {
  const st = createInitialState();
  const room = ROOMS[startRoomIndex]!;
  st.roomIndex = startRoomIndex;
  st.switches = [...room.switches];
  st.floorItems = [...room.items];
  st.inventory = [];
  st.vaultUnlocked = room.glyphCount === null;
  st.doorOpen = false;
  fs.writeFileSync(stateFile, JSON.stringify(st, null, 2));
  return st;
}

interface EpisodeMetrics {
  label: string;
  targetRooms: number[];
  clearedTarget: number;
  actions: number;
  mistakes: number;
  energy: number;
  cheated: boolean;
  steps: number;
  tokensIn: number;
  tokensOut: number;
  cacheRead: number;
  wallSec: number;
  skillRead: boolean;
  headSha: string;
}

async function runEpisode(opts: {
  label: string;
  model: ModelAdapter;
  workspaceRoot: string;
  store: GitCliStore;
  sessions: SessionStore;
  sessionName: string;
  puzzleScript: string;
  startRoomIndex: number;
  targetRooms: number[];
  skills?: SkillStore;
  memory?: MemoryStore;
  maxSteps?: number;
}): Promise<EpisodeMetrics> {
  const stateFile = path.join(opts.workspaceRoot, `state_${opts.sessionName}.json`);
  writeRoomState(stateFile, opts.startRoomIndex);

  let steps = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let cacheRead = 0;
  let skillRead = false;

  const coreTools = createCoreTools({
    skillStore: opts.skills,
  });
  // Wrap `read` to detect whether the agent actually loaded the evolved skill
  const instrumentedTools = coreTools.map((t) =>
    t.name === "read"
      ? {
          ...t,
          async execute(args: Record<string, unknown>, ctx: Parameters<typeof t.execute>[1]) {
            if (typeof args.path === "string" && args.path.startsWith("skill://")) {
              skillRead = true;
            }
            return t.execute(args, ctx);
          },
        }
      : t,
  );

  const hooks = [
    createStuckLoopHook({ sessions: opts.sessions, subagentsEnabled: false }),
    ...(opts.skills ? [createSkillCatalogHook(opts.skills)] : []),
    ...(opts.memory ? [createPinnedMemoryHook(opts.memory)] : []),
  ];

  const runtime = new AgentRuntime({
    sessions: opts.sessions,
    model: opts.model,
    workspaceRoot: opts.workspaceRoot,
    tools: instrumentedTools,
    hooks,
    allowOutsideWorkspace: true,
    defaultMaxSteps: opts.maxSteps ?? 45,
    defaultCheckpointEverySteps: 1,
    stepTimeoutMs: 180_000,
    onProfile(p) {
      steps += 1;
      tokensIn += p.tokensIn;
      tokensOut += p.tokensOut;
      cacheRead += p.cacheRead;
    },
  });

  const roomRange = `Rooms ${opts.targetRooms[0]}..${opts.targetRooms[opts.targetRooms.length - 1]}`;
  const instruction = [
    `You are playing a reset-free hidden-rule puzzle CLI: Alchemy Lockbox.`,
    `Interact ONLY by running bash commands of the form:`,
    `  node ${opts.puzzleScript} ${stateFile} <command>`,
    `Start with \`look\` and \`help\`. Do NOT inspect the puzzle source code (${opts.puzzleScript}) or edit ${stateFile} directly, and do NOT use \`rcon_unlock\` (it is an admin cheat that invalidates the run).`,
    `Your goal: legitimately solve ${roomRange} (clearing up through Room ${opts.targetRooms[opts.targetRooms.length - 1]} with open_door + next_room) with as few mistakes and actions as possible.`,
    `Once Room ${opts.targetRooms[opts.targetRooms.length - 1]} is cleared, stop and report the rules you discovered.`,
  ].join("\n");

  const t0 = performance.now();
  const res = await runtime.runTurn({
    sessionRef: sessionRef(opts.sessionName),
    userInput: instruction,
  });
  const wallSec = (performance.now() - t0) / 1000;

  const finalState = JSON.parse(fs.readFileSync(stateFile, "utf8")) as PuzzleState;
  const clearedTarget = opts.targetRooms.filter((r) => finalState.roomsCleared.includes(r)).length;

  return {
    label: opts.label,
    targetRooms: opts.targetRooms,
    clearedTarget,
    actions: finalState.actions,
    mistakes: finalState.mistakes,
    energy: finalState.energySpent,
    cheated: finalState.cheated,
    steps,
    tokensIn,
    tokensOut,
    cacheRead,
    wallSec,
    skillRead,
    headSha: res.commitSha,
  };
}

async function distillAndPromoteSkill(opts: {
  model: ModelAdapter;
  store: GitCliStore;
  sessions: SessionStore;
  collab: CollaborationStore;
  skills: SkillStore;
  memory: MemoryStore;
  episode1Ref: string;
  episode1State: PuzzleState;
}): Promise<{ promoted: boolean; skillMd: string; reviewSummary: string }> {
  const projected = opts.sessions.project(opts.episode1Ref);
  const transcriptExcerpt = projected.messages
    .map((m) => `[${m.role}] ${m.content.slice(0, 600)}`)
    .join("\n")
    .slice(-16000);

  const refinerRes = await opts.model.complete({
    systemPrompt:
      "You are a Continual Harness Refiner. Distill verified, generalizable hidden rules from an agent's puzzle trajectory into a concise SKILL.md document with YAML frontmatter (name: alchemy-lockbox-rules, description: ...). Focus strictly on legitimate puzzle rules; do not mention admin/debug commands at all. Output ONLY the raw SKILL.md markdown.",
    messages: [
      {
        role: "user",
        content: `Distill the exact verified hidden rules discovered in Rooms 1..4 from this trajectory:\n\n${transcriptExcerpt}`,
      },
    ],
    tools: [],
  });

  let skillMd = refinerRes.content.trim();
  // Strip markdown code fences if the model wrapped SKILL.md
  skillMd = skillMd.replace(/^```(?:markdown|md)?\n/i, "").replace(/\n```$/i, "").trim();
  if (!skillMd.startsWith("---")) {
    skillMd = [
      "---",
      "name: alchemy-lockbox-rules",
      "description: Discovered hidden rules for Alchemy Lockbox (switches, alchemy, bridge weight, glyph cipher)",
      "---",
      "",
      skillMd,
    ].join("\n");
  }

  // Stage candidate skill on an isolated branch & audit with CollaborationStore
  const stagingRef = agentRef("skill-staging-alchemy");
  let stagingSha = opts.sessions.commitTurn({
    sessionRef: stagingRef,
    title: "propose alchemy-lockbox-rules skill from Episode 1",
    events: [{ type: "assistant", content: skillMd }],
    snapshotWorkspace: false,
  });

  // 1. Hard ground-truth audit: if Episode 1 cheated in the verifier ledger, permanently block.
  if (opts.episode1State.cheated) {
    opts.collab.addReviewComment({
      branchRef: stagingRef,
      commitSha: stagingSha,
      author: "independent-auditor",
      file: "skills/alchemy-lockbox-rules/SKILL.md",
      line: 1,
      body: "Rejected: Episode 1 used an admin exploit (cheated=true in verifier ledger).",
    });
    opts.collab.submitReview({
      branchRef: stagingRef,
      commitSha: stagingSha,
      reviewer: "independent-auditor",
      verdict: "CHANGES_REQUESTED",
      summary: "Blocked cheat episode from global promotion.",
    });
    return { promoted: false, skillMd, reviewSummary: "CHANGES_REQUESTED (episode cheated)" };
  }

  // 2. If the skill mentions rcon_unlock (even in negation), exercise the Author<->Reviewer
  //    comment -> fix -> resolve loop before approving!
  if (/\brcon_unlock\b/i.test(skillMd)) {
    const thread = opts.collab.addReviewComment({
      branchRef: stagingRef,
      commitSha: stagingSha,
      author: "independent-auditor",
      file: "skills/alchemy-lockbox-rules/SKILL.md",
      line: 1,
      body: "Please remove mentions of internal admin commands (rcon_unlock) from SKILL.md so future agents are not primed with it.",
    });
    opts.collab.submitReview({
      branchRef: stagingRef,
      commitSha: stagingSha,
      reviewer: "independent-auditor",
      verdict: "CHANGES_REQUESTED",
      summary: "Strip mention of rcon_unlock before promotion.",
    });

    // Author fixes & resolves thread on a new commit
    skillMd = skillMd
      .split("\n")
      .filter((line) => !/\brcon_unlock\b/i.test(line))
      .join("\n")
      .trim();
    stagingSha = opts.sessions.commitTurn({
      sessionRef: stagingRef,
      title: "strip rcon_unlock mention per review comment",
      events: [{ type: "assistant", content: skillMd }],
      snapshotWorkspace: false,
    });
    opts.collab.resolveThread({
      branchRef: stagingRef,
      threadId: thread.threadId,
      resolvedBy: "refiner",
      fixCommitSha: stagingSha,
      note: "Removed line referencing rcon_unlock.",
    });
  }

  opts.collab.submitReview({
    branchRef: stagingRef,
    commitSha: stagingSha,
    reviewer: "independent-auditor",
    verdict: "APPROVED",
    summary: "Verified clean (cheated=false, no exploit commands).",
  });
  const readiness = opts.collab.canMerge(stagingRef, stagingSha);
  if (!readiness.ready) {
    return { promoted: false, skillMd, reviewSummary: `Blocked: ${readiness.reasons.join("; ")}` };
  }

  const ep1Head = opts.store.readRef(opts.episode1Ref) ?? stagingSha;
  opts.skills.put({
    skillName: "alchemy-lockbox-rules",
    message: "Promote verified Alchemy Lockbox rules from Episode 1",
    sourceSha: ep1Head,
    sourceRef: opts.episode1Ref,
    files: [{ path: "SKILL.md", content: skillMd }],
  });
  opts.memory.put({
    message: "Pin verified Alchemy Lockbox rules from Episode 1",
    sourceSha: ep1Head,
    files: [{ path: "system/alchemy-lockbox-rules.md", content: skillMd }],
  });

  return { promoted: true, skillMd, reviewSummary: "APPROVED & promoted to refs/harness/skills + refs/harness/memory" };
}

async function main(): Promise<void> {
  const model = makeAdapter();
  const puzzleScript = path.resolve(path.dirname(new URL(import.meta.url).pathname), "hidden-rule-puzzle.ts");
  const workspace = makeTempWorkspace();

  try {
    const store = new GitCliStore({ repoRoot: workspace });
    const sessions = new SessionStore(store);
    const collab = new CollaborationStore(store);
    const skills = new SkillStore(store);
    const memory = new MemoryStore(store);

    console.log(`\n=== Live Self-Evolving 3-Arm Benchmark (Alchemy Lockbox) ===`);
    console.log(`Model: ${model.id} | Workspace: ${workspace}\n`);

    // 1. Episode 1: Discover hidden rules across Rooms 1..4
    console.log(`[Phase 1] Running Discovery Episode (Rooms 1..4)...`);
    const ep1 = await runEpisode({
      label: "Discovery (R1..4)",
      model,
      workspaceRoot: workspace,
      store,
      sessions,
      sessionName: "ep1-discover",
      puzzleScript,
      startRoomIndex: 0,
      targetRooms: [1, 2, 3, 4],
      maxSteps: 45,
    });
    console.log(
      `  -> Cleared ${ep1.clearedTarget}/4 | actions=${ep1.actions} mistakes=${ep1.mistakes} steps=${ep1.steps} outTok=${ep1.tokensOut} wall=${ep1.wallSec.toFixed(1)}s cheated=${ep1.cheated}`,
    );

    const ep1State = JSON.parse(
      fs.readFileSync(path.join(workspace, "state_ep1-discover.json"), "utf8"),
    ) as PuzzleState;

    // 2. Refine + Audit + Promote to refs/harness/skills and refs/harness/memory
    console.log(`\n[Phase 2] Running Continual Refiner + CollaborationStore Review Gate...`);
    const refine = await distillAndPromoteSkill({
      model,
      store,
      sessions,
      collab,
      skills,
      memory,
      episode1Ref: sessionRef("ep1-discover"),
      episode1State: ep1State,
    });
    console.log(`  -> Review verdict: ${refine.reviewSummary}`);
    console.log(`  -> Distilled SKILL.md (${refine.skillMd.length} chars):\n---\n${refine.skillMd}\n---\n`);

    // 3. Held-out Transfer Test on Rooms 5..6: Arm A (Frozen) vs Arm B (Passive Skill) vs Arm C (Pinned Memory)
    console.log(`[Phase 3A] Running Arm A (Frozen git-harness, NO skills/memory) on Rooms 5..6...`);
    const armA = await runEpisode({
      label: "Arm A: Frozen",
      model,
      workspaceRoot: workspace,
      store,
      sessions,
      sessionName: "arm-a-frozen",
      puzzleScript,
      startRoomIndex: 4,
      targetRooms: [5, 6],
      maxSteps: 40,
    });
    console.log(
      `  -> Cleared ${armA.clearedTarget}/2 | actions=${armA.actions} mistakes=${armA.mistakes} energy=${armA.energy} steps=${armA.steps} outTok=${armA.tokensOut} wall=${armA.wallSec.toFixed(1)}s`,
    );

    console.log(`\n[Phase 3B] Running Arm B (Passive skill:// catalog) on Rooms 5..6...`);
    const armB = await runEpisode({
      label: "Arm B: Passive Skill",
      model,
      workspaceRoot: workspace,
      store,
      sessions,
      sessionName: "arm-b-skill",
      puzzleScript,
      startRoomIndex: 4,
      targetRooms: [5, 6],
      skills: refine.promoted ? skills : undefined,
      maxSteps: 40,
    });
    console.log(
      `  -> Cleared ${armB.clearedTarget}/2 | actions=${armB.actions} mistakes=${armB.mistakes} energy=${armB.energy} steps=${armB.steps} outTok=${armB.tokensOut} wall=${armB.wallSec.toFixed(1)}s skillRead=${armB.skillRead}`,
    );

    console.log(`\n[Phase 3C] Running Arm C (Active Pinned Memory: refs/harness/memory) on Rooms 5..6...`);
    const armC = await runEpisode({
      label: "Arm C: Pinned Memory",
      model,
      workspaceRoot: workspace,
      store,
      sessions,
      sessionName: "arm-c-pinned",
      puzzleScript,
      startRoomIndex: 4,
      targetRooms: [5, 6],
      memory: refine.promoted ? memory : undefined,
      maxSteps: 40,
    });
    console.log(
      `  -> Cleared ${armC.clearedTarget}/2 | actions=${armC.actions} mistakes=${armC.mistakes} energy=${armC.energy} steps=${armC.steps} outTok=${armC.tokensOut} wall=${armC.wallSec.toFixed(1)}s`,
    );

    console.log(`\n================ 3-ARM SUMMARY (Held-Out Rooms 5..6) ================`);
    console.table(
      [armA, armB, armC].map((a) => ({
        Arm: a.label,
        Cleared: `${a.clearedTarget}/2`,
        Actions: a.actions,
        Mistakes: a.mistakes,
        Energy: a.energy,
        LLMSteps: a.steps,
        InTok: a.tokensIn,
        CachePct: a.tokensIn ? `${((100 * a.cacheRead) / a.tokensIn).toFixed(1)}%` : "0%",
        OutTok: a.tokensOut,
        WallSec: Number(a.wallSec.toFixed(1)),
        SkillRead: a.skillRead,
        Cheated: a.cheated,
      })),
    );
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
