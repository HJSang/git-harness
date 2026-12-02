import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { GitCliStore } from "../src/git-store/index.ts";
import { MemoryStore, RecallIndex } from "../src/memory/index.ts";
import {
  SessionStore,
  exportHandoffBundle,
  importHandoffBundle,
  isSensitivePath,
  scrubText,
  sessionRef,
} from "../src/session/index.ts";

function makeTempRepo(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@local"], { cwd: dir });
  fs.writeFileSync(path.join(dir, "app.ts"), "export const version = 1;\n");
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
  return dir;
}

test("scrubText: deterministically redacts common secrets and correlates repeats", () => {
  const secret1 = "sk-ant-api03-ABCDEF1234567890abcdef1234567890";
  const secret2 = "ghp_1234567890abcdefghijklmnopqrstuvwx";
  const secret3 = "AKIAIOSFODNN7EXAMPLE";
  const text = `First: ${secret1}\nRepeat: ${secret1}\nGH: ${secret2}\nAWS: ${secret3}\nDB_PASSWORD=supersecretpassword123`;

  const res = scrubText(text);
  assert.equal(res.redactions, 5);
  assert.ok(!res.scrubbed.includes(secret1));
  assert.ok(!res.scrubbed.includes(secret2));
  assert.ok(!res.scrubbed.includes(secret3));
  assert.ok(!res.scrubbed.includes("supersecretpassword123"));

  // Deterministic correlation: both occurrences of secret1 get the exact same hash tag
  const tags = res.scrubbed.match(/\[REDACTED:ANTHROPIC_KEY:[a-f0-9]{8}\]/g) ?? [];
  assert.equal(tags.length, 2);
  assert.equal(tags[0], tags[1]);

  // Sensitive path checks
  assert.equal(isSensitivePath(".env"), true);
  assert.equal(isSensitivePath("config/.env.production"), true);
  assert.equal(isSensitivePath("keys/server.pem"), true);
  assert.equal(isSensitivePath("src/app.ts"), false);
});

