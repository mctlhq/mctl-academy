/**
 * The MCP pilot's disclosure digest (issue #746, T11): one function in shared/ for the content lint and the server,
 * pinned here to a literal so that a change of its definition (field set, order, prefix, normalisation) is a visible
 * change of this file, not a silent re-listing of every question. The literal was computed outside the module, with
 * `shasum -a 256` over the canonical JSON written out below. Synthetic fixture only.
 *
 * The lint's stale-digest rule is tested with the other lint rules (tests/content-lint.test.mjs, "MCP pilot list").
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { disclosureDigest } from "../shared/mcp-pilot-allowlist.mjs";

// Bundle order on purpose: the options are not sorted by id, so a digest that sorts them is caught.
const fixture = () => ({
  id: "q-fixture00001",
  stem: "Which option is the fixture's key?",
  options: [
    { id: "b", text: "Option b", correct: false, explanation: "Why b is wrong." },
    { id: "a", text: "Option a", correct: true, explanation: "Why a is right." },
    { id: "d", text: "Option d", correct: false, explanation: "Why d is wrong." },
    { id: "c", text: "Option c", correct: false, explanation: "Why c is wrong." },
  ],
  sources: [{ title: "Fixture source", url: "https://docs.example.test/fixture", excerpt: "never digested" }],
});

const PINNED = "sha256:f106819c09fb0d7aa1f60bb2cb6621f00d725b50d6ea31f52cda8b3645e6ff1d";
const CANONICAL =
  '{"id":"q-fixture00001","options":[{"correct":false,"explanation":"Why b is wrong.","id":"b","text":"Option b"},' +
  '{"correct":true,"explanation":"Why a is right.","id":"a","text":"Option a"},' +
  '{"correct":false,"explanation":"Why d is wrong.","id":"d","text":"Option d"},' +
  '{"correct":false,"explanation":"Why c is wrong.","id":"c","text":"Option c"}],' +
  '"sources":[{"title":"Fixture source","url":"https://docs.example.test/fixture"}],' +
  '"stem":"Which option is the fixture\'s key?"}';

test("the fixture's digest equals the pinned literal", () => {
  assert.equal(disclosureDigest(fixture()), PINNED);
  assert.equal(`sha256:${createHash("sha256").update(CANONICAL, "utf8").digest("hex")}`, PINNED);
});

test("bundle order counts: the same options in id order are another digest", () => {
  const sorted = fixture();
  sorted.options.sort((x, y) => (x.id < y.id ? -1 : 1));
  assert.notEqual(disclosureDigest(sorted), PINNED);
  // The comparison a sorting digest makes equal, so this test is red under the reorder control on its own.
  assert.notEqual(disclosureDigest(sorted), disclosureDigest(fixture()));
});

test("every disclosed field counts; the excerpt does not", () => {
  const mutate = [
    (q) => (q.stem += " "),
    (q) => (q.options[0].text = "Option B"),
    (q) => (q.options[1].correct = false),
    (q) => (q.options[2].explanation = "Why d is wrong!"),
    (q) => (q.sources[0].title = "Fixture Source"),
    (q) => (q.sources[0].url = "https://docs.example.test/fixture/"),
    (q) => q.sources.push({ title: "Second", url: "https://docs.example.test/2", excerpt: "x" }),
  ];
  for (const [i, change] of mutate.entries()) {
    const q = fixture();
    change(q);
    assert.notEqual(disclosureDigest(q), PINNED, `mutation ${i}`);
  }
  const q = fixture();
  q.sources[0].excerpt = "another excerpt";
  assert.equal(disclosureDigest(q), PINNED, "the excerpt is never sent, so it is not digested");
});

test("nothing is normalised: a missing explanation, title or url has no digest", () => {
  const noExplanation = fixture();
  delete (/** @type {any} */ (noExplanation.options[0]).explanation);
  assert.throws(() => disclosureDigest(noExplanation), TypeError);
  const noUrl = fixture();
  delete (/** @type {any} */ (noUrl.sources[0]).url);
  assert.throws(() => disclosureDigest(noUrl), TypeError);
});
