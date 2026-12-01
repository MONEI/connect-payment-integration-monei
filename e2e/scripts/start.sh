#!/usr/bin/env bash
set -euo pipefail
source "$(dirname "$0")/lib.sh"

if [[ -f "$GENERATED_DIR/run-id" ]]; then
  bash "$E2E_DIR/scripts/stop.sh"
fi

umask 077
mkdir -p "$GENERATED_DIR"
printf 'monei-e2e-%s\n' "$(node -p "require('node:crypto').randomBytes(8).toString('hex')")" >"$GENERATED_DIR/run-id"

# Preserve the startup error and try to clean up anything that was already created.
trap 'status=$?; bash "$E2E_DIR/scripts/stop.sh" || true; exit "$status"' ERR
run_script preflight

compose build processor-sale events enabler jwt-mock
tunnel_registered() { compose logs --no-color tunnel 2>/dev/null | grep -q 'Registered tunnel connection'; }
# Quick tunnels sometimes fail to register on a CI runner; a fresh tunnel usually registers at once.
for attempt in 1 2 3; do
  compose up -d --no-deps tunnel
  deadline=$((SECONDS + 60))
  until tunnel_registered || (( SECONDS >= deadline )); do sleep 2; done
  tunnel_registered && break
  echo "e2e: the Cloudflare tunnel did not register (attempt $attempt of 3)" >&2
  compose logs --no-color --tail 20 tunnel 2>/dev/null | sed -E 's/[a-z0-9-]+\.trycloudflare\.com/***/g' >&2
  compose rm -sf tunnel >/dev/null 2>&1
done
tunnel_registered || fail 'timed out waiting for the Cloudflare tunnel to register'
tunnel_url="$(compose logs --no-color tunnel | grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' | tail -1)"
[[ -n "$tunnel_url" ]] || fail 'Cloudflare did not provide a quick tunnel URL.'
if [[ "${GITHUB_ACTIONS:-}" == true ]]; then
  printf '::add-mask::%s\n' "${tunnel_url#https://}"
fi
printf 'E2E_TUNNEL_URL=%s\n' "$tunnel_url" >>"$GENERATED_DIR/runtime.env"
export E2E_TUNNEL_URL="$tunnel_url"

# Use the same image and live project settings as the stack for the Connect hook.
if ! compose run --rm --no-deps -T processor-sale npm run connector:post-deploy >/dev/null 2>&1; then
  fail 'the processor post-deploy hook failed'
fi
echo 'Processor post-deploy hook completed.'
compose up -d jwt-mock processor-sale processor-auth processor-hosted callbacks enabler events

callback_ready() {
  local response status=0
  local args=(-s --max-time 5 -o /dev/null -w '%{http_code}' -H 'Content-Type: application/json' -d '{}')
  response="$(curl "${args[@]}" "$1")" || status=$?
  # Some local resolvers filter the quick-tunnel hostname. Retry the lookup over HTTPS.
  if (( status == 6 )); then
    response="$(curl "${args[@]}" --doh-url https://cloudflare-dns.com/dns-query "$1")" || return 1
  fi
  [[ "$response" == 401 ]]
}
wait_for 90 'the SALE callback route through the tunnel' callback_ready "$tunnel_url/sale/webhooks/monei"
wait_for 90 'the AUTH callback route through the tunnel' callback_ready "$tunnel_url/auth/webhooks/monei"
wait_for 90 'the hosted callback route through the tunnel' callback_ready "$tunnel_url/hosted/webhooks/monei"
wait_for 30 'the enabler storefront' curl -fsS --max-time 5 http://127.0.0.1:18300/
wait_for 30 'the events app' curl -fsS --max-time 5 http://127.0.0.1:18383/health
run_script seed

echo 'E2E stack ready. Storefront: http://127.0.0.1:18300. Processors: SALE on 18380, AUTH on 18381, hosted on 18382. Events: 18383.'
