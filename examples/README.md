# Reproducible Examples

This directory contains runnable scripts and guides to reproduce `git-harness`'s **self-evolving continual learning**, **ARC-AGI-3**, **Git-native RLM (`python_repl` + `harness.view_image` + parallel sub-agents)**, and **Prime Agent side-by-side comparison** experiments.

| Example | What It Demonstrates | Runner Script |
| :--- | :--- | :--- |
| **[1. Self-Evolving Alchemy Lockbox](./self-evolving-alchemy/)** | Reset-free 6-room hidden-rule puzzle comparing **Frozen** vs. **Passive `skill://`** vs. **Active Pinned `refs/harness/memory`** + **`CollaborationStore` anti-cheat review gate** | `./examples/self-evolving-alchemy/run.sh` |
| **[2. Official ARC-AGI-3 (`vc33`, `ls20`, ...)](./arc-agi3/)** | Cheat-proof official ARC-AGI-3 runner with `python_repl` + multimodal `frame.png` + Git-native RLM (`harness.log`, `harness.view_image`, host-triggered parallel sub-agents) + Frozen vs. Self-Evolving A/B | `./examples/arc-agi3/run.sh` |
| **[3. Prime Agent vs. `git-harness` Comparison](./compare-prime-agent/)** | Apples-to-apples side-by-side benchmark of **`prime-agent`** vs. **`git-harness` (5-tool)** vs. **`git-harness-repl` (single-REPL + `view_image`)** across Alchemy Lockbox and ARC-AGI-3 | `./examples/compare-prime-agent/run.sh` |

---

## Prerequisites

- **Node.js `>= 22.18`** (native TypeScript execution — zero `npm install` build step required)
- **Git** (`git --version`)
- **Python 3** (for `python_repl`)
- **`uv`** (only for ARC-AGI-3 examples — automatically fetches `arc-agi` and `pillow` in an isolated cache with no manual registration needed)
- **LLM API key** via environment variables:
  - **Anthropic:**
    ```bash
    export HARNESS_PROVIDER=anthropic
    export ANTHROPIC_API_KEY="sk-ant-..."
    export HARNESS_MODEL="claude-opus-5-5"
    ```
  - **OpenAI-compatible (e.g., Kimi K3.1, OpenAI, vLLM, SGLang):**
    ```bash
    export HARNESS_PROVIDER=openai
    export OPENAI_API_KEY="sk-..."
    export OPENAI_BASE_URL="https://api.openai.com/v1"
    export HARNESS_MODEL="gpt-5"
    ```

## Running Unit Tests (Offline, Free)

Before running live LLM experiments, you can verify all local invariants (Git plumbing, co-atomic rewind + `python_repl` reset, `CollaborationStore` anti-cheat gate, and Git-native RLM `harness` RPC including `harness.view_image`) offline in ~4 seconds:

```bash
npm test
```
