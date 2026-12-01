#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$REPO_ROOT"

export PATH="$HOME/.local/bin:$PATH"

if [[ -z "${ANTHROPIC_API_KEY:-}" && -z "${INFERENCE_ENDPOINT_API_KEY:-}" ]]; then
  echo "Error: Set ANTHROPIC_API_KEY (for --model opus) and/or INFERENCE_ENDPOINT_API_KEY (for --model kimi)." >&2
  echo "See examples/compare-prime-agent/README.md for usage." >&2
  exit 2
fi

exec node src/eval/compare-prime-vs-git-harness.ts "$@"
