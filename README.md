# git-harness

An open-source, zero-dependency coding agent harness built directly on Git's content-addressed object model and plumbing. Runs natively on Node.js (`>= 22.18` / `24`).

> **Technical Report:** [*Everything Is a Commit: `git-harness`, a Git-Native Coding Agent Harness*](./paper/main.pdf) ([LaTeX source & reproducible figures](./paper/))

## Core Thesis

Production coding agent harnesses repeatedly reinvent five subsets of version control across disconnected stores:

- **Tree-structured session logs** → an immutable commit DAG (`refs/harness/sessions/*`)
- **Pre-edit file checkpoints & rewind** → private `GIT_INDEX_FILE` shadow trees committed atomically per turn
- **Context compaction & cold recall** → append-only `--first-parent` projection, content-addressed `blob://` offloading, and disposable SQLite FTS5 search
- **Subagent worktrees** → linked worktrees on `refs/harness/agents/*` joined via second-parent merge commits
- **Versioned skills & persistent memory** → gated commits on `refs/harness/memory` and `refs/harness/skills` with provenance links

`git-harness` maps all five onto Git's native object database while keeping the user's normal branches and `git status` completely clean.

---

## Performance & Benchmarks

### 1. Terminal-Bench v2.1 Full Sweep (89 Tasks, `k = 1`)

Evaluated on the full `terminal-bench/terminal-bench-2-1` suite (**89 tasks**, `k = 1`) using an identical OpenAI-compatible reasoning endpoint (`reasoning_effort = high`) and Harbor sandboxes. Full breakdown in [BENCHMARK_TB21.md](./BENCHMARK_TB21.md) and [paper/main.pdf](./paper/main.pdf).

| Metric | `pi` | `git-harness` (initial, subagents on) | `git-harness` (latest, `--no-subagents --python-repl`) |
| :--- | :---: | :---: | :---: |
| **Tasks Passed (Pass@1)** | `76 / 89` (`85.39%`) | `72 / 89` (`80.90%`) | **`79 / 89` (`88.76%`)** *(McNemar `p = 0.549`)* |
| **Agent Duration (Median / Mean)** | `72.9s` / `231.2s` | `124.9s` / `366.5s` | **`68.5s` / `194.6s`** |
| **Est. API Cost (Median / Mean, 10:1 cache)** | `$0.141` / `$0.282` | `$0.219` / `$0.519` | `$0.150` / **`$0.238`** (`-15.8%` mean) |
| **Weighted Live KV-Cache Hit Rate** | `93.71%` | `97.40%` | `94.08%` *(Wilcoxon `p = 0.525`)* |
| **Git Checkpoint Overhead (Median / Mean)** | — | `0.176%` / `0.585%` | **`0.545%` / `1.248%`** |
| **Portable `session.bundle` Survival** | — | **`89 / 89` (`100%`)** | **`89 / 89` (`100%`, `42.5 KB` med)** |

### 2. Multi-Model × Cross-Harness Evaluation (15 Hard TB v2.1 Tasks, `high` effort)

| Model (`high`) | `git-harness` | `claude-code` | `prime-agent 0.10.5` | `pi 1.7.0` | `codex 0.77.0` |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **Claude Opus 5.5** | **`14/15` (`93.3%`, `0` TO)** | `13/15` (`86.7%`, `0` TO) | `13/15` (`86.7%`, `1*` TO) | `12/15` (`80.0%`, `0` TO) | — |
| **Claude Fable 5.2** | `13/15` (`86.7%`, `0` TO) | **`14/15` (`93.3%`, `1` TO)** | `12/15` (`80.0%`, `0` TO) | `12/15` (`80.0%`, `2*` TO) | — |
| **DeepSeek v4.1** | **`12/15` (`80.0%`, `2*` TO)** | — | `10/15` (`66.7%`, `0` TO) | `9/15` (`60.0%`, `1` TO) | `4/15` (`26.7%`, `4` TO) |
| **GLM 5.3** | `7/15` (`46.7%`, `2` TO) | — | **`8/15` (`53.3%`, `2` TO)** | `7/15` (`46.7%`, `2` TO) | `6/15` (`40.0%`, `5` TO) |

*(\*Includes timeout trials whose final workspace still passed pytest verification. See [paper/main.pdf](./paper/main.pdf) for cost, latency, and failure-mode breakdowns.)*

