E2E_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
GENERATED_DIR="$E2E_DIR/.generated"

compose() {
  local files=()
  if [[ -f "$E2E_DIR/.env" ]]; then files+=(--env-file "$E2E_DIR/.env"); fi
  if [[ -f "$GENERATED_DIR/runtime.env" ]]; then files+=(--env-file "$GENERATED_DIR/runtime.env"); fi
  docker compose -f "$E2E_DIR/compose.yaml" "${files[@]}" --profile sale --profile auth --profile hosted "$@"
}

run_script() {
  node --env-file-if-exists="$E2E_DIR/.env" "$E2E_DIR/scripts/$1.mjs"
}

fail() {
  echo "e2e: $*" >&2
  return 1
}

wait_for() {
  local deadline=$((SECONDS + $1)) description="$2"
  shift 2
  until "$@" >/dev/null 2>&1; do
    if (( SECONDS >= deadline )); then
      fail "timed out waiting for $description"
      return 1
    fi
    sleep 2
  done
}
