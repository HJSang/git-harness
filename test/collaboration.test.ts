import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { GitCliStore, InMemoryObjectStore } from "../src/git-store/index.ts";
import { SessionStore, agentRef, sessionRef } from "../src/session/index.ts";
import {
  CollaborationStore,
  REVIEW_NOTES_REF,
  SubagentOrchestrator,
  createIssueTool,
  createReviewTool,
  reviewApprovalGate,
} from "../src/orchestrator/index.ts";

function makeTempRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "git-harness-collab-"));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const x = 1;\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

test("CollaborationStore (InMemory): Issue lifecycle + CAS claim + Author/Reviewer comment/resolve/approve loop", () => {
  const store = new InMemoryObjectStore();
  const sessions = new SessionStore(store);
  const collab = new CollaborationStore(store);

  // 1. Open, list, and atomically claim an issue
  const issue = collab.openIssue({
    id: "42",
    title: "Fix off-by-one in parser",
    body: "Boundary index drops last token.",
    author: "coordinator",
    labels: ["bug"],
  });
  assert.equal(issue.status, "open");
  assert.equal(collab.listIssues("open").length, 1);

  const prBranch = agentRef("pr-42");
  const claimed = collab.claimIssue("42", "coder-a", prBranch);
  assert.equal(claimed.status, "in_progress");
  assert.equal(claimed.assignee, "coder-a");
  assert.equal(claimed.branchRef, prBranch);

  // Second agent cannot steal an already-claimed issue
  assert.throws(() => collab.claimIssue("42", "coder-b"), /already claimed by 'coder-a'/);

  collab.commentIssue("42", "coder-a", "Reproduced with unit test.");
  assert.equal(collab.getIssue("42")!.comments.length, 1);

  // 2. Author commits sha1 on PR branch
  const sha1 = sessions.commitTurn({
    sessionRef: prBranch,
    title: "initial fix attempt",
    events: [{ type: "assistant", content: "updated parser" }],
    snapshotWorkspace: false,
  });

  // Reviewer leaves inline comment + CHANGES_REQUESTED on sha1
  const thread = collab.addReviewComment({
    branchRef: prBranch,
    commitSha: sha1,
    author: "reviewer-b",
    file: "src/parser.ts",
    line: 88,
    body: "Handle empty input before indexing.",
  });
  collab.submitReview({
    branchRef: prBranch,
    commitSha: sha1,
    reviewer: "reviewer-b",
    verdict: "CHANGES_REQUESTED",
    summary: "Needs empty-input guard.",
  });

  const beforeFix = collab.canMerge(prBranch, sha1);
  assert.equal(beforeFix.ready, false);
  assert.equal(beforeFix.unresolvedThreads.length, 1);
  assert.match(beforeFix.reasons.join(" "), /unresolved comment thread/);
  assert.match(beforeFix.reasons.join(" "), /CHANGES_REQUESTED/);

  // 3. Author replies, commits sha2, and resolves thread pointing to fixCommitSha=sha2
  const sha2 = sessions.commitTurn({
    sessionRef: prBranch,
    title: "add empty input guard",
    events: [{ type: "assistant", content: "added guard" }],
    snapshotWorkspace: false,
  });
  collab.addReviewComment({
    branchRef: prBranch,
    commitSha: sha2,
    author: "coder-a",
    threadId: thread.threadId,
    body: "Added empty check in latest commit.",
  });
  const resolved = collab.resolveThread({
    branchRef: prBranch,
    threadId: thread.threadId,
    resolvedBy: "coder-a",
    fixCommitSha: sha2,
  });
  assert.equal(resolved.status, "resolved");
  assert.equal(resolved.fixCommitSha, sha2);
  assert.equal(resolved.comments.length, 2);

  // Even with 0 unresolved threads, sha2 still lacks an APPROVED verdict on sha2
  const awaitingApproval = collab.canMerge(prBranch, sha2);
  assert.equal(awaitingApproval.ready, false);
  assert.equal(awaitingApproval.unresolvedThreads.length, 0);
  assert.match(awaitingApproval.reasons.join(" "), /no APPROVED review on current HEAD/);

  // 4. Reviewer approves sha2 -> ready to merge!
  collab.submitReview({
    branchRef: prBranch,
    commitSha: sha2,
    reviewer: "reviewer-b",
    verdict: "APPROVED",
    summary: "LGTM",
  });
  assert.equal(collab.canMerge(prBranch, sha2).ready, true);

  // Pushing a new commit sha3 automatically invalidates stale approval on sha2
  const sha3 = sessions.commitTurn({
    sessionRef: prBranch,
    title: "unreviewed follow-up",
    events: [{ type: "assistant", content: "tweaked formatting" }],
    snapshotWorkspace: false,
  });
  assert.equal(collab.canMerge(prBranch, sha3).ready, false);

  // Close issue linked to sha2
  const closed = collab.closeIssue("42", "coordinator", { commitSha: sha2 });
  assert.equal(closed.status, "closed");
  assert.equal(closed.closedByCommit, sha2);
});

