import type { Tool, ToolResult } from "../runtime/types.ts";
import { CollaborationStore, type IssueStatus, type ReviewVerdict } from "./collaboration.ts";

export interface CollabToolOptions {
  /** Default author/reviewer identity when omitted in tool calls. */
  defaultAuthor?: string;
}

/**
 * Opt-in Layer 3 tool exposing Git-native Issues (`refs/harness/issues/*`).
 */
export function createIssueTool(collab: CollaborationStore, options: CollabToolOptions = {}): Tool {
  const defaultAuthor = options.defaultAuthor ?? "agent";
  return {
    name: "issue",
    description:
      "Manage Git-native issues (open, list, show, claim, comment, close) stored under refs/harness/issues/*.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["open", "list", "show", "claim", "comment", "close"],
          description: "Issue action to perform.",
        },
        id: { type: "string", description: "Issue ID (required for show/claim/comment/close; optional for open)." },
        title: { type: "string", description: "Issue title (for action=open)." },
        body: { type: "string", description: "Issue description or comment body." },
        status: { type: "string", enum: ["open", "in_progress", "closed"], description: "Optional filter for action=list." },
        assignee: { type: "string", description: "Assignee ID (for action=claim)." },
        branchRef: { type: "string", description: "Linked agent/PR branch ref (for action=claim)." },
        commitSha: { type: "string", description: "Closing commit SHA (for action=close)." },
      },
      required: ["action"],
    },
    async execute(args): Promise<ToolResult> {
      try {
        const action = String(args.action ?? "");
        const author = typeof args.author === "string" && args.author ? args.author : defaultAuthor;
        if (action === "open") {
          const title = String(args.title ?? "").trim();
          if (!title) return { output: "issue(open) requires 'title'", isError: true };
          const rec = collab.openIssue({
            id: typeof args.id === "string" ? args.id : undefined,
            title,
            body: String(args.body ?? ""),
            author,
            labels: Array.isArray(args.labels) ? args.labels.map(String) : undefined,
          });
          return { output: JSON.stringify(rec, null, 2), isError: false };
        }
        if (action === "list") {
          const status = typeof args.status === "string" ? (args.status as IssueStatus) : undefined;
          const issues = collab.listIssues(status).map((i) => ({
            id: i.id,
            status: i.status,
            assignee: i.assignee,
            title: i.title,
            comments: i.comments.length,
          }));
          return { output: JSON.stringify(issues, null, 2), isError: false };
        }
        const id = String(args.id ?? "").trim();
        if (!id) return { output: `issue(${action}) requires 'id'`, isError: true };
        if (action === "show") {
          const rec = collab.getIssue(id);
          return rec
            ? { output: JSON.stringify(rec, null, 2), isError: false }
            : { output: `Issue '${id}' not found`, isError: true };
        }
        if (action === "claim") {
          const assignee = typeof args.assignee === "string" && args.assignee ? args.assignee : author;
          const rec = collab.claimIssue(id, assignee, typeof args.branchRef === "string" ? args.branchRef : undefined);
          return { output: JSON.stringify(rec, null, 2), isError: false };
        }
        if (action === "comment") {
          const body = String(args.body ?? "").trim();
          if (!body) return { output: "issue(comment) requires 'body'", isError: true };
          const rec = collab.commentIssue(id, author, body);
          return { output: JSON.stringify(rec, null, 2), isError: false };
        }
        if (action === "close") {
          const rec = collab.closeIssue(id, author, {
            commitSha: typeof args.commitSha === "string" ? args.commitSha : undefined,
            reason: typeof args.body === "string" ? args.body : undefined,
          });
          return { output: JSON.stringify(rec, null, 2), isError: false };
        }
        return { output: `Unknown issue action: ${action}`, isError: true };
      } catch (err) {
        return { output: (err as Error).message, isError: true };
      }
    },
  };
}

/**
 * Opt-in Layer 3 tool exposing Git-native PR inline comments, thread resolution, and review verdicts.
 */
