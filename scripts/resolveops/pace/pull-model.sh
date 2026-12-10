#!/usr/bin/env bash
# Pull one more Ollama model on a PACE login node and register it under a resolveops- alias
# with the same generation limits as the two default models (8K context, 1024 output tokens,
# temperature 0, seed 42). Run setup.sh first. Re-running is safe.
#
#   bash scripts/resolveops/pace/pull-model.sh llama3.3:70b      # alias resolveops-llama3.3:70b
#   bash scripts/resolveops/pace/pull-model.sh qwen3:32b         # alias resolveops-qwen3:32b
#
# Then evaluate it with:  ROPS_STEPS=model:resolveops-llama3.3:70b sbatch ... eval.sbatch
set -euo pipefail
[[ $# -eq 1 && "$1" == *:* ]] || { echo "usage: $0 <ollama model with tag, e.g. llama3.3:70b>" >&2; exit 2; }
tag="$1"
alias_name="resolveops-$(basename "$tag")"
repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
cd "$repo_root"
# shellcheck source=env.sh
source scripts/resolveops/pace/env.sh
[[ -x "$ROPS_OLLAMA_DIR/bin/ollama" ]] || { echo "Ollama not found in $ROPS_OLLAMA_DIR; run setup.sh first" >&2; exit 1; }

echo "== Free space for model weights in $OLLAMA_MODELS (a 70B model at 4-bit needs about 45 GB)"
df -h "$OLLAMA_MODELS" | tail -1

# Side port, as in setup.sh, so we never clash with another user's Ollama on the login node.
pull_port=11435
OLLAMA_HOST="127.0.0.1:$pull_port" "$ROPS_OLLAMA_DIR/bin/ollama" serve >"$ROPS_BASE/ollama-setup.log" 2>&1 &
pull_pid=$!
trap 'kill $pull_pid 2>/dev/null || true; rm -f "${modelfile:-}"' EXIT
for _ in $(seq 60); do
  curl -sf "http://127.0.0.1:$pull_port/api/version" >/dev/null && break
  sleep 1
done
ol() { OLLAMA_HOST="127.0.0.1:$pull_port" "$ROPS_OLLAMA_DIR/bin/ollama" "$@"; }

ol pull "$tag"
modelfile="$(mktemp)"
# Same parameters as resources/ollama/Modelfile.llama, so only the weights differ between runs.
sed "1s|.*|FROM $tag|" resources/ollama/Modelfile.llama >"$modelfile"
ol create "$alias_name" -f "$modelfile"
ol list
echo
echo "Registered $alias_name. Evaluate it from the repository root with:"
echo "  ROPS_STEPS=model:$alias_name sbatch --mem=64G scripts/resolveops/pace/eval.sbatch"