test("CollaborationStore E2E (GitCliStore): zero host-repo pollution, Git notes mirror, tools, and reviewApprovalGate", async () => {
  const repo = makeTempRepo();
  try {
    const store = new GitCliStore({ repoRoot: repo });
    const sessions = new SessionStore(store);
    const collab = new CollaborationStore(store);
    const orch = new SubagentOrchestrator({ store, sessions, workspaceRoot: repo });

    const mainRef = sessionRef("main");
    sessions.commitTurn({
      sessionRef: mainRef,
      title: "seed main",
      events: [{ type: "user", content: "start" }],
      snapshotWorkspace: true,
    });

    const issueTool = createIssueTool(collab, { defaultAuthor: "lead" });
    const reviewTool = createReviewTool(collab, { defaultAuthor: "reviewer-1" });
    const toolCtx = { workspaceRoot: repo, sessionRef: mainRef };

    // Open & claim via issue tool
    const openRes = await issueTool.execute(
      { action: "open", id: "101", title: "Add helper", body: "Need add(a,b)" },
      toolCtx,
    );
    assert.equal(openRes.isError, false);

    // Spawn subagent branch and commit work
    const handle = orch.spawn({
      agentId: "pr-101",
      parentSessionRef: mainRef,
      contextMode: "fork",
      useWorktree: false,
    });
    const headSha = sessions.commitTurn({
      sessionRef: handle.ref,
      title: "implement helper",
      events: [{ type: "assistant", content: "done" }],
      snapshotWorkspace: true,
    });

    // Gate blocks before approval
    const gate = reviewApprovalGate(collab);
    const reportBlocked = await orch.review(handle, [gate]);
    assert.equal(reportBlocked.passed, false);

    // Reviewer posts comment -> resolves -> approves via review tool
    const cRes = await reviewTool.execute(
      {
        action: "comment",
        branchRef: handle.ref,
        commitSha: headSha,
        file: "app.ts",
        line: 1,
        body: "Looks clean, just confirm export.",
      },
      toolCtx,
    );
    assert.equal(cRes.isError, false);
    const threadId = (JSON.parse(cRes.output) as { threadId: string }).threadId;

    const rRes = await reviewTool.execute(
      { action: "resolve", branchRef: handle.ref, threadId, fixCommitSha: headSha },
      toolCtx,
    );
    assert.equal(rRes.isError, false);

    const sRes = await reviewTool.execute(
      {
        action: "submit",
        branchRef: handle.ref,
        commitSha: headSha,
        verdict: "APPROVED",
        body: "All checks pass",
      },
      toolCtx,
    );
    assert.equal(sRes.isError, false);

    // Native Git note was mirrored on headSha
    const rawNote = store.readNote(REVIEW_NOTES_REF, headSha);
    assert.ok(rawNote && rawNote.includes("APPROVED"));

    // Gate now passes!
    const reportPass = await orch.review(handle, [gate]);
    assert.equal(reportPass.passed, true);

    // Host repo remains 100% clean (P0-2 zero host-repo pollution)
    const status = execFileSync("git", ["status", "--porcelain"], { cwd: repo, encoding: "utf8" });
    assert.equal(status.trim(), "");
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});
