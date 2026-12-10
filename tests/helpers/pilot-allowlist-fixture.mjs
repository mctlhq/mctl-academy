// Boots this process's MCP pilot question list (server/academy/session/content-gate.mjs bootPilotAllowlist) on a
// fixture that is `loaded`: one synthetic id with a placeholder digest, so it permits no real question. Call it before
// importing server/auth.mjs: the first caller decides the boot list, and the OAuth scope gate refuses
// `academy:practice.read` unless that list is `loaded` (R26). Returns the list.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bootPilotAllowlist } from "../../server/academy/session/content-gate.mjs";
import { PILOT_COURSE } from "../../shared/mcp-pilot-allowlist.mjs";

export function bootLoadedAllowlistFixture() {
  const file = join(mkdtempSync(join(tmpdir(), "academy-boot-allowlist-")), "mcp-pilot-allowlist.yaml");
  writeFileSync(
    file,
    `schema_version: 1\ncourse: ${PILOT_COURSE}\nquestions:\n  - id: q-000000000000\n    disclosure: sha256:${"0".repeat(64)}\n`,
  );
  const list = bootPilotAllowlist({ file });
  if (list.state !== "loaded") throw new Error(`the fixture list is ${list.state}, not loaded`);
  return list;
}
