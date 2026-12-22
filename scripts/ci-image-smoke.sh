#!/usr/bin/env bash
# Boots a built academy image eight times (ACADEMY_MCP off, on, on with
# ACADEMY_MCP_AUTH=on, on with ACADEMY_MCP_APPS=on, ACADEMY_MCP_DASHBOARD=on
# with ACADEMY_MCP_AUTH on and off, and ACADEMY_MCP_STUDY_PLAN=on with the
# dashboard flag and without it) against an already-running Postgres, asserts
# the route surface, and compares the installed dependencies with bun.lock
# (scripts/check-image-lockfile.mjs, needs node on the host).
# Synthetic secrets only. Usage: scripts/ci-image-smoke.sh <image> <database-url>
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

# The public URLs default to http://localhost:<port>; boot C overrides both
# (a later -e wins).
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
# /privacy is rendered from client/src/seo/privacyPolicy.mjs: the image has no PRIVACY.md.
# /support is rendered from client/src/seo/supportPage.mjs.
for p in /healthz /readyz / /privacy /support /terms /llms.txt; do expect 8080 GET "$p" 200; done
# /llms.txt is built per request (server/llms-txt.mjs), so no file extension
# gives it a type: the route does, and it must still be plain text on the
# image's own runtime. The server suite runs on Node and cannot see a
# Content-Type that only Bun drops.
ctype=$(curl -s -o /dev/null -w '%{content_type}' "http://localhost:8080/llms.txt" || true)
if [ "$ctype" != 'text/plain; charset=utf-8' ]; then
  echo "FAIL GET /llms.txt content type: ${ctype:-none}" >&2
  fail=1
else
  echo "ok   GET /llms.txt content type -> $ctype"
fi
# The file is for assistants to fetch, not a search result: it carries the
# same X-Robots-Tag as the site's not-found page.
robots=$(curl -s -D - -o /dev/null "http://localhost:8080/llms.txt" | tr -d '\r' \
  | grep -i '^x-robots-tag:' | sed 's/^[^:]*: *//' || true)
if [ "$robots" != 'noindex' ]; then
  echo "FAIL GET /llms.txt X-Robots-Tag: ${robots:-none}" >&2
  fail=1
else
  echo "ok   GET /llms.txt X-Robots-Tag -> $robots"
