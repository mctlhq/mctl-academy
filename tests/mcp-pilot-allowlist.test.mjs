import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadQuestionBank } from "../server/academy/session/question-bank.mjs";
import { disclosureDigest, loadPilotAllowlist } from "../server/academy/session/content-gate.mjs";

// The questions the owner permitted AI hosts to receive (issue #746, decision D3): content/mcp-pilot-allowlist.json.
// Approving a change to this file is that written permission, so the file may only name questions that are eligible
// today, and every digest must be what the server computes from the text now. The check builds the eligible bundle
// the way the image does (no secret, nothing written outside a temporary directory).
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FILE = join(ROOT, "content", "mcp-pilot-allowlist.json");

function builtBank() {
  const dir = mkdtempSync(join(tmpdir(), "pilot-allowlist-"));
  execFileSync("node", ["scripts/build-content-bundle.mjs"], {
    cwd: ROOT,
    stdio: "ignore",
    env: {
      ...process.env,
      ACADEMY_BUNDLE_OUT: join(dir, "bundle.json"),
      ACADEMY_CATALOG_OUT: join(dir, "catalog.json"),
      ACADEMY_SERVER_GENERATED_DIR: join(dir, "generated"),
      ACADEMY_SITEMAP_OUT: join(dir, "sitemap.xml"),
    },
  });
  const bank = loadQuestionBank({
    dir: join(dir, "generated"),
    secret: "pilot-allowlist-test-secret-0123456789",
  });
  return { bank, done: () => rmSync(dir, { recursive: true, force: true }) };
}

test("the permitted list is well formed, small, of one course, and every entry is eligible with the digest of today's text", () => {
  const doc = JSON.parse(readFileSync(FILE, "utf8"));
  assert.equal(doc.schema_version, 1);
  assert.equal(doc.course_id, "agentic-ai-builder");
  assert.ok(Array.isArray(doc.questions) && doc.questions.length > 0 && doc.questions.length <= 40);
  const ids = doc.questions.map((q) => q.id);
  assert.equal(new Set(ids).size, ids.length, "no id twice");
  assert.deepEqual(ids, [...ids].sort(), "sorted, so a change shows in the diff");
  const loaded = loadPilotAllowlist(FILE);
  assert.equal(loaded.size, ids.length, "the loader accepts every entry");

  const { bank, done } = builtBank();
  try {
    for (const q of doc.questions) {
      const entry = bank.getQuestion(q.id);
      assert.ok(entry, `${q.id} is not eligible`);
      assert.equal(entry.courseId, doc.course_id, `${q.id} is of another course`);
      assert.equal(q.digest, disclosureDigest(entry), `${q.id}: the text changed since it was permitted`);
    }
  } finally {
    done();
  }
});

test("the check can fail: a changed digest or an unknown id is refused by the same comparison", () => {
  const { bank, done } = builtBank();
  try {
    const [first] = JSON.parse(readFileSync(FILE, "utf8")).questions;
    const entry = bank.getQuestion(first.id);
    const edited = {
      ...entry,
      question: {
        ...entry.question,
        options: entry.question.options.map((o, n) =>
          n === 0 ? { ...o, explanation: `${o.explanation} (edited)` } : o,
        ),
      },
    };
    assert.notEqual(disclosureDigest(edited), first.digest);
    assert.equal(bank.getQuestion("q-no-such-question"), undefined);
  } finally {
    done();
  }
});
