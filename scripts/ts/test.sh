#!/usr/bin/env bash
# Run TypeScript tests with coverage and enforce the aggregate line threshold.
# Bun's native coverageThreshold checks per-file coverage rather than All files.
set -euo pipefail

THRESHOLD="${TS_COV_THRESHOLD:-90}"

OUTPUT="$(FORCE_COLOR=0 NO_COLOR=1 bun test --coverage src/ tests/ 2>&1)" || {
  printf '%s\n' "$OUTPUT"
  exit 1
}
printf '%s\n' "$OUTPUT"

COV="$(printf '%s\n' "$OUTPUT" | awk -F'|' '/^All files[[:space:]]*\|/ {gsub(/[[:space:]\r]/, "", $3); print $3; exit}')"
if [ -z "$COV" ]; then
  echo "error: failed to parse 'All files' line coverage from bun test output" >&2
  exit 1
fi

if awk -v cov="$COV" -v thr="$THRESHOLD" 'BEGIN { exit !(cov + 0 >= thr + 0) }'; then
  echo "TS line coverage ${COV}% >= ${THRESHOLD}%"
else
  echo "error: TS line coverage ${COV}% < ${THRESHOLD}% threshold" >&2
  exit 1
fi