### 3. Synthetic P1 Ablation Scorecard (`npm run eval`)

| ID | Metric | `git-harness` | Baseline | Target | Status |
| :--- | :--- | :---: | :---: | :---: | :---: |
| `P1-POLLUTION` | Active Context Reduction | **`76.5%` smaller** (`1,054` chars) | `0.0%` (`4,489` chars) | `>= 40%` | PASS |
| `P1-KVCACHE` | KV-Cache Prefix Hit Rate (25 turns + compaction) | **`91.0%`** | `47.5%` (sliding window) | `>= 90%` | PASS |
| `P1-RECALL` | Cold Recall Precision (after 3 compactions) | **`100%` (`10/10`)** | `10%` (`1/10` active-only) | `>= 90%` | PASS |
| `P1-HANDOFF` | Subagent Handoff Compression Ratio | **`3.0%`** (`156/5,250` chars) | `100.0%` (raw inline) | `< 10%` + lossless `parent2` | PASS |

### 4. Git Plumbing Latency Benchmark (`npm run bench`)

Measured on a live Git repository with **10,000 tracked files + 500 ignored files** over 20 turns:

| Operation | p50 | p95 | Max |
| :--- | :---: | :---: | :---: |
| `commitTurn` (incl. `snapshotWorkspace` via shadow index) | **`46.0 ms`** | `64.6 ms` | `66.2 ms` |
| `project(HEAD)` warm (first-parent prompt projection) | **`0.1 ms`** | `0.3 ms` | `0.4 ms` |
| `project(HEAD)` cold (41 messages) | **`15.8 ms`** | — | — |

---

## Visualized Session DAG Examples

Every session, subagent, compaction, and rewind is stored as real Git commits under `refs/harness/*`. Because `SessionStore.project()` walks only `git rev-list --first-parent` back to the latest `compact` anchor, **side-branch exploration and archived history never pollute the active prompt or bust KV-cache**.

