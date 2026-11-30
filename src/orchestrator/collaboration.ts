import crypto from "node:crypto";
import type { ObjectStore, Sha } from "../git-store/types.ts";
import { REVIEW_NOTES_REF } from "./orchestrator.ts";
import type { ReviewGate } from "./types.ts";

export const ISSUE_REF_PREFIX = "refs/harness/issues/";
export const REVIEW_STREAM_REF_PREFIX = "refs/harness/reviews/";

const decoder = new TextDecoder("utf-8");

function sanitizeRefSegment(raw: string): string {
  return raw
    .trim()
    .replace(/^refs\/harness\//, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "") || "default";
}

export function issueRef(issueId: string): string {
  return `${ISSUE_REF_PREFIX}${sanitizeRefSegment(issueId)}`;
}

export function reviewStreamRef(branchOrPrId: string): string {
  return `${REVIEW_STREAM_REF_PREFIX}${sanitizeRefSegment(branchOrPrId)}`;
}

// ============================================================================
// Issue Event Types & State
// ============================================================================

export type IssueStatus = "open" | "in_progress" | "closed";

export type IssueEvent =
  | {
      type: "open";
      issueId: string;
      title: string;
      body: string;
      author: string;
      labels?: string[];
      createdAt: string;
    }
  | {
      type: "claim";
      assignee: string;
      branchRef?: string;
      createdAt: string;
    }
  | {
      type: "comment";
      commentId: string;
      author: string;
      body: string;
      createdAt: string;
    }
  | {
      type: "close";
      author: string;
      commitSha?: Sha;
      reason?: string;
      createdAt: string;
    }
  | {
      type: "reopen";
      author: string;
      reason?: string;
      createdAt: string;
    };

export interface IssueComment {
  commentId: string;
  author: string;
  body: string;
  createdAt: string;
  eventSha: Sha;
}

export interface IssueRecord {
  id: string;
  ref: string;
  headSha: Sha;
  title: string;
  body: string;
  author: string;
  status: IssueStatus;
  assignee: string | null;
  branchRef: string | null;
  labels: string[];
  comments: IssueComment[];
  closedByCommit: Sha | null;
  createdAt: string;
  updatedAt: string;
}

// ============================================================================
// Review & Inline Comment Thread Types
// ============================================================================

export type ReviewVerdict = "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";

export type ReviewStreamEvent =
  | {
      type: "comment";
      threadId: string;
      commentId: string;
      commitSha: Sha;
      author: string;
      body: string;
      file?: string;
      line?: number;
      createdAt: string;
    }
  | {
      type: "resolve";
      threadId: string;
      resolvedBy: string;
      fixCommitSha?: Sha;
      note?: string;
      createdAt: string;
    }
  | {
      type: "reopen_thread";
      threadId: string;
      author: string;
      body?: string;
      createdAt: string;
    }
  | {
      type: "review";
      reviewer: string;
      commitSha: Sha;
      verdict: ReviewVerdict;
      summary: string;
      createdAt: string;
    };

export interface ThreadComment {
  commentId: string;
  author: string;
  body: string;
  commitSha: Sha;
  createdAt: string;
  eventSha: Sha;
}

export interface CommentThread {
  threadId: string;
  commitSha: Sha;
  file?: string;
  line?: number;
  status: "open" | "resolved";
  resolvedBy: string | null;
  fixCommitSha: Sha | null;
  comments: ThreadComment[];
}

export interface ReviewSubmission {
  reviewer: string;
  commitSha: Sha;
  verdict: ReviewVerdict;
  summary: string;
  createdAt: string;
  eventSha: Sha;
}

export interface MergeReadiness {
  ready: boolean;
  branchRef: string;
  headSha: Sha;
  reasons: string[];
  unresolvedThreads: CommentThread[];
  reviewsOnHead: ReviewSubmission[];
  allReviews: ReviewSubmission[];
}

// ============================================================================
// Git-Native Collaboration Store (Issues + PR Comments + Reviews + Resolve)
// ============================================================================

/**
 * Layer 3 Git-native collaboration ledger built purely on `ObjectStore`.
 *
 * Stores issues (`refs/harness/issues/<id>`) and review comment/verdict streams
 * (`refs/harness/reviews/<branch>`) as append-only Git commit chains with CAS
 * `updateRef`, leaving the host repository's index and user branches untouched.
 */
export class CollaborationStore {
  private readonly store: ObjectStore;

  constructor(store: ObjectStore) {
    this.store = store;
  }

  private appendEventCommit(
    ref: string,
    event: object,
    subject: string,
    trailers: Array<[string, string]>,
    expectedOldSha?: Sha,
  ): Sha {
    const prevHead = expectedOldSha !== undefined ? expectedOldSha : (this.store.readRef(ref) ?? "");
    const blobSha = this.store.writeBlob(`${JSON.stringify(event, null, 2)}\n`);
    const treeSha = this.store.writeTree([
      { mode: "100644", type: "blob", sha: blobSha, name: "event.json" },
    ]);
    const trailerLines = trailers.map(([k, v]) => `${k}: ${v}`).join("\n");
    const message = `${subject}\n\n${trailerLines}\n`;
    const commitSha = this.store.commitTree({
      tree: treeSha,
      parents: prevHead ? [prevHead] : [],
      message,
    });
    this.store.updateRef(ref, commitSha, prevHead);
    return commitSha;
  }

  private readEventChain<T>(ref: string): Array<{ sha: Sha; event: T }> {
    const head = this.store.readRef(ref);
    if (!head) return [];
    const chain: Array<{ sha: Sha; event: T }> = [];
    let cursor: Sha | null = head;
    const seen = new Set<string>();
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor);
      const commit = this.store.readCommit(cursor);
      const entry = this.store.resolvePath(commit.tree, "event.json");
      if (entry && entry.type === "blob") {
        const raw = decoder.decode(this.store.readBlob(entry.sha));
        chain.push({ sha: cursor, event: JSON.parse(raw) as T });
      }
      cursor = commit.parents[0] ?? null;
    }
    chain.reverse();
    return chain;
  }

  // --------------------------------------------------------------------------
  // Issues
  // --------------------------------------------------------------------------

  openIssue(input: {
    id?: string;
    title: string;
    body: string;
    author: string;
    labels?: string[];
  }): IssueRecord {
    const id = input.id ? sanitizeRefSegment(input.id) : crypto.randomBytes(4).toString("hex");
    const ref = issueRef(id);
    if (this.store.readRef(ref)) {
      throw new Error(`Issue '${id}' already exists`);
    }
    const now = new Date().toISOString();
    const event: IssueEvent = {
      type: "open",
      issueId: id,
      title: input.title,
      body: input.body,
      author: input.author,
      labels: input.labels ?? [],
      createdAt: now,
    };
    this.appendEventCommit(
      ref,
      event,
      `issue(${id}): open ${input.title}`,
      [
        ["Harness-Kind", "issue"],
        ["Issue-Id", id],
        ["Issue-Action", "open"],
        ["Author-Id", input.author],
      ],
      "",
    );
    return this.getIssue(id)!;
  }

  /**
   * Atomically claim an open issue via CAS `updateRef`.
   * Throws if the issue is already claimed by another assignee or closed.
   */
  claimIssue(issueId: string, assignee: string, branchRef?: string): IssueRecord {
    const issue = this.getIssue(issueId);
    if (!issue) throw new Error(`Issue '${issueId}' not found`);
    if (issue.status === "closed") {
      throw new Error(`Issue '${issueId}' is already closed`);
    }
    if (issue.assignee && issue.assignee !== assignee) {
      throw new Error(`Issue '${issueId}' is already claimed by '${issue.assignee}'`);
    }
    const event: IssueEvent = {
      type: "claim",
      assignee,
      branchRef,
      createdAt: new Date().toISOString(),
    };
    this.appendEventCommit(
      issue.ref,
      event,
      `issue(${issue.id}): claim by ${assignee}`,
      [
        ["Harness-Kind", "issue"],
        ["Issue-Id", issue.id],
        ["Issue-Action", "claim"],
        ["Assignee", assignee],
      ],
      issue.headSha,
    );
    return this.getIssue(issue.id)!;
  }

  commentIssue(issueId: string, author: string, body: string): IssueRecord {
    const issue = this.getIssue(issueId);
    if (!issue) throw new Error(`Issue '${issueId}' not found`);
    const event: IssueEvent = {
      type: "comment",
      commentId: crypto.randomBytes(4).toString("hex"),
      author,
      body,
      createdAt: new Date().toISOString(),
    };
    this.appendEventCommit(
      issue.ref,
      event,
      `issue(${issue.id}): comment by ${author}`,
      [
        ["Harness-Kind", "issue"],
        ["Issue-Id", issue.id],
        ["Issue-Action", "comment"],
        ["Author-Id", author],
      ],
      issue.headSha,
    );
    return this.getIssue(issue.id)!;
  }

  closeIssue(issueId: string, author: string, opts?: { commitSha?: Sha; reason?: string }): IssueRecord {
    const issue = this.getIssue(issueId);
    if (!issue) throw new Error(`Issue '${issueId}' not found`);
    const event: IssueEvent = {
      type: "close",
      author,
      commitSha: opts?.commitSha,
      reason: opts?.reason,
      createdAt: new Date().toISOString(),
    };
    this.appendEventCommit(
      issue.ref,
      event,
      `issue(${issue.id}): close`,
      [
        ["Harness-Kind", "issue"],
        ["Issue-Id", issue.id],
        ["Issue-Action", "close"],
        ...(opts?.commitSha ? ([["Closed-By-Commit", opts.commitSha]] as Array<[string, string]>) : []),
      ],
      issue.headSha,
    );
    return this.getIssue(issue.id)!;
  }

  getIssue(issueId: string): IssueRecord | null {
    const ref = issueRef(issueId);
    const chain = this.readEventChain<IssueEvent>(ref);
    if (chain.length === 0) return null;

    let record: IssueRecord | null = null;
    for (const { sha, event } of chain) {
      if (event.type === "open") {
        record = {
          id: event.issueId,
          ref,
          headSha: sha,
          title: event.title,
          body: event.body,
          author: event.author,
          status: "open",
          assignee: null,
          branchRef: null,
          labels: [...(event.labels ?? [])],
          comments: [],
          closedByCommit: null,
          createdAt: event.createdAt,
          updatedAt: event.createdAt,
        };
      } else if (record) {
        record.headSha = sha;
        record.updatedAt = event.createdAt;
        if (event.type === "claim") {
          record.assignee = event.assignee;
          record.status = "in_progress";
          if (event.branchRef) record.branchRef = event.branchRef;
        } else if (event.type === "comment") {
          record.comments.push({
            commentId: event.commentId,
            author: event.author,
            body: event.body,
            createdAt: event.createdAt,
            eventSha: sha,
          });
        } else if (event.type === "close") {
          record.status = "closed";
          record.closedByCommit = event.commitSha ?? null;
        } else if (event.type === "reopen") {
          record.status = record.assignee ? "in_progress" : "open";
          record.closedByCommit = null;
        }
      }
    }
    return record;
  }

  listIssues(status?: IssueStatus): IssueRecord[] {
    const refs = this.store.listRefs(ISSUE_REF_PREFIX);
    const out: IssueRecord[] = [];
    for (const entry of refs) {
      const id = entry.ref.slice(ISSUE_REF_PREFIX.length);
      const issue = this.getIssue(id);
      if (issue && (!status || issue.status === status)) {
        out.push(issue);
      }
    }
    return out;
  }

  // --------------------------------------------------------------------------
  // Review Comments, Threads, Resolve & Verdicts
  // --------------------------------------------------------------------------

  addReviewComment(input: {
    branchRef: string;
    commitSha: Sha;
    author: string;
    body: string;
    file?: string;
    line?: number;
    threadId?: string;
  }): CommentThread {
    const ref = reviewStreamRef(input.branchRef);
    const threadId = input.threadId ?? `t-${crypto.randomBytes(4).toString("hex")}`;
    const commentId = `c-${crypto.randomBytes(4).toString("hex")}`;
    const event: ReviewStreamEvent = {
      type: "comment",
      threadId,
      commentId,
      commitSha: input.commitSha,
      author: input.author,
      body: input.body,
      file: input.file,
      line: input.line,
      createdAt: new Date().toISOString(),
    };
    const loc = input.file ? `${input.file}${input.line !== undefined ? `:${input.line}` : ""}` : "general";
    this.appendEventCommit(ref, event, `review(${threadId}): comment on ${loc}`, [
      ["Harness-Kind", "review-comment"],
      ["Thread-Id", threadId],
      ["Target-Commit", input.commitSha],
      ["Author-Id", input.author],
    ]);
    return this.listThreads(input.branchRef).find((t) => t.threadId === threadId)!;
  }

  resolveThread(input: {
    branchRef: string;
    threadId: string;
    resolvedBy: string;
    fixCommitSha?: Sha;
    note?: string;
  }): CommentThread {
    const existing = this.listThreads(input.branchRef).find((t) => t.threadId === input.threadId);
    if (!existing) {
      throw new Error(`Review thread '${input.threadId}' not found for '${input.branchRef}'`);
    }
    const ref = reviewStreamRef(input.branchRef);
    const event: ReviewStreamEvent = {
      type: "resolve",
      threadId: input.threadId,
      resolvedBy: input.resolvedBy,
      fixCommitSha: input.fixCommitSha,
      note: input.note,
      createdAt: new Date().toISOString(),
    };
    this.appendEventCommit(ref, event, `review(${input.threadId}): resolve`, [
      ["Harness-Kind", "review-resolve"],
      ["Thread-Id", input.threadId],
      ["Resolved-By", input.resolvedBy],
      ...(input.fixCommitSha ? ([["Fix-Commit", input.fixCommitSha]] as Array<[string, string]>) : []),
    ]);
    return this.listThreads(input.branchRef).find((t) => t.threadId === input.threadId)!;
  }

  submitReview(input: {
    branchRef: string;
    commitSha: Sha;
    reviewer: string;
    verdict: ReviewVerdict;
    summary: string;
  }): ReviewSubmission {
    const ref = reviewStreamRef(input.branchRef);
    const event: ReviewStreamEvent = {
      type: "review",
      reviewer: input.reviewer,
      commitSha: input.commitSha,
      verdict: input.verdict,
      summary: input.summary,
      createdAt: new Date().toISOString(),
    };
    const sha = this.appendEventCommit(ref, event, `review: ${input.verdict} by ${input.reviewer}`, [
      ["Harness-Kind", "review-verdict"],
      ["Review-Verdict", input.verdict],
      ["Target-Commit", input.commitSha],
      ["Reviewer-Id", input.reviewer],
    ]);

    // Mirror onto native Git notes on the reviewed commit for `git notes show` inspection
    try {
      this.store.writeNote(
        REVIEW_NOTES_REF,
        input.commitSha,
        JSON.stringify(
          {
            branchRef: input.branchRef,
            commitSha: input.commitSha,
            reviewer: input.reviewer,
            verdict: input.verdict,
            summary: input.summary,
            createdAt: event.createdAt,
          },
          null,
          2,
        ),
      );
    } catch {
      // Best-effort note mirror (target commit may not exist yet in synthetic unit tests)
    }

    return {
      reviewer: input.reviewer,
      commitSha: input.commitSha,
      verdict: input.verdict,
      summary: input.summary,
      createdAt: event.createdAt,
      eventSha: sha,
    };
  }

  listThreads(branchRef: string, opts?: { status?: "open" | "resolved" }): CommentThread[] {
    const ref = reviewStreamRef(branchRef);
    const chain = this.readEventChain<ReviewStreamEvent>(ref);
    const threads = new Map<string, CommentThread>();

    for (const { sha, event } of chain) {
      if (event.type === "comment") {
        let t = threads.get(event.threadId);
        if (!t) {
          t = {
            threadId: event.threadId,
            commitSha: event.commitSha,
            file: event.file,
            line: event.line,
            status: "open",
            resolvedBy: null,
            fixCommitSha: null,
            comments: [],
          };
          threads.set(event.threadId, t);
        }
        t.comments.push({
          commentId: event.commentId,
          author: event.author,
          body: event.body,
          commitSha: event.commitSha,
          createdAt: event.createdAt,
          eventSha: sha,
        });
      } else if (event.type === "resolve") {
        const t = threads.get(event.threadId);
        if (t) {
          t.status = "resolved";
          t.resolvedBy = event.resolvedBy;
          t.fixCommitSha = event.fixCommitSha ?? null;
        }
      } else if (event.type === "reopen_thread") {
        const t = threads.get(event.threadId);
        if (t) {
          t.status = "open";
          t.resolvedBy = null;
          t.fixCommitSha = null;
        }
      }
    }

    const list = [...threads.values()];
    return opts?.status ? list.filter((t) => t.status === opts.status) : list;
  }

  listReviews(branchRef: string): ReviewSubmission[] {
    const ref = reviewStreamRef(branchRef);
    const chain = this.readEventChain<ReviewStreamEvent>(ref);
    const reviews: ReviewSubmission[] = [];
    for (const { sha, event } of chain) {
      if (event.type === "review") {
        reviews.push({
          reviewer: event.reviewer,
          commitSha: event.commitSha,
          verdict: event.verdict,
          summary: event.summary,
          createdAt: event.createdAt,
          eventSha: sha,
        });
      }
    }
    return reviews;
  }

  /**
   * Evaluate whether `branchRef` at `headSha` is ready to merge:
   *  1. Zero unresolved comment threads.
   *  2. At least one `APPROVED` verdict on the exact `headSha` (stale approvals on older SHAs do not count).
   *  3. No `CHANGES_REQUESTED` verdict on `headSha` after the latest approval.
   */
  canMerge(branchRef: string, headSha: Sha): MergeReadiness {
    const unresolvedThreads = this.listThreads(branchRef, { status: "open" });
    const allReviews = this.listReviews(branchRef);
    const reviewsOnHead = allReviews.filter((r) => r.commitSha === headSha);
    const reasons: string[] = [];

    if (unresolvedThreads.length > 0) {
      reasons.push(
        `${unresolvedThreads.length} unresolved comment thread(s): ${unresolvedThreads.map((t) => t.threadId).join(", ")}`,
      );
    }

    const latestByReviewer = new Map<string, ReviewSubmission>();
    for (const r of reviewsOnHead) {
      latestByReviewer.set(r.reviewer, r);
    }
    const latestVerdicts = [...latestByReviewer.values()];
    const hasApproval = latestVerdicts.some((r) => r.verdict === "APPROVED");
    const hasChangesRequested = latestVerdicts.some((r) => r.verdict === "CHANGES_REQUESTED");

    if (!hasApproval) {
      reasons.push(`no APPROVED review on current HEAD ${headSha.slice(0, 8)}`);
    }
    if (hasChangesRequested) {
      const blockers = latestVerdicts
        .filter((r) => r.verdict === "CHANGES_REQUESTED")
        .map((r) => r.reviewer)
        .join(", ");
      reasons.push(`CHANGES_REQUESTED on HEAD by: ${blockers}`);
    }

    return {
      ready: reasons.length === 0,
      branchRef,
      headSha,
      reasons,
      unresolvedThreads,
      reviewsOnHead,
      allReviews,
    };
  }
}

/**
 * Create a Layer 3 `ReviewGate` that blocks `SubagentOrchestrator.review()` / merge
 * unless `CollaborationStore.canMerge(handle.agentRef, headSha)` passes.
 */
export function reviewApprovalGate(collab: CollaborationStore, name = "peer-review-gate"): ReviewGate {
  return {
    name,
    check(ctx) {
      const readiness = collab.canMerge(ctx.handle.ref, ctx.tipSha);
      return {
        passed: readiness.ready,
        output: readiness.ready
          ? `Approved on ${ctx.tipSha.slice(0, 8)} with 0 unresolved threads`
          : `Merge blocked: ${readiness.reasons.join("; ")}`,
      };
    },
  };
}
