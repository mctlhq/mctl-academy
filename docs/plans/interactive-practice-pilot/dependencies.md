# Dependency map

The EpicDefinition (`mctlhq/.github`, `roadmap/epics/academy-mcp-first.yaml`) stays authoritative.
This is a proposal to it, not a change.

```
a4 #707 (closed)  --> a4-mcp #746 --> a5 #708 --> a6-hosts #747
a3 #706 (closed)  ------------------> a5            ^
a4 --> a6 #709 (open; web code merged, flag off) ---+
a7 #710 (closed) + a5 + a4-mcp --> a8 #711 (later; not touched)
#824 V1 Personal: no edge to any of the above
```

| Edge | Today in the manifest | Proposal |
| --- | --- | --- |
| `a5` after `a4-mcp` | missing (`a5` depends on `a3`, `a4`) | add: external acceptance cannot happen without the tools |
| `a6-hosts` after `a6`, `a4-mcp`, `a5` | present | keep |
| pilot web resume after `a6` | `a6-hosts` only | keep; the per-account switch is an `a6` slice |

## Which pull request serves which issue

| Issue | Pull requests | Closes it? |
| --- | --- | --- |
| #746 | 1, 2, 3, 6, 7 | only if O1 = B and the criteria are met; the pilot exception is narrower than the issue, so the owner decides |
| #708 | 3 (registration), phase W evidence | external single-card acceptance, after the pilot |
| #747 | 4, acceptance steps 5 to 8 | after the host round trip |
| #709 | 4 | no: the global web switch is its own decision |
| #711 | none | untouched |
| #824 | none | independent; keeps its read-only surface |