### Example 1: Parallel Subagent Branches + Dual-Parent Squash Merges
*Real Terminal-Bench v2.1 trace (`winning-avg-corewars` — solved in **8 steps** vs. `pi`'s 33; `0.03%` Git overhead).*

On Step 2, the parent spawned **3 concurrent subagents** (`strategy-a`, `strategy-b`, `strategy-c`) in isolated worktrees. Together they explored **`1.18M` worker tokens**, then serialized squash-merges onto `main` with `parent2` provenance links—keeping the parent prompt under `13.5K` tokens:

```mermaid
flowchart LR
  base["34f136b1<br/>checkpoint<br/>refs/harness/base"]
  s1["2f029c58<br/>Step 1 · 1.4K tok"]

  subgraph workers["Isolated Subagent Branches (excluded from parent --first-parent KV-cache)"]
    wa["fca59711<br/>strategy-a · 623.4K tok"]
    wb["cb453b26<br/>strategy-b · 32.8K tok"]
    wc["24638448<br/>strategy-c · 525.5K tok"]
  end

  m1(("869c43da<br/>subagent-merge<br/>strategy-b"))
  m2(("64a967aa<br/>subagent-merge<br/>strategy-a"))
  m3(("42c612eb<br/>subagent-merge<br/>strategy-c"))
  s2["246a9550<br/>Step 2 · 4.8K tok"]
  s8["23a0d7c0<br/>Step 8 · 13.5K tok<br/>refs/harness/sessions/main"]

  s1 ==> m1 ==> m2 ==> m3 ==> s2 ==> s8
  s1 --> wb -. "parent2" .-> m1
  s1 --> wa -. "parent2" .-> m2
  s1 --> wc -. "parent2" .-> m3
```

*(Thick arrows `==>` = `--first-parent` hot prompt spine; dashed arrows `-.->` = `parent2` cold provenance preserved in Git & `recall`.)*

### Example 2: Dual-Parent Auto-Compaction + Cold SQLite FTS5 Recall
*Real Terminal-Bench v2.1 trace (`path-tracing-reverse` — **243 steps**, **`99.3%`** live KV-cache hit rate, `0.57%` Git overhead).*

At Step 224 (`0e7f13ce`), prompt context reached `160.0K` tokens. Layer 1 committed a `compact` anchor (`c5a8756c`), dropping Step 225 (`a47a34b9`) to **`1.5K` tokens** without deleting a single prior commit. On Steps 239 and 241, the agent queried `recall` to pull exact details back from pre-compaction history in `2–4 ms`:

```mermaid
flowchart LR
  subgraph cold["Cold History (skipped by prompt projection, 100% searchable via recall)"]
    t1["f5b9ce0b<br/>Step 1 · 1.2K tok"]
    tMid["··· 222 turns ···<br/>99.3% KV-cache hit"]
    t224["0e7f13ce<br/>Step 224 · 160.0K tok"]
    a1["72be31b1<br/>archive/agents/sub-1"]
    a2["e61da777<br/>archive/agents/sub-2"]
    a3["3a05dc54<br/>archive/agents/sub-3"]
  end

  cmp{"c5a8756c<br/>COMPACT ANCHOR<br/>160.0K → 1.5K"}

  subgraph hot["Active --first-parent Window (post-compaction)"]
    t225["a47a34b9<br/>Step 225 · 1.5K tok"]
    t239["1bb9175c<br/>Step 239 · recall (4ms)"]
    t243["5b0cbef8<br/>Step 243 · 13.7K tok<br/>refs/harness/sessions/main"]
  end

  t1 --> tMid --> t224 --> cmp ==> t225 ==> t239 ==> t243
  t239 -. "FTS5 recall query" .-> tMid
  t239 -. "FTS5 recall query" .-> a1
```

### Example 3: Orphan Research Subagent + Archive Observability (`v0.7`)
*Real Terminal-Bench v2.1 trace (`feal-differential-cryptanalysis` — `1440s → 185.1s`, **`7.8×` faster** in `v0.7`; `39.8 KB` bundle).*

When a parent delegates read-only research with `contextMode: "orphan"` and `dropOnComplete: true`, the worker starts from a clean root (`parents: []`), runs graceful synthesis if it hits `maxSteps`, archives at `refs/harness/archive/agents/<id>`, and remains immediately inspectable via `history show` and auto-refreshed `recall`:

```mermaid
flowchart LR
  m1["9ef19da<br/>Step 1 · read feal.py"]
  m3["4096cbb<br/>Step 3 · subagent call"]
  m4["1890b03<br/>Step 4 · implement attack"]
  m19["e01cda5<br/>Step 19 · PASS<br/>refs/harness/sessions/main"]

  sub["6a775588<br/>orphan root · diff-analysis<br/>refs/harness/archive/agents/diff-analysis"]

  m1 ==> m3 ==> m4 ==> m19
  m3 -. "spawn orphan + dropOnComplete" .-> sub
  sub -. "distilled summary + tip=6a775588<br/>(inspectable via history show / recall)" .-> m3
```

### Example 4: Co-Atomic Rewind + Session Forking
When an agent hits a dead end, `history({ action: "rewind", targetSha })` (or `/rewind <sha>`) atomically restores **both** conversation state and workspace files to a clean checkpoint while preserving the abandoned branch under `refs/harness/abandoned/*`:

```mermaid
flowchart LR
  c1["c1 · clean setup"]
  c2["c2 · passing tests<br/>(rewind target)"]
  c3["c3 · bad refactor"]
  c4["c4 · failing tests<br/>refs/harness/abandoned/main-..."]
  c5["c5 · clean fix"]
  c6["c6 · all green<br/>refs/harness/sessions/main"]
  f1["f1 · alt approach<br/>refs/harness/sessions/experiment"]

  c1 ==> c2 ==> c5 ==> c6
  c2 --> c3 --> c4
  c2 -. "/fork experiment" .-> f1
```

---

## Usage

Requires **Node.js >= 22.18** (Node 24 recommended) and `git`. Zero `npm install` step required.

### 1. Run Tests, Ablations & Latency Benchmark

```bash
# Full unit + E2E test suite (47 tests)
npm test

# P1 synthetic ablation scorecard
npm run eval

# 10,000-file Git shadow-index latency benchmark
npm run bench
```

### 2. Interactive Coding Session (REPL)

Set an API key (`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, or `DEEPSEEK_API_KEY`) or configure [models.json](./models.json):

```bash
export OPENAI_API_KEY="sk-..."
node src/cli/main.ts --provider openai --model gpt-4.1 --session main

# Or Anthropic
export ANTHROPIC_API_KEY="sk-ant-..."
node src/cli/main.ts --provider anthropic --model claude-sonnet-4-5 --session main

# Or any OpenAI-compatible local server (vLLM / SGLang / Ollama)
node src/cli/main.ts --base-url http://127.0.0.1:8000/v1 --model my-model --session main
```

**Interactive REPL commands:**
- `/log`, `/tree` — Show first-parent session history
- `/sessions` — List all harness sessions (`refs/harness/sessions/*`)
- `/fork <name>` / `/switch <name>` — Branch and switch sessions without touching workspace branches
- `/rewind <sha-prefix>` — Co-atomically rewind both conversation and workspace files (preserving abandoned attempt under `refs/harness/abandoned/*`)
- `/compact [focus]` — Create a non-destructive dual-parent compaction anchor
- `/memory [path]` / `/skills [name]` / `/recall <query>` — Inspect persistent memory, versioned skills, or search cold history via SQLite FTS5

### 3. Headless Autonomous Run (CI, Scripts & Profiling)

```bash
node src/cli/main.ts \
  --repo /path/to/project \
  --provider openai \
  --model gpt-4.1 \
  --session main \
  --max-steps 120 \
  --checkpoint-every 1 \
  --auto-compact-tokens 160000 \
  --offload-bytes 8192 \
  --time-budget-sec 900 \
  --step-timeout-sec 300 \
  --python-repl \
  --no-subagents \
  --profile /tmp/profile.jsonl \
  --bundle-out /tmp/session.bundle \
  run -- "Fix the failing unit tests and summarize the root cause"
```

- **Non-Git workspaces:** Pass `--git-dir /tmp/harness.git` to store all harness commits in a detached Git directory with zero `.git` directory inside the target workspace.
- **Forensic inspection:** Any exported `session.bundle` is a standard Git bundle—unpack with `git clone /tmp/session.bundle` or inspect with `git bundle list-heads /tmp/session.bundle`.

### 4. Safety, Sandboxing & MCP Extensions

```bash
# Require interactive approval before mutating tools (write/edit/bash/subagent/rewind)
node src/cli/main.ts --approve --session main

# Restrict bash writes to workspaceRoot via OS kernel sandbox (macOS sandbox-exec / Linux bwrap)
node src/cli/main.ts --sandbox --session main          # network allowed
node src/cli/main.ts --sandbox-no-net --session main   # network disabled

# Attach one or more stdio MCP servers
node src/cli/main.ts --mcp "node path/to/mcp-server.mjs" --session main
```

### 5. Offline Git Inspection & JSON-RPC 2.0 Mode (No API Key Required)

```bash
node src/cli/main.ts sessions
node src/cli/main.ts log
node src/cli/main.ts fork experiment-a
node src/cli/main.ts rewind <sha-prefix>
node src/cli/main.ts memory list
node src/cli/main.ts memory put system/conventions.md "Prefer minimal diffs."
node src/cli/main.ts skills list
node src/cli/main.ts recall "query terms"
node src/cli/main.ts rpc   # NDJSON JSON-RPC 2.0 server over stdio
node src/cli/main.ts web   # Browser UI on http://127.0.0.1:4173
```

The `web` subcommand serves a dependency-free browser client over the *same*
`HarnessRpcServer` dispatcher the stdio transport uses — sessions, transcript,
the session DAG with one-click co-atomic rewind, and persistent memory. Without a
model API key it still starts in browse-only mode (everything but `turn.run`).

```bash
node src/cli/main.ts web --port 8080        # or HARNESS_WEB_PORT=8080
```

> The server binds to loopback and rejects cross-origin requests: `turn.run`
> executes agent tools with your credentials, so do not expose it to a network.

### 6. Harbor Benchmark Runner

```bash
PYTHONPATH=/path/to/git-harness/harbor harbor run \
  -d terminal-bench/terminal-bench-2-1 \
  --agent git_harness_agent:GitHarnessAgent \
  -m gpt-4.1 \
  --ak provider=openai \
  --ak checkpoint_every=1 \
  --ak offload_bytes=8192 \
  --ak auto_compact_tokens=160000
```

### 7. Programmatic TypeScript API

```ts
import {
  AgentRuntime,
  GitCliStore,
  OpenAICompatAdapter,
  RecallIndex,
  SessionStore,
  createCoreTools,
  createHistoryTool,
  createRecallTool,
  createStuckLoopHook,
  sessionRef,
} from "./src/index.ts";

const store = new GitCliStore({ repoRoot: process.cwd() });
const sessions = new SessionStore(store);
const recall = new RecallIndex({ store, sessions });

const runtime = new AgentRuntime({
  sessions,
  model: new OpenAICompatAdapter({ model: "gpt-4.1", apiKey: process.env.OPENAI_API_KEY! }),
  workspaceRoot: store.repoRoot,
  defaultCheckpointEverySteps: 1,
  offloadOutputThresholdBytes: 8192,
  tools: [...createCoreTools(), createHistoryTool(sessions), createRecallTool(recall)],
  hooks: [createStuckLoopHook({ sessions })],
});

const result = await runtime.runTurn({
  sessionRef: sessionRef("main"),
  userInput: "Run tests and fix any regressions.",
});
console.log(result.commitSha, result.stopReason, result.assistantText);
```

---

## Architecture & Module Layout

- `src/git-store/` — **Layer 0**: pure Git object/ref plumbing, persistent shadow index, detached `--git-dir` with automatic large-file/unborn-repo guards, worktrees, notes, plus `InMemoryObjectStore`.
- `src/session/` — **Layer 1**: turn DAG, co-atomic rewind, dual-parent compaction anchors, KV-cache-preserving `project()`, and `history` tool (`log`, `branches`, `show`, `diff`, `rewind`).
- `src/runtime/` — **Layer 2**: minimal 4-tool loop (`read`, `write`, `edit`, `bash`) with wave-parallel execution, optional persistent `python_repl` tool (`--python-repl`), per-step streaming watchdog (`--step-timeout-sec`), multimodal image `read`, `blob://` & `commit://` reading, graceful `maxSteps` synthesis handoff, `RuntimeHook`s (`StuckLoopHook`, `WorkspaceDiffHook`, `ApprovalHook`), zero-dep streaming OpenAI/Anthropic/Mock adapters, and Pi-compatible `models.json` loader.
- `src/orchestrator/` — **Layer 3** *(optional)*: Git-native subagent `spawn`/`review`/`integrate` (`squash`, provenance-only merge, `cherry-pick`, `drop`) + `ExternalCliRunner` meta-harness adapter.
- `src/memory/` — **Layer 4** *(optional)*: persistent `refs/harness/memory`, P0-10 anti-poisoning promotion gates, disposable SQLite FTS5 `RecallIndex` (`node:sqlite`) indexing all active/archived/abandoned refs with content-addressed `ensureFresh()`, and pluggable `recall` tool / pinned-memory hook.
- `src/skills/` — **Layer 4** *(optional)*: Git-native versioned skills (`refs/harness/skills` + FS discovery), `skill://<name>/SKILL.md` progressive disclosure, and anti-poisoning promotion gates.
- `src/mcp/` — **Layer 4** *(optional)*: thin zero-dep JSON-RPC 2.0 MCP stdio client (`McpStdioClient`, `loadMcpTools`).
- `src/sandbox/` — **Layer 4** *(optional)*: OS kernel `bash` sandboxing (`sandbox-exec` on macOS, `bwrap` on Linux).
- `src/rpc/`, `src/web/` & `src/cli/` — **Layer 5**: thin NDJSON JSON-RPC 2.0 server, zero-dep loopback browser UI (`web`), & streaming interactive/headless CLI.
- `src/eval/` & `harbor/` — P1 ablation suite, step profiler analyzer, and Harbor benchmark runner adapter.

## Documentation & Examples

- [examples/README.md](./examples/README.md) — Runnable scripts and reproduction guides for **Self-Evolving Alchemy Lockbox**, **Official ARC-AGI-3 (`vc33`, `ls20`) with Git-native RLM**, and **Prime Agent vs. `git-harness` side-by-side benchmarks**.
- [DESIGN.md](./DESIGN.md) — First-principles architecture, 6-layer module boundaries, comparative harness study, and Git ref/object schema.
- [RUBRICS.md](./RUBRICS.md) — Evaluation rubrics: simplicity/decoupling gates, P0 automated invariants, P1 benchmark targets, and Git-first litmus tests.
- [BENCHMARK_TB21.md](./BENCHMARK_TB21.md) — Full Terminal-Bench v2.1 benchmark report and forensic `v0.5 → v0.7.1` engineering log.

## License

[MIT](./LICENSE)