fi
# The Markdown copies (server/markdown-pages.mjs) get their type from the
# route in the same way, on the page's .md address and on the page itself
# when negotiation picks Markdown; an unknown copy is a 404, not the SPA.
# curl -f fails on any HTTP error and its exit code is checked: a failed
# request is a failure here, never an empty type. The whole body is read:
# it starts with the agent block and ends with the independence sentence and
# one newline, so a truncated copy fails too.
expect 8080 GET /no-such-page.md 404
md_body=$(mktemp)
for spec in "/index.md|" "/courses/agentic-ai-builder.md|" "/practice|text/markdown"; do
  path=${spec%%|*}
  accept=${spec#*|}
  label="GET $path (Accept: ${accept:-default})"
  headers=()
  if [ -n "$accept" ]; then headers=(-H "Accept: $accept"); fi
  if ! ctype=$(curl -fsS -o "$md_body" -w '%{content_type}' ${headers[@]+"${headers[@]}"} "http://localhost:8080$path"); then
    echo "FAIL $label: curl failed" >&2
    fail=1
    continue
  fi
  if [ "$ctype" != 'text/markdown; charset=utf-8' ]; then
    echo "FAIL $label content type: ${ctype:-none}" >&2
    fail=1
  # Each read is checked for its own exit status: a read that fails is a
  # failure, never an empty string taken for a match.
  elif ! first=$(head -n 2 "$md_body") || [ "$first" != $'---\nagent:' ]; then
    echo "FAIL $label: the body does not start with the agent block" >&2
    fail=1
  elif ! last_line=$(tail -n 1 "$md_body") \
    || [ "$last_line" != 'mctl Academy is not affiliated with, endorsed by, or sponsored by Nebius, or by any other certification vendor.' ] \
    || ! last_byte=$(tail -c 1 "$md_body" | od -An -tx1) \
    || [ "${last_byte// /}" != 0a ]; then
    echo "FAIL $label: the body does not end with the independence sentence and a newline" >&2
    fail=1
  else
    echo "ok   $label -> $ctype, $(wc -c < "$md_body" | tr -d ' ') bytes"
  fi
done
rm -f "$md_body"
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

check() { # label, status (0 = ok)
  if [ "$2" -ne 0 ]; then
    echo "FAIL $1" >&2
    fail=1
  else
    echo "ok   $1"
  fi
}

rpc() { # port method
  curl -fsS -X POST "http://localhost:$1/mcp" \
    -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$2\"}"
}
rc=0
rpc 8081 tools/list | jq -e '[.result.tools[] | has("_meta")] | any | not' >/dev/null || rc=1
check "boot B (ACADEMY_MCP_APPS unset): no view metadata" "$rc"

# Boot D: the MCP Apps view of the catalogue is in the shipped image. The tools
# link 1.1.0; 1.0.0 stays served for hosts that cached the earlier tool list.
# The web showcase is on too, so the site's own frame of 1.1.0 is checked here.
d=$(boot 8083 -e ACADEMY_MCP=on -e ACADEMY_MCP_APPS=on -e ACADEMY_WEB_APP_SHOWCASE=on); cids+=("$d")
wait_up 8083
rc=0
rpc 8083 tools/list | jq -e '[.result.tools[]._meta.ui.resourceUri] | unique == ["ui://academy/app/1.1.0"]' >/dev/null || rc=1
rpc 8083 resources/list | jq -e '[.result.resources[].uri] == ["ui://academy/app/1.0.0", "ui://academy/app/1.1.0"]' >/dev/null || rc=1
check "boot D (ACADEMY_MCP_APPS=on): tools link the shipped view" "$rc"
rc=0
frame_headers=$(curl -fsS -D - -o /dev/null "http://localhost:8083/app-frame/catalog/1.1.0") || rc=1
grep -qi '^content-security-policy:.*sandbox allow-scripts' <<<"$frame_headers" || rc=1
grep -qi '^x-frame-options: SAMEORIGIN' <<<"$frame_headers" || rc=1
curl -fsS "http://localhost:8083/api/mcp-status" | jq -e '.showcase == true' >/dev/null || rc=1
check "boot D (ACADEMY_WEB_APP_SHOWCASE=on): the frame of 1.1.0 is served" "$rc"

runtime_line() { # container id
  docker logs "$1" 2>&1 | grep '"msg":"academy_runtime"' | head -1 || true
}

# Boot A's heartbeat: both flags at 0, request fence present.
line=$(runtime_line "$a")
case "$line" in
  *'"mcp_on":0,"mcp_auth_on":0,"fence":1'*) echo "ok   boot A runtime line" ;;
  *) echo "FAIL boot A runtime line: $line" >&2; fail=1 ;;
esac

# Boot C: ACADEMY_MCP=on and ACADEMY_MCP_AUTH=on. Production mode needs https
# URLs; the reserved .invalid TLD resolves nowhere and curl still talks to
# localhost, so the URLs are configuration only.
ORIGIN=https://academy.ci.invalid
c=$(boot 8082 -e ACADEMY_MCP=on -e ACADEMY_MCP_AUTH=on \
  -e BETTER_AUTH_URL="$ORIGIN" -e PUBLIC_BASE_URL="$ORIGIN"); cids+=("$c")
wait_up 8082
C=http://localhost:8082

# 1. Protected resource metadata.
rc=0
curl -s "$C/.well-known/oauth-protected-resource/mcp/me" | jq -e --arg o "$ORIGIN" \
  '.resource == ($o + "/mcp/me") and (.authorization_servers | index($o + "/api/auth") != null)' >/dev/null || rc=1
check "PRM names the resource and the authorization server" "$rc"

# 2. Authorization server metadata: no dynamic client registration.
rc=0
curl -s "$C/.well-known/oauth-authorization-server/api/auth" | jq -e --arg o "$ORIGIN" \
  '.issuer == ($o + "/api/auth") and ((.token_endpoint // "") != "") and .code_challenge_methods_supported == ["S256"] and .registration_endpoint == null' >/dev/null || rc=1
