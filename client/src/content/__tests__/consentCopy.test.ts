import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PRIVACY_PARITY_SENTENCES } from "../consentCopy";

const privacy = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "PRIVACY.md"),
  "utf8",
);

/** The text of the "Connected apps (MCP)" section, up to the next ## heading. */
function section(): string {
  const start = privacy.indexOf("## Connected apps (MCP)");
  expect(start).toBeGreaterThan(-1);
  const next = privacy.indexOf("\n## ", start + 1);
  return privacy.slice(start, next === -1 ? undefined : next);
}

describe("consent copy parity", () => {
  it("every disclosure sentence of the consent page occurs in PRIVACY.md's Connected apps section", () => {
    const text = section().replace(/\s+/g, " ");
    for (const sentence of PRIVACY_PARITY_SENTENCES) {
      expect(text, sentence).toContain(sentence);
    }
  });
});
