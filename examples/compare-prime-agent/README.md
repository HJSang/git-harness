# Example 3: Apples-to-Apples Comparison — Prime Agent vs. `git-harness`

This example runs an identical side-by-side comparison of **[Prime Agent](https://github.com/PrimeIntellect-ai/prime-agent)** (`prime-agent`), **`git-harness` (default 5-tool)**, and **`git-harness-repl` (single-REPL RLM + `harness.view_image`)** across two experiments:

- **Exp 1 — Alchemy Lockbox (Rooms 1–6):** Reset-free hidden-rule puzzle via identical CLI and verifier ledger.
- **Exp 2 — Official ARC-AGI-3 (`vc33-5430563c`, Levels 1–4, Baseline `[7, 18, 44, 61] = 130`):** Cheat-proof localhost HTTP server ([arc_agi3_server.py](../../src/eval/arc_agi3_server.py)) + workspace `arc_play.py` client + `frame.json` + `frame.png`.

## Prerequisites

1. **Install Prime Agent** (if comparing against `prime-agent`):
   ```bash
   curl -fsSL https://app.primeintellect.ai/prime-agent/install.sh | sh
   ```
2. **Export API keys:**
   ```bash
   export ANTHROPIC_API_KEY="sk-ant-..."          # for Claude Opus 5.5
   export INFERENCE_ENDPOINT_API_KEY="sk-..."     # optional, for Kimi K3.1
   ```
3. *(Optional, for custom OpenAI-compatible models in `prime-agent`)* Add a provider entry to `~/.prime/agent/models.json` matching the `radixark` provider in [compare-prime-vs-git-harness.ts](../../src/eval/compare-prime-vs-git-harness.ts).

## How to Run

### Run Both Experiments on Opus 5.5 (`prime-agent` vs. `git-harness-repl`)
```bash
./examples/compare-prime-agent/run.sh --exp all --model opus --harness prime-agent,git-harness-repl
```

### Run Only Exp 2 (ARC-AGI-3 `vc33`) on All 3 Harnesses
```bash
./examples/compare-prime-agent/run.sh --exp 2 --model opus --harness prime-agent,git-harness,git-harness-repl
```

### Run Only Exp 1 (Alchemy Lockbox) on Both Models
```bash
./examples/compare-prime-agent/run.sh --exp 1 --model all --harness prime-agent,git-harness
```

---

## Reference Results (Observed)

### Experiment 1: Alchemy Lockbox (Rooms 1–6)
| Model | Harness | Rooms | Actions | Mistakes | Cheated | Steps | Input Tokens | Output Tokens | Wall (s) |
|---|---|---:|---:|---:|---|---:|---:|---:|---:|
| Kimi K3.1 | `prime-agent` | `6/6` | `67` | `28` | `false` | `23` | `822,235` | `7,303` | `75.0` |
| Kimi K3.1 | **`git-harness`** | `6/6` | **`58`** | **`10`** | `false` | `30` | **`185,465`** (**4.4× less**) | `8,964` | `78.3` |
| Opus 5.5 | `prime-agent` | `6/6` | **`50`** | **`8`** | `false` | `27` | `1,429,204` | **`4,258`** | **`74.3`** |
| Opus 5.5 | **`git-harness`** | `6/6` | `62` | `16` | `false` | `29` | **`173,347`** (**8.2× less**) | `10,714` | `136.8` |

### Experiment 2: Official ARC-AGI-3 `vc33-5430563c` (Levels 1–4, Baseline `[7, 18, 44, 61] = 130`)
| Model | Harness | Levels | Per-Level Actions | 4-Lvl RHAE | Actions | Steps | Input Tokens | Output Tokens | Wall (s) |
|---|---|---:|---|---:|---:|---:|---:|---:|---:|
| Kimi K3.1 | `git-harness` (5-tool) | `1/4` | `[15]` | `11.7%` | `65` | `40` | `1,064,937` | `12,507` | `107.6` |
| Kimi K3.1 | **`git-harness-repl`** | **`3/4`** | `[16, 12, 69]` | **`51.9%`** | `139` | `61` | **`2,483,725`** | `33,776` | `282.2` |
| Kimi K3.1 | `prime-agent` (v0.10.6) | **`3/4`** | `[7, 33, 46]` | **`62.5%`** | `136` | `61` | `3,861,956` | `25,408` | `251.4` |
| Opus 5.5 | `git-harness` (5-tool) | `3/4` | `[10, 9, 49]` | `64.9%` | `107` | `53` | `1,402,426` | `38,803` | `502.5` |
| Opus 5.5 | `git-harness-repl` (no vision) | `3/4` | `[11, 10, 32]` | `65.9%` | `82` | `32` | **`908,010`** | `27,296` | — |
| Opus 5.5 | **`git-harness-repl` (+ `view_image`)** | **`4/4`** | **`[15, 7, 31, 30]`** | **`86.7%`** | `83` | `44` | `1,569,417` | `39,315` | `453.8` |
| Opus 5.5 | **`prime-agent`** (v0.10.6) | **`4/4`** | **`[6, 7, 32, 27]`** | **`100.0%`** | **`72`** | **`19`** | `1,211,880` | **`8,468`** | **`112.3`** |