check "AS metadata: issuer, token endpoint, S256 only, no registration_endpoint" "$rc"

# 3. Anonymous and garbage-bearer calls get the 401 challenge, never 5xx.
for auth in "" "Bearer ci-garbage-token-0000000000000000000000000000"; do
  label="no token"
  [ -n "$auth" ] && label="garbage bearer"
  hdrs=$(curl -s -D - -o /dev/null -X POST "$C/mcp/me" -H 'content-type: application/json' \
    ${auth:+-H "Authorization: $auth"} -d '{}' | tr -d '\r' || true)
  status=$(echo "$hdrs" | head -1 | awk '{print $2}')
  rc=0
  [ "$status" = 401 ] || rc=1
  echo "$hdrs" | grep -i '^www-authenticate:' \
    | grep -q "resource_metadata=\"$ORIGIN/.well-known/oauth-protected-resource/mcp/me\"" || rc=1
  check "POST /mcp/me ($label) -> 401 with challenge (got $status)" "$rc"
done

# 4. Token endpoint: a 4xx JSON error, not 404 (unmounted) and not 5xx.
tok=$(curl -s -w '\n%{http_code}' -X POST "$C/api/auth/oauth2/token" \
  -H 'content-type: application/x-www-form-urlencoded' \
  --data 'grant_type=authorization_code&code=ci-bogus&client_id=ci-none&code_verifier=ci-verifier-0000000000000000000000000000000000000000' || true)
tok_status=$(echo "$tok" | tail -1)
rc=0
{ [ "$tok_status" = 400 ] || [ "$tok_status" = 401 ]; } || rc=1
echo "$tok" | sed '$d' | jq -e '.error != null' >/dev/null || rc=1
check "token endpoint -> 400/401 JSON error (got $tok_status)" "$rc"

# 5. Client registration is refused exactly like an unknown path.
reg=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$C/api/auth/oauth2/register" -H 'content-type: application/json' -d '{}')
ctl=$(curl -s -o /dev/null -w '%{http_code}' -X POST "$C/api/auth/oauth2/__control__" -H 'content-type: application/json' -d '{}')
rc=0
[ "$reg" = "$ctl" ] || rc=1
check "register refused like the control path (register $reg, control $ctl)" "$rc"

# 6. None of the above created a client row.
clients=$(docker run --rm --network host postgres:16-alpine psql "$DB_URL" -tAc 'select count(*) from "oauthClient"' | tr -d '[:space:]' || true)
rc=0
[ "$clients" = 0 ] || rc=1
check "oauthClient rows: ${clients:-unreadable} (expected 0)" "$rc"

# 7. Anonymous /mcp is unchanged.
names=$(curl -fsS -X POST "$C/mcp" \
  -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | jq -c '[.result.tools[].name] | sort' || echo "request failed")
rc=0
[ "$names" = '["academy_catalog","academy_course"]' ] || rc=1
check "boot C anonymous tools/list: $names" "$rc"

# 8. Heartbeat with both flags on and the fence.
line=$(runtime_line "$c")
case "$line" in
  *'"mcp_on":1,"mcp_auth_on":1,"fence":1'*) echo "ok   boot C runtime line" ;;
  *) echo "FAIL boot C runtime line: $line" >&2; fail=1 ;;
esac

# Boots E and F: the personal dashboard flag. /mcp/me needs a token, so the
# boot line is the evidence of the flag; with AUTH off the flag is inert and
# the pod still boots (the emergency rollback).
ON_LINE='[mcp] dashboard view: on'
IGNORED_LINE='[boot] ACADEMY_MCP_DASHBOARD=on ignored: /mcp/me is not mounted'
lines() { # container id, exact line
  docker logs "$1" 2>&1 | grep -cxF "$2" || true
}

rc=0
{ [ "$(lines "$c" "$ON_LINE")" = 0 ] && [ "$(lines "$c" "$IGNORED_LINE")" = 0 ]; } || rc=1
check "boot C (ACADEMY_MCP_DASHBOARD unset): no dashboard line" "$rc"

