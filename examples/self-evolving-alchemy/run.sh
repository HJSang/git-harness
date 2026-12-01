#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

if [[ -z "${HARNESS_MODEL:-}" ]]; then
  echo "Error: HARNESS_MODEL is required (e.g. claude-opus-5-5 or kimi-k3-1-...)." >&2
  echo "See examples/self-evolving-alchemy/README.md for usage." >&2
  exit 2
fi

PROVIDER="${HARNESS_PROVIDER:-openai}"
if [[ "$PROVIDER" == "anthropic" && -z "${ANTHROPIC_API_KEY:-}" ]]; then
  echo "Error: ANTHROPIC_API_KEY is required when HARNESS_PROVIDER=anthropic." >&2
  exit 2
fi
if [[ "$PROVIDER" != "anthropic" && -z "${OPENAI_API_KEY:-}" ]]; then
  echo "Error: OPENAI_API_KEY is required when HARNESS_PROVIDER=$PROVIDER." >&2
  exit 2
fi

exec node src/eval/self-evolving-bench.ts "$@"
