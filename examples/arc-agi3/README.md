# Example 2: Official ARC-AGI-3 with Git-Native RLM & Self-Evolution

This example runs `git-harness` on **official public ARC-AGI-3 games** (via `arc-agi`, auto-fetched with `uv` into an isolated cache outside the agent workspace) with:

- **Cheat-proof isolation:** [arc_agi3_bridge.py](../../src/eval/arc_agi3_bridge.py) runs inside `/tmp/arc-agi3-cache`, so downloaded `environment_files/*.py` game source code is never accessible inside the agent workspace (`allowOutsideWorkspace: false`, no `bash`).
- **Multimodal + Programmatic perception:** Every action refreshes `frame.json` (64×64 integer grid) and `frame.png` (annotated 512×512 PNG with `0..56` coordinate ticks).
- **Git-native RLM (`python_repl`):** Pre-imported `harness` bridge exposing `harness.log()`, `harness.read_file(sha, path)`, `harness.view_image(path, sha=None)`, `harness.subagent()`, and `harness.parallel()` — plus a host-executed `RuntimeHook.postTool` fan-out when stuck on a level.
- **Self-Evolving A/B mode (default):** Runs Episode 1 (Cold Discovery) → Refiner + `CollaborationStore` Review Gate (`APPROVED` + `parent2` provenance) → Arm A (Frozen) vs. Arm B (Self-Evolving pinned `refs/harness/memory`).

## How to Run

### 1. Frozen vs. Self-Evolving A/B on `vc33-5430563c` (Levels 1–2, fast ~3 min)
```bash
export HARNESS_PROVIDER=anthropic
export ANTHROPIC_API_KEY="sk-ant-..."
export HARNESS_MODEL="claude-opus-5-5"

./examples/arc-agi3/run.sh --game vc33-5430563c --target-levels 2 --max-steps 22 --max-actions 80
```

### 2. Full 7-Level Cold Sweep on `vc33-5430563c` (150-step budget)
```bash
./examples/arc-agi3/run.sh --single-run --game vc33-5430563c --target-levels 7 --max-steps 150 --max-actions 600
```

### 3. Keyboard-Only Flagship Game `ls20-9607627b` (`LS20`)
```bash
./examples/arc-agi3/run.sh --single-run --game ls20-9607627b --target-levels 2 --max-steps 50 --max-actions 160
```

*(On macOS, wrap long runs with `caffeinate -i ./examples/arc-agi3/run.sh ...` to prevent idle sleep.)*

## Reference Results (Claude Opus 5.5)

### `vc33-5430563c` Frozen vs. Self-Evolving (Target: 2 levels, Baseline = `25` actions)
| Run | Levels | Game Actions | LLM Steps | Input Tokens | Wall Time |
|---|---:|---:|---:|---:|---:|
| Episode 1 (Cold Discovery) | `1/7` | `22` | `23` | `203,071` | `76.6s` |
| Arm A: Frozen (no memory) | `2/7` | `21` | `16` | `146,808` | `55.0s` |
| **Arm B: Self-Evolving (pinned memory)** | **`2/7`** | **`15`** (**-28.6%**) | **`7`** (**-56.3%**) | **`49,680`** (**-66.2%**) | **`42.7s`** |

### `vc33-5430563c` Full Cold Run (`--max-steps 150`, Baseline L1–L6 = `295` actions)
- Cleared **`6/7` levels** in **`[8, 10, 36, 42, 136, 31]` = `263` actions** (**`97.3%` RHAE on Levels 1–6**, beating the official human baseline by 32 actions; **`83.4%` full-game Best@1 RHAE**).

### `ls20-9607627b` (`LS20`) Cold Run (Baseline L1–L2 = `[22, 123] = 145` actions)
- Cleared **`2/2` target levels** in **`[13, 45]` = `58` actions** (**`100.0%` RHAE**, `2.50×` faster than human baseline, `20` steps, `128.5s`).
