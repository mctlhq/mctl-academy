#!/usr/bin/env bash
# Runs the operator script from the built image exactly as the Kubernetes Job does:
# the image's own user (uid 1000), read-only root filesystem, no capabilities, no new
# privileges, only DATABASE_URL and PUBLIC_BASE_URL in the environment. Checks the
# contract the runbook relies on: dry-run writes nothing, a read-only session cannot
# write, create and disable are idempotent, no connection string or password ever
# reaches the output. Needs a database where a booted ACADEMY_MCP_AUTH=on image has
# already seeded oauthResource (scripts/ci-image-smoke.sh boot C does).
# Synthetic secrets only. Usage: scripts/ci-image-operator-smoke.sh <image> <database-url> <public-base-url>
# Set DOCKER_NET_ARGS to change the default "--network host" (local runs).
set -uo pipefail

IMAGE="${1:?image}"
DB_URL="${2:?database url}"
ORIGIN="${3:?public base url}"
NET="${DOCKER_NET_ARGS---network host}"
fail=0

ok() { echo "ok   $1"; }
bad() { echo "FAIL $1" >&2; fail=1; }

# op <extra docker env args...> -- <script args...>; sets $out and $rc
op() {
  local envs=()
  while [ "$1" != "--" ]; do envs+=("$1"); shift; done
  shift
  # shellcheck disable=SC2086
  out=$(docker run --rm $NET --read-only --cap-drop ALL --security-opt no-new-privileges \
    -e DATABASE_URL="$DB_URL" -e PUBLIC_BASE_URL="$ORIGIN" ${envs[@]+"${envs[@]}"} \
    "$IMAGE" bun scripts/oauth-client.mjs "$@" 2>&1)
  rc=$?
  ALL_OUT+="$out"$'\n'
}
ALL_OUT=""
count() { # sql -> number
  # shellcheck disable=SC2086
  docker run --rm $NET postgres:16-alpine psql "$DB_URL" -tAc "$1" | tr -d '[:space:]'
}
want() { # label expected-rc
  if [ "$rc" -eq "$2" ]; then ok "$1 (exit $rc)"; else bad "$1: expected exit $2, got $rc: $out"; fi
}

CID="ci-op-$(date +%s)-$$"
ARGS=(create --client-id "$CID" --name "CI operator smoke" --redirect-uri http://localhost:8765/callback --actor ci-operator)

op -- list
want "list" 0
echo "$out" | jq -e '.clients | map(select(.clientId == "'"$CID"'")) | length == 0' >/dev/null && ok "list: smoke client absent" || bad "list shows the smoke client before create"

op -- "${ARGS[@]}" --dry-run
want "create --dry-run" 0
echo "$out" | jq -e '.result == "dry_run"' >/dev/null && ok "dry-run result" || bad "dry-run result: $out"
[ "$(count "select count(*) from \"oauthClient\" where \"clientId\" = '$CID'")" = 0 ] && ok "dry-run wrote nothing" || bad "dry-run wrote a row"

# A read-only session cannot write, whatever the role may do (read-only Job variant).
op -e "PGOPTIONS=-c default_transaction_read_only=on" -- "${ARGS[@]}"
want "create under a read-only session is refused" 4
[ "$(count "select count(*) from \"oauthClient\" where \"clientId\" = '$CID'")" = 0 ] && ok "read-only session wrote nothing" || bad "read-only session wrote a row"
op -e "PGOPTIONS=-c default_transaction_read_only=on" -- list
want "list under a read-only session still works" 0

op -- "${ARGS[@]}"
want "create" 0
echo "$out" | jq -e '.result == "created"' >/dev/null && ok "create result: created" || bad "create result: $out"
op -- "${ARGS[@]}"
want "create again" 0
echo "$out" | jq -e '.result == "unchanged"' >/dev/null && ok "create again: unchanged (idempotent)" || bad "second create: $out"
op -- create --client-id "$CID" --name "Another name" --redirect-uri http://localhost:8765/callback --actor ci-operator
want "create with another spec for the same id is refused" 2

op -- list
echo "$out" | jq -e '.clients | map(select(.clientId == "'"$CID"'" and .disabled == false and .consentingLearners == 0 and .liveAccess == 0)) | length == 1' >/dev/null \
  && ok "list: one live client, no learners, no tokens" || bad "list after create: $out"

op -- disable --client-id "$CID" --actor ci-operator --reason "ci smoke"
want "disable" 0
echo "$out" | jq -e '.result == "disabled" and (.rerun_after | length > 0)' >/dev/null && ok "disable receipt has rerun_after" || bad "disable receipt: $out"
op -- disable --client-id "$CID" --actor ci-operator --reason "ci smoke"
echo "second disable: exit $rc $(echo "$out" | head -c 200)"
op -- create --client-id "$CID" --name "CI operator smoke" --redirect-uri http://localhost:8765/callback --actor ci-operator
want "a disabled id is never reused" 2

# Nothing secret in any output, including a failed connection.
PW=$(echo "$DB_URL" | sed -E 's#^[a-z]+://[^:]+:([^@]*)@.*#\1#')
# A role that does not exist fails whatever pg_hba says (a loopback `trust` rule accepts any password).
BAD_URL=$(echo "$DB_URL" | sed -E 's#^([a-z]+://)[^:]+:[^@]*@#\1ci_no_such_role:ci-wrong-password-9f3a@#')
# shellcheck disable=SC2086
out=$(docker run --rm $NET --read-only --cap-drop ALL --security-opt no-new-privileges \
  -e DATABASE_URL="$BAD_URL" -e PUBLIC_BASE_URL="$ORIGIN" "$IMAGE" bun scripts/oauth-client.mjs list 2>&1); rc=$?
ALL_OUT+="$out"$'\n'
want "list with unusable credentials fails closed" 4
for needle in "$DB_URL" "$PW" "ci-wrong-password-9f3a"; do
  [ -n "$needle" ] || continue
  if printf '%s' "$ALL_OUT" | grep -qF -- "$needle"; then bad "output contains a connection secret"; else ok "output free of a connection secret"; fi
done

exit "$fail"