e=$(boot 8084 -e ACADEMY_MCP=on -e ACADEMY_MCP_AUTH=on -e ACADEMY_MCP_DASHBOARD=on \
  -e BETTER_AUTH_URL="$ORIGIN" -e PUBLIC_BASE_URL="$ORIGIN"); cids+=("$e")
wait_up 8084
expect 8084 POST /mcp/me 401
rc=0
{ [ "$(lines "$e" "$ON_LINE")" = 1 ] && [ "$(lines "$e" "$IGNORED_LINE")" = 0 ]; } || rc=1
check "boot E (dashboard flag on, AUTH on): one 'dashboard view: on' line" "$rc"

f=$(boot 8085 -e ACADEMY_MCP=on -e ACADEMY_MCP_DASHBOARD=on); cids+=("$f")
wait_up 8085
expect 8085 POST /mcp/me 404
rc=0
{ [ "$(lines "$f" "$ON_LINE")" = 0 ] && [ "$(lines "$f" "$IGNORED_LINE")" = 1 ]; } || rc=1
check "boot F (dashboard flag on, AUTH off): boots, one 'ignored' line" "$rc"

# Boots G and H: the study plan on the dashboard card. It acts only together with
# the dashboard flag; without it the pod boots and says so. The view the plan
# links is a file of its own, which boot G reads from the image.
PLAN_ON_LINE='[mcp] dashboard study plan: on'
PLAN_NO_DASHBOARD_LINE='[boot] ACADEMY_MCP_STUDY_PLAN=on ignored: ACADEMY_MCP_DASHBOARD is not on'
plan_mentions() { # container id
  docker logs "$1" 2>&1 | grep -ciE 'study.?plan' || true
}

rc=0
{ [ "$(plan_mentions "$c")" = 0 ] && [ "$(plan_mentions "$e")" = 0 ] && [ "$(plan_mentions "$f")" = 0 ]; } || rc=1
check "boots C, E and F (ACADEMY_MCP_STUDY_PLAN unset): no study plan line" "$rc"

g=$(boot 8086 -e ACADEMY_MCP=on -e ACADEMY_MCP_AUTH=on -e ACADEMY_MCP_DASHBOARD=on -e ACADEMY_MCP_STUDY_PLAN=on \
  -e BETTER_AUTH_URL="$ORIGIN" -e PUBLIC_BASE_URL="$ORIGIN"); cids+=("$g")
wait_up 8086
expect 8086 POST /mcp/me 401
rc=0
{ [ "$(lines "$g" "$ON_LINE")" = 1 ] && [ "$(lines "$g" "$PLAN_ON_LINE")" = 1 ] && [ "$(plan_mentions "$g")" = 1 ]; } || rc=1
check "boot G (study plan on with the dashboard): one 'dashboard study plan: on' line" "$rc"

h=$(boot 8087 -e ACADEMY_MCP=on -e ACADEMY_MCP_AUTH=on -e ACADEMY_MCP_STUDY_PLAN=on \
  -e BETTER_AUTH_URL="$ORIGIN" -e PUBLIC_BASE_URL="$ORIGIN"); cids+=("$h")
wait_up 8087
expect 8087 POST /mcp/me 401
rc=0
{ [ "$(lines "$h" "$ON_LINE")" = 0 ] && [ "$(lines "$h" "$PLAN_NO_DASHBOARD_LINE")" = 1 ] && [ "$(plan_mentions "$h")" = 1 ]; } || rc=1
check "boot H (study plan on, no dashboard flag): boots, one 'ignored' line" "$rc"

# The image holds exactly what bun.lock records (#752). Exit 1: it differs;
# exit 2: it could not be compared. Both fail the run. So does exit 0 without
# the check's verdict on this image: a run that compared nothing prints none.
rc=0
out=$(node "$(dirname "$0")/check-image-lockfile.mjs" "$IMAGE") || rc=$?
[ -z "$out" ] || echo "$out"
label="installed dependencies match bun.lock (exit $rc)"
case "$rc:$out" in
  "0:check-image-lockfile: $IMAGE: "[1-9]*" installed packages, all as bun.lock records.") ;;
  0:*)
    rc=2
    label="installed dependencies: exit 0 without a verdict, nothing was compared"
    ;;
esac
check "$label" "$rc"

exit "$fail"
