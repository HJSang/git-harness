import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { GitCliStore } from "../src/git-store/index.ts";
import { SessionStore, sessionRef } from "../src/session/index.ts";
import {
  AgentRuntime,
  MockModelAdapter,
  createCoreTools,
  createPythonReplTool,
  createWorkspaceDiffHook,
  type ModelAdapter,
  type ModelRequest,
  type ModelResponse,
} from "../src/runtime/index.ts";

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-harness-headroom-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "app.txt"), "hello\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

test("createPythonReplTool persists state across calls, resets, and recovers from timeout", async () => {
  const repo = makeTempRepo();
  const repl = createPythonReplTool({ cwd: repo, defaultTimeoutMs: 5000 });
  const ctx = { workspaceRoot: repo, sessionRef: sessionRef("repl") };

  try {
    const r1 = await repl.tool.execute({ code: "val = 41\nprint('set')" }, ctx);
    assert.equal(r1.isError, false);
    assert.match(r1.output, /set/);

    const r2 = await repl.tool.execute({ code: "print(val + 1)" }, ctx);
    assert.equal(r2.isError, false);
    assert.equal(r2.output.trim(), "42");

    // Runtime error does not kill worker
    const rErr = await repl.tool.execute({ code: "1 / 0" }, ctx);
    assert.equal(rErr.isError, true);
    assert.match(rErr.output, /ZeroDivisionError/);

    // State still intact after exception
    const r3 = await repl.tool.execute({ code: "print(val)" }, ctx);
    assert.equal(r3.isError, false);
    assert.equal(r3.output.trim(), "41");

    // Reset clears namespace
    const rReset = await repl.tool.execute({ code: "print('val' in globals())", reset: true }, ctx);
    assert.equal(rReset.isError, false);
    assert.equal(rReset.output.trim(), "False");

    // Timeout kills worker and next call recovers cleanly
    const rTo = await repl.tool.execute({ code: "import time; time.sleep(5)", timeoutMs: 120 }, ctx);
    assert.equal(rTo.isError, true);
    assert.match(rTo.output, /timed out/i);

    const rAfter = await repl.tool.execute({ code: "print('recovered')" }, ctx);
    assert.equal(rAfter.isError, false);
    assert.equal(rAfter.output.trim(), "recovered");
  } finally {
    repl.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("AgentRuntime per-step watchdog aborts runaway step and recovers cleanly", async () => {
  const repo = makeTempRepo();
  try {
    const store = new GitCliStore({ repoRoot: repo });
    const sessions = new SessionStore(store);
    const ref = sessionRef("watchdog");
    let calls = 0;

    const flakyModel: ModelAdapter = {
      id: "slow-mock",
      async complete(req: ModelRequest): Promise<ModelResponse> {
        calls++;
        if (calls === 1) {
          await new Promise<void>((_resolve, reject) => {
            req.signal?.addEventListener("abort", () => reject(new Error("aborted by watchdog")), {
              once: true,
            });
          });
        }
        const sawNotice = req.messages.some(
          (m) => m.role === "user" && m.content.includes("Harness Step-Watchdog Notice"),
        );
        assert.equal(sawNotice, true, "expected step-watchdog notice on retry");
        return { content: "recovered answer", toolCalls: [], stopReason: "end_turn" };
      },
    };

    const runtime = new AgentRuntime({
      sessions,
      model: flakyModel,
      workspaceRoot: repo,
      stepTimeoutMs: 60,
    });

    const res = await runtime.runTurn({ sessionRef: ref, userInput: "solve task" });
    assert.equal(res.stopReason, "completed");
    assert.equal(res.assistantText, "recovered answer");
    assert.equal(calls, 2);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("createWorkspaceDiffHook flags stray temporary files once before exit", async () => {
  const repo = makeTempRepo();
  try {
    const store = new GitCliStore({ repoRoot: repo });
    const sessions = new SessionStore(store);
    const ref = sessionRef("ws-audit");

    // Seed an initial Turn 0 commit so initialCommitSha exists
    sessions.commitTurn({
      sessionRef: ref,
      title: "seed",
      events: [{ type: "message", message: { role: "user", content: "init" } }],
      snapshotWorkspace: true,
    });

    let step = 0;
    const model = new MockModelAdapter("mock", (req) => {
      step++;
      if (step === 1) {
        return {
          content: "creating temp file",
          toolCalls: [
            {
              id: "tc1",
              name: "write",
              arguments: JSON.stringify({ path: "debug_scratch.tmp", content: "temp\n" }),
            },
          ],
          stopReason: "tool_use",
        };
      }
      if (step === 2) {
        // Attempt to finish while stray .tmp file still exists
        return { content: "all done", toolCalls: [], stopReason: "end_turn" };
      }
      // Step 3 must see the workspace audit notice
      const sawAudit = req.messages.some(
        (m) => m.role === "user" && m.content.includes("Harness Workspace Audit") && m.content.includes("debug_scratch.tmp"),
      );
      assert.equal(sawAudit, true, "expected workspace audit warning for debug_scratch.tmp");
      return { content: "acknowledged and finished", toolCalls: [], stopReason: "end_turn" };
    });

    const runtime = new AgentRuntime({
      sessions,
      model,
      workspaceRoot: repo,
      tools: createCoreTools(),
      hooks: [createWorkspaceDiffHook({ sessions })],
    });

    const res = await runtime.runTurn({ sessionRef: ref, userInput: "do work" });
    assert.equal(res.stopReason, "completed");
    assert.equal(res.assistantText, "acknowledged and finished");
    assert.equal(step, 3);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