export function createReviewTool(collab: CollaborationStore, options: CollabToolOptions = {}): Tool {
  const defaultAuthor = options.defaultAuthor ?? "reviewer";
  return {
    name: "review",
    description:
      "Post inline code review comments, reply to or resolve comment threads, submit APPROVED/CHANGES_REQUESTED verdicts, and check merge readiness.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["comment", "resolve", "submit", "threads", "status"],
          description: "Review action to perform.",
        },
        branchRef: { type: "string", description: "Target agent/PR branch ref (e.g. refs/harness/agents/pr-1)." },
        commitSha: { type: "string", description: "Commit SHA being reviewed or checked." },
        threadId: { type: "string", description: "Comment thread ID (for reply or resolve)." },
        file: { type: "string", description: "Relative file path for inline comment." },
        line: { type: "number", description: "Line number for inline comment." },
        body: { type: "string", description: "Comment body or review summary." },
        fixCommitSha: { type: "string", description: "Commit SHA that fixed the thread (for action=resolve)." },
        verdict: {
          type: "string",
          enum: ["APPROVED", "CHANGES_REQUESTED", "COMMENTED"],
          description: "Review verdict (for action=submit).",
        },
      },
      required: ["action", "branchRef"],
    },
    async execute(args): Promise<ToolResult> {
      try {
        const action = String(args.action ?? "");
        const branchRef = String(args.branchRef ?? "").trim();
        if (!branchRef) return { output: "review requires 'branchRef'", isError: true };
        const actor = typeof args.author === "string" && args.author ? args.author : defaultAuthor;

        if (action === "comment") {
          const commitSha = String(args.commitSha ?? "").trim();
          const body = String(args.body ?? "").trim();
          if (!commitSha || !body) {
            return { output: "review(comment) requires 'commitSha' and 'body'", isError: true };
          }
          const thread = collab.addReviewComment({
            branchRef,
            commitSha,
            author: actor,
            body,
            file: typeof args.file === "string" ? args.file : undefined,
            line: typeof args.line === "number" ? args.line : undefined,
            threadId: typeof args.threadId === "string" ? args.threadId : undefined,
          });
          return { output: JSON.stringify(thread, null, 2), isError: false };
        }
        if (action === "resolve") {
          const threadId = String(args.threadId ?? "").trim();
          if (!threadId) return { output: "review(resolve) requires 'threadId'", isError: true };
          const thread = collab.resolveThread({
            branchRef,
            threadId,
            resolvedBy: actor,
            fixCommitSha: typeof args.fixCommitSha === "string" ? args.fixCommitSha : undefined,
            note: typeof args.body === "string" ? args.body : undefined,
          });
          return { output: JSON.stringify(thread, null, 2), isError: false };
        }
        if (action === "submit") {
          const commitSha = String(args.commitSha ?? "").trim();
          const verdict = String(args.verdict ?? "") as ReviewVerdict;
          if (!commitSha || !["APPROVED", "CHANGES_REQUESTED", "COMMENTED"].includes(verdict)) {
            return { output: "review(submit) requires 'commitSha' and valid 'verdict'", isError: true };
          }
          const sub = collab.submitReview({
            branchRef,
            commitSha,
            reviewer: actor,
            verdict,
            summary: String(args.body ?? ""),
          });
          return { output: JSON.stringify(sub, null, 2), isError: false };
        }
        if (action === "threads") {
          const status =
            args.status === "open" || args.status === "resolved" ? args.status : undefined;
          return { output: JSON.stringify(collab.listThreads(branchRef, { status }), null, 2), isError: false };
        }
        if (action === "status") {
          const commitSha = String(args.commitSha ?? "").trim();
          if (!commitSha) return { output: "review(status) requires 'commitSha'", isError: true };
          return { output: JSON.stringify(collab.canMerge(branchRef, commitSha), null, 2), isError: false };
        }
        return { output: `Unknown review action: ${action}`, isError: true };
      } catch (err) {
        return { output: (err as Error).message, isError: true };
      }
    },
  };
}
