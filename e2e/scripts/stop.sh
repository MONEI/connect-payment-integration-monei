#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib.sh"

compose down --volumes --remove-orphans
if [[ -f "$GENERATED_DIR/seed-started" ]]; then
  run_script teardown
fi
rm -rf "$GENERATED_DIR"
echo 'E2E stack stopped.'