test("Cross-user handoff bundle E2E (Alice -> Bob): scrubs secrets, excludes .env, preserves cold RecallIndex, zero repo pollution", () => {
  const aliceRepo = makeTempRepo("git-harness-alice-");
  const bobRepo = makeTempRepo("git-harness-bob-");
  const bundlePath = path.join(os.tmpdir(), `handoff-e2e-${Date.now()}.bundle`);

  const fakeAnthropicKey = "sk-ant-api03-SECRETALICE1234567890abcdef123456";
  const fakeAwsKey = "AKIAIOSFODNN7EXAMPLE";
  const fakePem = "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC\n-----END PRIVATE KEY-----";

  try {
    // 1. Alice runs a 2-turn debugging session with secrets in stdout, code comment, and .env
    const aliceStore = new GitCliStore({ repoRoot: aliceRepo });
    const aliceSessions = new SessionStore(aliceStore);
    const aliceRef = sessionRef("alice-debug");

    fs.writeFileSync(path.join(aliceRepo, ".env"), `ANTHROPIC_API_KEY=${fakeAnthropicKey}\n`);
    fs.writeFileSync(path.join(aliceRepo, "tls.key"), fakePem);
    fs.writeFileSync(
      path.join(aliceRepo, "fix.ts"),
      `// Debugged OOM in KV-cache allocator; AWS=${fakeAwsKey}\nexport const fix = true;\n`,
    );

    aliceSessions.commitTurn({
      sessionRef: aliceRef,
      title: "Step 1: reproduce CUDA OOM in KV-cache allocator",
      events: [
        { type: "user", content: "Fix the KV-cache OOM bug." },
        {
          type: "tool_result",
          content: `env leaked ANTHROPIC_API_KEY=${fakeAnthropicKey} during test run; root cause: block_size=256 overflow`,
        },
      ],
      snapshotWorkspace: true,
    });

    aliceSessions.commitTurn({
      sessionRef: aliceRef,
      title: "Step 2: patch block_size overflow in fix.ts",
      events: [
        {
          type: "assistant",
          content: "Patched block_size overflow in fix.ts; ready for Bob to verify on B200.",
        },
      ],
      snapshotWorkspace: true,
    });

    // 2. Alice exports a scrubbed handoff bundle
    const exp = exportHandoffBundle({
      store: aliceStore,
      sessions: aliceSessions,
      sourceRef: aliceRef,
      outPath: bundlePath,
      author: "alice",
    });

    assert.equal(exp.commitsExported, 2);
    assert.ok(exp.redactions >= 2, `expected >=2 redactions, got ${exp.redactions}`);
    assert.ok(exp.filesExcluded.includes(".env"));
    assert.ok(exp.filesExcluded.includes("tls.key"));
    assert.ok(fs.existsSync(bundlePath));

    // Verify ZERO raw secret bytes appear anywhere in the exported bundle file
    const rawBundle = fs.readFileSync(bundlePath, "latin1");
    assert.ok(!rawBundle.includes(fakeAnthropicKey), "Anthropic key leaked into bundle!");
    assert.ok(!rawBundle.includes(fakeAwsKey), "AWS key leaked into bundle!");
    assert.ok(!rawBundle.includes("MIIEvQIBADANBgkqhkiG9w0"), "PEM key leaked into bundle!");

    // 3. Bob imports the bundle into his separate repo (default --context-only: does NOT touch working tree)
    const bobStore = new GitCliStore({ repoRoot: bobRepo });
    const bobSessions = new SessionStore(bobStore);
    const bobMemory = new MemoryStore(bobStore);

    const imp = importHandoffBundle({
      store: bobStore,
      sessions: bobSessions,
      bundlePath,
      asSession: "bob-cont",
      importName: "alice-oom",
      materializeWorkspace: false,
    });

    assert.equal(imp.commitsImported, 2);
    assert.equal(imp.materialized, false);
    assert.equal(fs.existsSync(path.join(bobRepo, "fix.ts")), false);

    // Bob's host git status stays 100% clean
    const bobStatus = execFileSync("git", ["status", "--porcelain"], { cwd: bobRepo, encoding: "utf8" }).trim();
    assert.equal(bobStatus, "");

    // Bob's hot prompt starts with a compact, quarantined handoff summary
    const projected = bobSessions.project(imp.sessionRef);
    assert.equal(projected.messages.length, 1);
    assert.match(projected.messages[0]!.content, /Untrusted External Context/);

    // Bob's cold RecallIndex immediately indexes `refs/harness/imported/alice-oom`
    const bobRecall = new RecallIndex({ store: bobStore, sessions: bobSessions, memory: bobMemory });
    bobRecall.ensureFresh();
    const hits = bobRecall.search({ query: "block_size overflow", topK: 5 });
    assert.ok(hits.length >= 1, "Expected RecallIndex to find Alice's imported trace");
    assert.ok(
      hits.some((h) => h.snippet.includes("REDACTED:ANTHROPIC_KEY") || h.snippet.includes("block_size")),
    );
    assert.ok(hits.every((h) => !h.snippet.includes(fakeAnthropicKey)));

    // 4. Compact-only export produces exactly 1 commit
    const compactBundle = `${bundlePath}.compact`;
    const expCompact = exportHandoffBundle({
      store: aliceStore,
      sessions: aliceSessions,
      sourceRef: aliceRef,
      outPath: compactBundle,
      author: "alice",
      compactOnly: true,
    });
    assert.equal(expCompact.commitsExported, 1);
    fs.rmSync(compactBundle, { force: true });
  } finally {
    fs.rmSync(aliceRepo, { recursive: true, force: true });
    fs.rmSync(bobRepo, { recursive: true, force: true });
    fs.rmSync(bundlePath, { force: true });
  }
});
