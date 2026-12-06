# MCP release and rollback runbook

Operational steps for switching `ACADEMY_MCP_AUTH` off and rolling the image
back. It restates, and does not change, the order in
[`mcp-oauth-request-fence.md`](mcp-oauth-request-fence.md) ("Activation rule",
"Rolling the application back"). Nothing here turns a flag on.

`P` below means `pod=~"labs-mctl-academy-.*", namespace="labs"`. The gauges
come from the `academy_runtime` line every pod writes at boot and every 60 s
(`server/academy/runtime-report.mjs`): keys `version`, `mcp_on`,
`mcp_auth_on`, `fence`. An image older than that change writes no line, and
no line means "unknown", which is not "off".

## Where the flags are set

`ACADEMY_MCP` and `ACADEMY_MCP_AUTH` are in the `env:` block of the service values in
mctl-gitops (`ACADEMY_MCP: "on"`, `ACADEMY_MCP_AUTH: "off"`, always quoted: an unquoted `on`
renders as `"true"`, which the app reads as off). The normal change is a gitops PR. The
emergency path used below is `mctl_deploy_service action=update-config`; afterwards confirm
that gitops holds the same quoted value, because a gitops sync would otherwise undo it (their
interaction has not been observed on this service). `ACADEMY_MCP_DASHBOARD`
([`mcp-personal-dashboard.md`](mcp-personal-dashboard.md)) is inert without
`ACADEMY_MCP_AUTH="on"`: step 1 below needs no change to it and the pod boots. `ACADEMY_MCP_STUDY_PLAN`
(same document) is likewise inert without both `ACADEMY_MCP_AUTH="on"` and
`ACADEMY_MCP_DASHBOARD="on"`, so no rollback has to touch it. `ACADEMY_MCP_REQUEST_LOG`
(the `mcp_request` line of [`mcp-metrics.md`](mcp-metrics.md)) only adds log lines and boots
whatever its value; it is `"on"` only during an approved diagnosis window and `"off"` otherwise,
and no rollback has to touch it. An `action=deploy` tag bump has erased a
populated `env:` block before, so after every tag bump run the per-pod flag check below
before assuming the flags held.

## Steps (target: under 30 minutes from decision to the earlier image serving)

| Step | Who | Action | Verified by | Budget |
|---|---|---|---|---|
| 0 Decide | Academy owner, or the on-call platform admin if the owner is unreachable for 15 minutes during a critical alert | Decide to roll back | The alert or the report that triggered it | 5 min |
| 1 Flag off | Platform admin | `mctl_deploy_service action=update-config` with `ACADEMY_MCP_AUTH` removed or `off`. `ACADEMY_MCP` stays unless `/mcp` itself is the problem | `mctl_get_workflow_status` Succeeded; `mctl_get_service_status` Synced and Healthy | 5 min |
| 2 Observe off on every pod | Platform admin | Wait for the rollout to finish | `mctl_get_service_pods` lists only pods created after step 1, and `max(academy_runtime_mcp_auth_on{P}) == 0` and `count(academy_runtime_fence{P}) == count(kube_pod_status_phase{namespace="labs",pod=~"labs-mctl-academy-.*",phase="Running"} == 1)` hold for 2 consecutive minutes; `curl -s -o /dev/null -w '%{http_code}' -X POST https://academy.mctl.ai/mcp/me` prints 404 | 5 min |
| 3 Earlier image | Platform admin | Only after step 2: `mctl_rollback_service` to the earlier tag. Never run a migration `down`; the schema stays | `mctl_get_service_status`; the boot log has no `[boot] Fatal`. `AcademyRuntimeReportMissing` may fire if the earlier image predates the heartbeat; the flags are then known off from step 1's config, not from the heartbeat | 10 min |
| 4 Close | Academy owner | Note the incident on the issue, without personal data | - | 5 min |

The flag stays off while any earlier image serves.

## Rollout check after every tag bump

1. `mctl_get_service_pods` for `labs/mctl-academy`: every pod runs the new
   tag's image. The pod's reported image is the image config digest. It must
   equal the `.config.digest` of the tag's platform manifest. That differs
   from `image.digest` in `values.yaml`, which is the manifest or index digest;
   they are different objects, not a mismatch.
2. Per-pod flags: `academy_runtime_mcp_on{P}`, `academy_runtime_mcp_auth_on{P}`
   and `academy_runtime_fence{P}` each have one series per running pod, with the
   values the release intends. The `fence` series only marks that the image's code
   contains the request fence (it is 1 even with ACADEMY_MCP_AUTH off; whether the
   fence is active is `mcp_auth_on`); the digest check above does not replace it.
3. Only then continue (for example, consider activation).

## Notes

- A quiet fence-refusal counter is not proof of no refusals: a stale write is
  skipped by the database trigger without an error, so only some cases leave a
  `oauth_fence_outcome` line. Conversely a non-zero count is an upper bound: any
  5xx on a fenced path (a database outage, an unrelated provider error) is logged
  the same way, and so is the fence's own 503 when no stamp could be captured.
- The privilege check and the database-restore notes stay in the fence doc.
- Do not put user, client or principal identifiers into incident notes.
