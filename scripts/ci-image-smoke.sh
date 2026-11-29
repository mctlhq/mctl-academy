#!/usr/bin/env bash
# Boots a built academy image twice (ACADEMY_MCP off, then on) against an
# already-running Postgres and asserts the route surface. Synthetic secrets
# only. Usage: scripts/ci-image-smoke.sh <image> <database-url>
set -euo pipefail

IMAGE="${1:?image}"
DB_URL="${2:?database url}"
fail=0
cids=()

cleanup() {
  for c in "${cids[@]:-}"; do
    [ -n "$c" ] || continue
    if [ "$fail" -ne 0 ]; then docker logs "$c" 2>&1 | tail -50 || true; fi
    docker rm -f "$c" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT

boot() { # port, extra docker args...
  local port="$1"; shift
  docker run -d --network host \
    -e PORT="$port" -e DATABASE_URL="$DB_URL" \
    -e BETTER_AUTH_SECRET=ci-synthetic-secret \
    -e BETTER_AUTH_URL="http://localhost:$port" -e PUBLIC_BASE_URL="http://localhost:$port" \
    -e GITHUB_CLIENT_ID=ci-dummy-client-id -e GITHUB_CLIENT_SECRET=ci-dummy-client-secret \
    "$@" "$IMAGE"
}

wait_up() {
  for _ in $(seq 1 60); do
    if curl -fsS -o /dev/null "http://localhost:$1/healthz"; then return 0; fi
    sleep 1
  done
  echo "server on :$1 did not become healthy" >&2
  fail=1
  return 1
}

expect() { # port method path status
  local got
  got=$(curl -s -o /dev/null -w '%{http_code}' -X "$2" "http://localhost:$1$3")
  if [ "$got" != "$4" ]; then
    echo "FAIL $2 $3: expected $4, got $got" >&2
    fail=1
  else
    echo "ok   $2 $3 -> $got"
  fi
}

# Boot A: flag off.
a=$(boot 8080); cids+=("$a")
wait_up 8080
for p in /healthz /readyz /; do expect 8080 GET "$p" 200; done
for m in GET POST; do expect 8080 "$m" /mcp 404; done
for p in /mcp/me /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/mcp \
  /.well-known/oauth-authorization-server /api/auth/oauth2/authorize /api/auth/oauth2/token; do
  expect 8080 GET "$p" 404
done

# Boot B: flag on.
b=$(boot 8081 -e ACADEMY_MCP=on); cids+=("$b")
wait_up 8081
if ! names=$(curl -fsS -X POST "http://localhost:8081/mcp" \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq -c '[.result.tools[].name] | sort'); then
  names="request failed"
fi
if [ "$names" != '["academy_catalog","academy_course"]' ]; then
  echo "FAIL tools/list: $names" >&2
  fail=1
else
  echo "ok   tools/list -> $names"
fi

exit "$fail"
