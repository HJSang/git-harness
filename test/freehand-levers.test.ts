import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitCliStore } from "../src/git-store/index.ts";
import { MemoryStore, RecallIndex } from "../src/memory/index.ts";
import { SessionStore, sessionRef } from "../src/session/index.ts";
import {
  createCompactTool,
  createCoreTools,
  createGitReplBindings,
  createPythonReplTool,
  createResourceMeterHook,
} from "../src/runtime/index.ts";

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-harness-freehand-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "README.md"), "# Test\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

test("Freehand levers: bash timeoutSec clamping, ResourceMeterHook, and lossless Git-native compact() tool & REPL RPC", async () => {
  const repo = makeTempRepo();
  const store = new GitCliStore({ repoRoot: repo });
  const sessions = new SessionStore(store);
  const memory = new MemoryStore(store);
  const ref = sessionRef("freehand-main");

  // 1. bash timeoutSec passes model-requested timeout and clamps to maxBashTimeoutMs
  const seenTimeouts: number[] = [];
  const tools = createCoreTools({
    maxBashTimeoutMs: 120_000,
    async execCommand(req) {
      seenTimeouts.push(req.timeoutMs);
      return { stdout: "ok", stderr: "", exitCode: 0 };
    },
  });
  const bash = tools.find((t) => t.schema.name === "bash")!;
  await bash.execute({ command: "echo hi", timeoutSec: 45 }, { workspaceRoot: repo, sessionRef: ref });
  await bash.execute({ command: "echo hi", timeoutSec: 999 }, { workspaceRoot: repo, sessionRef: ref });
  assert.deepEqual(seenTimeouts, [45_000, 120_000]);

  // Seed two turns so compaction has history to anchor
  sessions.commitTurn({
    sessionRef: ref,
    title: "step 1: discovered needle",
    events: [{ type: "assistant", content: "Found critical secret needle 9876 in logs." }],
    snapshotWorkspace: false,
  });
  sessions.commitTurn({
    sessionRef: ref,
    title: "step 2: ran build",
    events: [{ type: "assistant", content: "Build succeeded cleanly." }],
    snapshotWorkspace: false,
  });

  // 2. ResourceMeterHook appends compact one-line meter without mutating prior history
  const meter = createResourceMeterHook({
    sessions,
    contextWindowTokens: 200_000,
    timeBudgetSec: 300,
  });
  meter.preTurn?.({ sessionRef: ref, userInput: "test" });
  const metered = await meter.postTool?.({
    sessionRef: ref,
    toolName: "bash",
    args: { command: "echo hi" },
    result: { output: "ok" },
    step: 3,
    maxSteps: 50,
  });
  assert.ok(metered && /\[meter: step 3\/50 \| ctx ~\d+.*\/200k \| elapsed \d+s\/300s\]/.test(metered.output));

  // 3. Model-callable Git-native compact() tool creates a lossless dual-parent anchor
  const compactTool = createCompactTool(sessions);
  const cmpRes = await compactTool.execute(
    { summary: "Subtask 1 done; build green.", title: "subtask-1-done" },
    { workspaceRoot: repo, sessionRef: ref },
  );
  assert.equal(cmpRes.isError ?? false, false, cmpRes.output);
  assert.match(cmpRes.output, /Compacted session/);

  // Hot prompt is now compact, while cold RecallIndex still retrieves pre-compaction needle!
  const proj = sessions.project(ref);
  assert.equal(proj.messages.length, 1);
  assert.match(proj.messages[0]!.content, /Subtask 1 done/);

  const recall = new RecallIndex({ store, sessions, memory });
  recall.ensureFresh();
  const hits = recall.search({ query: "needle 9876", topK: 5 });
  assert.ok(hits.length >= 1, "Pre-compaction needle must remain searchable in RecallIndex");

  // 4. python_repl `harness.compact(summary)` also commits a dual-parent compaction anchor
  const bindings = createGitReplBindings({ sessions });
  const repl = createPythonReplTool({
    cwd: repo,
    defaultTimeoutMs: 10_000,
    rpcHandlers: bindings.rpcHandlers,
  });
  try {
    const r = await repl.tool.execute(
      { code: `res = harness.compact("Subtask 2 complete via REPL"); print(res["ok"], len(res["short_sha"]))` },
      { workspaceRoot: repo, sessionRef: ref },
    );
    assert.equal(r.isError, false, r.output);
    assert.match(r.output, /True 8/);
  } finally {
    repl.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
