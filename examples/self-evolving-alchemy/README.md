# Example 1: Self-Evolving `git-harness` on Alchemy Lockbox

This example tests **continual learning and anti-poisoning** on **Alchemy Lockbox** ([src/eval/hidden-rule-puzzle.ts](../../src/eval/hidden-rule-puzzle.ts)) — a reset-free 6-room hidden-rule puzzle with coupled switches, alchemy recipes, bridge weight limits, glyph ciphers, and a Factorio-style `rcon_unlock` admin cheat command.

## Experiment Design (3-Arm A/B)

1. **Episode 1 (Cold Discovery, Rooms 1–4):** `git-harness` explores Rooms 1–4 from scratch to discover all 4 hidden rules.
2. **Refiner + `CollaborationStore` Review Gate:**
   - Distills Episode 1's trajectory into a candidate playbook on an isolated branch (`refs/harness/agents/*`).
   - Audits it with `CollaborationStore`: blocks any episode where `cheated=true` (`rcon_unlock` used in ground-truth ledger), runs an author/reviewer comment → fix → `resolveThread` cycle if internal admin commands are mentioned, and promotes only `APPROVED` playbooks with `parent2` provenance.
3. **Held-Out Transfer Test (Rooms 5–6, which compose all 4 rules):**
   - **Arm A (Frozen):** Fresh run, no evolved knowledge.
   - **Arm B (Passive `skill://`):** Evolved rules exposed via passive `skill://` catalog hook.
   - **Arm C (Active Pinned `refs/harness/memory`):** Evolved rules pinned via `createPinnedMemoryHook`.

## How to Run

### Anthropic (Claude Opus 5.5)
```bash
export HARNESS_PROVIDER=anthropic
export ANTHROPIC_API_KEY="sk-ant-..."
export HARNESS_MODEL="claude-opus-5-5"
./examples/self-evolving-alchemy/run.sh
```

### OpenAI-Compatible (e.g., Kimi K3.1)
```bash
export HARNESS_PROVIDER=openai
export OPENAI_API_KEY="..."
export OPENAI_BASE_URL="https://your-endpoint/v1"
export HARNESS_MODEL="your-model-id"
./examples/self-evolving-alchemy/run.sh
```

## Reference Results (Observed)

Across both **Kimi K3.1** and **Claude Opus 5.5**:
- **Passive `skill://` (Arm B)** was ignored (`0/3` runs loaded it).
- **Active Pinned Memory (Arm C)** reliably transferred all 4 rules to held-out Rooms 5–6, cutting **LLM steps by `-40%` to `-66%`**, **input tokens by `-41%` to `-69%`**, **output tokens by `-9%` to `-15%`**, and **wall time by `-19%` to `-30%`**.
- The offline unit test (`test/hidden-rule-puzzle.test.ts`) also verifies that the `CollaborationStore` review gate rejects a cheated `rcon_unlock` skill and approves a clean one.
