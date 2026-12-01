import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { GitCliStore } from "../src/git-store/index.ts";
import { SessionStore, sessionRef } from "../src/session/index.ts";
import { createPythonReplTool, createGitReplBindings } from "../src/runtime/index.ts";

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-harness-rlm-test-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "frame.json"), JSON.stringify({ step: 0, grid: [[0, 1], [2, 3]] }));
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

test("Git-native RLM python_repl: inspects historical Git frames/events, runs parallel subagents, and enforces guardrails", async () => {
  const repo = makeTempRepo();
  const store = new GitCliStore({ repoRoot: repo });
  const sessions = new SessionStore(store);
  const ref = sessionRef("rlm-main");

  // Commit two workspace snapshots with different frame.json states
  const sha1 = sessions.commitTurn({
    sessionRef: ref,
    title: "step 1: initial frame",
    events: [{ type: "user", content: "start game" }],
    snapshotWorkspace: true,
  });

  fs.writeFileSync(path.join(repo, "frame.json"), JSON.stringify({ step: 1, grid: [[0, 9], [2, 3]] }));
  const sha2 = sessions.commitTurn({
    sessionRef: ref,
    title: "step 2: clicked (1,0)",
    events: [{ type: "assistant", content: "clicked (1,0)" }],
    snapshotWorkspace: true,
  });

  const bindings = createGitReplBindings({
    sessions,
    maxDepth: 2,
    maxParallel: 3,
    async runSubagent(req) {
      // Fork an isolated agent branch & commit a finding
      const childSha = sessions.commitTurn({
        sessionRef: req.branchRef,
        title: `subagent ${req.name}`,
        events: [{ type: "assistant", content: `Analyzed: ${req.task}` }],
        snapshotWorkspace: false,
      });
      return {
        ok: true,
        branch_ref: req.branchRef,
        head_sha: childSha,
        summary: `DONE[${req.name}]: ${req.task}`,
        steps: 1,
      };
    },
  });

  const repl = createPythonReplTool({
    cwd: repo,
    defaultTimeoutMs: 15_000,
    onRewind: (fn) => sessions.onRewind(fn),
    rpcHandlers: bindings.rpcHandlers,
    extraDescription: bindings.extraDescription,
  });

  try {
    // 1. Inspect Git history & read historical frame.json snapshots from Python
    const res1 = await repl.tool.execute(
      {
        code: `
import json
commits = harness.log(limit=5)
frames = [json.loads(harness.read_file(c["sha"], "frame.json")) for c in commits]
ev = harness.read_events(commits[0]["sha"])
diff = harness.diff(commits[1]["sha"], commits[0]["sha"])
cached_val = 42
print(json.dumps({
    "n_commits": len(commits),
    "steps": [f["step"] for f in frames],
    "cell_0_1": [f["grid"][0][1] for f in frames],
    "latest_title": ev["title"],
    "diff_modified": diff["modified"],
}))
`,
      },
      { workspaceRoot: repo, sessionRef: ref },
    );
    assert.equal(res1.isError, false, res1.output);
    const parsed1 = JSON.parse(res1.output.trim());
    assert.equal(parsed1.n_commits, 2);
    assert.deepEqual(parsed1.steps, [1, 0]);
    assert.deepEqual(parsed1.cell_0_1, [9, 1]);
    assert.equal(parsed1.latest_title, "step 2: clicked (1,0)");
    assert.ok(parsed1.diff_modified.includes("frame.json"));

    // 2. Fan out parallel hypothesis-testing sub-agents directly from Python
    const res2 = await repl.tool.execute(
      {
        code: `
res = harness.parallel([
    {"name": "hyp-a", "task": "Check boundary shift rule"},
    {"name": "hyp-b", "task": "Check win alignment rule"},
])
print(json.dumps({
    "cached_val": cached_val,
    "count": len(res),
    "branches": [r["branch_ref"] for r in res],
    "summaries": [r["summary"] for r in res],
}))
`,
      },
      { workspaceRoot: repo, sessionRef: ref },
    );
    assert.equal(res2.isError, false, res2.output);
    const parsed2 = JSON.parse(res2.output.trim());
    assert.equal(parsed2.cached_val, 42);
    assert.equal(parsed2.count, 2);
    assert.ok(parsed2.branches[0].startsWith("refs/harness/agents/hyp-a-"));
    assert.ok(parsed2.branches[1].startsWith("refs/harness/agents/hyp-b-"));
    assert.equal(bindings.getSpawnedSubagents().length, 2);

    // 3. Guardrail: maxParallel=3 rejects 4 parallel tasks
    const res3 = await repl.tool.execute(
      {
        code: `
harness.parallel([{"task": "1"}, {"task": "2"}, {"task": "3"}, {"task": "4"}])
`,
      },
      { workspaceRoot: repo, sessionRef: ref },
    );
    assert.equal(res3.isError, true);
    assert.match(res3.output, /exceeding maxParallel=3/);

    // 4. Co-atomic rewind resets Python RAM while preserving `harness` bridge
    sessions.rewind(ref, sha1);
    const res4 = await repl.tool.execute(
      {
        code: `
print("has_cached:", "cached_val" in globals(), "commits_after_rewind:", len(harness.log(5)))
`,
      },
      { workspaceRoot: repo, sessionRef: ref },
    );
    assert.equal(res4.isError, false, res4.output);
    assert.match(res4.output, /python_repl reset after session rewind/);
    assert.match(res4.output, /has_cached: False commits_after_rewind: 1/);
  } finally {
    repl.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Git-native RLM python_repl: enforces maxDepth recursion limit", async () => {
  const repo = makeTempRepo();
  const store = new GitCliStore({ repoRoot: repo });
  const sessions = new SessionStore(store);
  const ref = sessionRef("rlm-depth");

  const bindings = createGitReplBindings({
    sessions,
    depth: 2,
    maxDepth: 2,
    async runSubagent() {
      throw new Error("should not be called");
    },
  });

  const repl = createPythonReplTool({
    cwd: repo,
    defaultTimeoutMs: 10_000,
    rpcHandlers: bindings.rpcHandlers,
  });

  try {
    const res = await repl.tool.execute(
      { code: `harness.subagent("recurse forever")` },
      { workspaceRoot: repo, sessionRef: ref },
    );
    assert.equal(res.isError, true);
    assert.match(res.output, /Max subagent recursion depth \(2\) reached/);
  } finally {
    repl.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

test("Git-native RLM python_repl: harness.view_image attaches workspace & historical Git PNGs and blocks path escape", async () => {
  const repo = makeTempRepo();
  const store = new GitCliStore({ repoRoot: repo });
  const sessions = new SessionStore(store);
  const ref = sessionRef("rlm-vision");

  // 1x1 valid PNG bytes (version 1) and slightly different bytes (version 2)
  const pngV1 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
    "base64",
  );
  const pngV2 = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
    "base64",
  );

  fs.writeFileSync(path.join(repo, "frame.png"), pngV1);
  const sha1 = sessions.commitTurn({
    sessionRef: ref,
    title: "frame v1",
    events: [{ type: "user", content: "v1" }],
    snapshotWorkspace: true,
  });

  fs.writeFileSync(path.join(repo, "frame.png"), pngV2);
  sessions.commitTurn({
    sessionRef: ref,
    title: "frame v2",
    events: [{ type: "user", content: "v2" }],
    snapshotWorkspace: true,
  });

  const bindings = createGitReplBindings({ sessions });
  const repl = createPythonReplTool({
    cwd: repo,
    defaultTimeoutMs: 10_000,
    rpcHandlers: bindings.rpcHandlers,
  });

  try {
    // 1. Attach both current workspace frame.png AND historical commit sha1 frame.png in one REPL turn
    const res = await repl.tool.execute(
      {
        code: `
import json
r_cur = harness.view_image("frame.png")
r_old = harness.view_image("frame.png", sha="${sha1}")
print(json.dumps({"cur": r_cur, "old": r_old}))
`,
      },
      { workspaceRoot: repo, sessionRef: ref },
    );
    assert.equal(res.isError, false, res.output);
    assert.equal(res.images?.length, 2);
    assert.equal(res.images?.[0]?.mimeType, "image/png");
    assert.equal(res.images?.[0]?.data, pngV2.toString("base64"));
    assert.equal(res.images?.[1]?.mimeType, "image/png");
    assert.equal(res.images?.[1]?.data, pngV1.toString("base64"));

    // 2. Subsequent REPL turn without view_image must NOT leak prior images
    const res2 = await repl.tool.execute(
      { code: `print("no images here")` },
      { workspaceRoot: repo, sessionRef: ref },
    );
    assert.equal(res2.isError, false);
    assert.equal(res2.images, undefined);

    // 3. Path escape is blocked
    const res3 = await repl.tool.execute(
      { code: `harness.view_image("../outside.png")` },
      { workspaceRoot: repo, sessionRef: ref },
    );
    assert.equal(res3.isError, true);
    assert.match(res3.output, /escapes workspace boundary/);
  } finally {
    repl.close();
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
