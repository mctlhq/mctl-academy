/**
 * Practice-session question bank (issue #707, slice 1b): the bank part of T7
 * (content change: the two revisions and the keyed MAC) and of T8
 * (eligibility: only the eligible bundle is selectable, the domain filter is
 * honoured). Needs no database: the module reads files and nothing else.
 *
 * The expected values of the T7 cases are NOT taken from the module. The
 * canonical JSON is typed out below, the HKDF is done by hand from HMAC
 * (RFC 5869) and the two hex digests are literals, so a change of the field
 * set, the canonical form, the HKDF hash, salt, info or length, or the MAC
 * encoding fails here instead of silently re-deriving itself. The secrets are
 * literal fake ones: an ASCII one, and a non-ASCII one that pins the secret's
 * encoding into the key material (UTF-8). A second golden question has option
 * ids whose code unit order and locale order differ, which pins the sort.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { canonicalJson, loadQuestionBank } from "../server/academy/session/question-bank.mjs";
import {
  FIXTURE_BUNDLE,
  FIXTURE_CATALOG,
  writeGeneratedFixture,
} from "./helpers/academy-generated-fixture.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SECRET = "t7-literal-secret-not-for-production-0123456789abcdef";

const scratch = [];
after(() => {
  for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

/** writeGeneratedFixture, with the directory removed when the file is done. */
function fixtureDir(options) {
  const dir = writeGeneratedFixture(options);
  scratch.push(dir);
  return dir;
}

// ----------------------------------------------------------- the T7 question

const GOLDEN_STEM = 'Which "quoted" header carries the key?\nCaf\u00e9 \u{1D49C}';
const GOLDEN_TAB_TEXT = "Tab\there and back\\slash";

/** Keys and options deliberately out of order; the extra fields are not part of either value. */
const golden = (over = {}) => ({
  stem: GOLDEN_STEM,
  options: [
    { id: "d", text: "Option D", correct: false, explanation: "Why D is wrong." },
    { id: "b", text: GOLDEN_TAB_TEXT, correct: false, explanation: "Why B is wrong." },
    { id: "a", text: "Option A", correct: false, explanation: "Why A is wrong." },
    { id: "c", text: "Option C", correct: true, explanation: "Why C is right." },
  ],
  domain: "domain-1",
  objective: "domain-1/alpha",
  course_id: "course-one",
  id: "q-t7-golden-0001",
  objectiveTitle: "Alpha",
  sources: [{ title: "Doc", url: "https://example.test/doc", excerpt: "an excerpt" }],
  ...over,
});

// The canonical JSON of that question, typed out: sorted keys, no whitespace,
// options sorted by id, UTF-8 text raw. Public: {id,course_id,domain,stem,
// options:[{id,text}]}. Keyed: the same with `correct` in each option.
const STEM_JSON_HEAD = String.raw`"stem":"Which \"quoted\" header carries the key?\nCaf`;
const STEM_JSON_TAIL = "\u00e9 \u{1D49C}";
const PUBLIC_JSON =
  String.raw`{"course_id":"course-one","domain":"domain-1","id":"q-t7-golden-0001","options":[` +
  String.raw`{"id":"a","text":"Option A"},{"id":"b","text":"Tab\there and back\\slash"},` +
  String.raw`{"id":"c","text":"Option C"},{"id":"d","text":"Option D"}],` +
  STEM_JSON_HEAD +
  STEM_JSON_TAIL +
  String.raw`"}`;
const KEYED_JSON =
  String.raw`{"course_id":"course-one","domain":"domain-1","id":"q-t7-golden-0001","options":[` +
  String.raw`{"correct":false,"id":"a","text":"Option A"},` +
  String.raw`{"correct":false,"id":"b","text":"Tab\there and back\\slash"},` +
  String.raw`{"correct":true,"id":"c","text":"Option C"},` +
  String.raw`{"correct":false,"id":"d","text":"Option D"}],` +
  STEM_JSON_HEAD +
  STEM_JSON_TAIL +
  String.raw`"}`;

// Literals: computed once with an independent implementation (Python hashlib
// and hmac, the HKDF written out by hand), not with this module.
const GOLDEN_REVISION = "d9940200d6405b6943b7e39359b7105c9153beac108c6e492e2953a2a027cc28";
const GOLDEN_MAC_KEY = "bd1e690ff9d1c54b4e4a0bd7a5688e59bb6b9f9b8022a6bdd8528c71da7b1b35";
const GOLDEN_MAC = "430cedecce1bae9276ba35f5470bd221dfd55e3bb67386d2c9b4ae764d20c162";

// The same question under a secret with a two-byte letter and an astral
// character. UTF-8 and latin1 agree on ASCII only, so the ASCII golden above
// cannot tell them apart; these two literals can. The revision does not depend
// on the secret, so it is GOLDEN_REVISION again.
const NONASCII_SECRET = "t7-s\u00e9cr\u00e8t-\u{1D49C}-\u00fc-not-for-production";
const GOLDEN_MAC_KEY_NONASCII = "04fc9c5ff7c236f868cd9105d47758c61cec4237fbfa12be73d70f0916ca69e9";
const GOLDEN_MAC_NONASCII = "da408975a12778c1508e866ab94a3950ba261bd6f91fd3743731d5b662741c27";

// A second question, whose option ids sort one way by UTF-16 code unit
// (B 0x42, _ 0x5f, a 0x61, d 0x64) and another by locale (_, a, B, d). The
// options are in file order d, B, a, _ . Same literal origin as above.
const orderQuestion = (over = {}) => ({
  id: "q-t7-order-0001",
  course_id: "course-one",
  domain: "domain-1",
  stem: "Which option id sorts first?",
  options: [
    { id: "d", text: "Option d", correct: false },
    { id: "B", text: "Option B", correct: false },
    { id: "a", text: "Option a", correct: true },
    { id: "_", text: "Option underscore", correct: false },
  ],
  ...over,
});
const ORDER_PUBLIC_JSON =
  '{"course_id":"course-one","domain":"domain-1","id":"q-t7-order-0001","options":[' +
  '{"id":"B","text":"Option B"},{"id":"_","text":"Option underscore"},' +
  '{"id":"a","text":"Option a"},{"id":"d","text":"Option d"}],' +
  '"stem":"Which option id sorts first?"}';
const ORDER_KEYED_JSON =
  '{"course_id":"course-one","domain":"domain-1","id":"q-t7-order-0001","options":[' +
  '{"correct":false,"id":"B","text":"Option B"},{"correct":false,"id":"_","text":"Option underscore"},' +
  '{"correct":true,"id":"a","text":"Option a"},{"correct":false,"id":"d","text":"Option d"}],' +
  '"stem":"Which option id sorts first?"}';
const ORDER_REVISION = "ff1bbd99d8c22f85d9d14080aff9fe0b770e9a053a95e1c984993be49adb466f";
const ORDER_MAC = "ac2e5acd08894ca3d5e662b94e0a3db709376054c87ee9880eea4372847bce48";

/** HKDF-SHA-256, one output block, written out from RFC 5869 over plain HMAC. */
function hkdfByHand(ikm, salt, info) {
  const prk = createHmac("sha256", salt.length > 0 ? salt : Buffer.alloc(32))
    .update(ikm)
    .digest();
  return createHmac("sha256", prk)
    .update(Buffer.concat([Buffer.from(info, "utf8"), Buffer.from([1])]))
    .digest();
}
const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");

/** @param {any[]} bundle */
function bankOf(bundle, secret = SECRET) {
  return loadQuestionBank({ dir: fixtureDir({ bundle }), secret });
}
const BUNDLE = () => [golden(), ...structuredClone(FIXTURE_BUNDLE)];

function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

// ------------------------------------------------------------ T7: bank part

test("T7 bank: the test's own literals are what they claim to be", () => {
  const parsed = JSON.parse(PUBLIC_JSON);
  assert.equal(parsed.stem, GOLDEN_STEM);
  assert.equal(parsed.options[1].text, GOLDEN_TAB_TEXT);
  assert.deepEqual(Object.keys(parsed), ["course_id", "domain", "id", "options", "stem"]);
  assert.deepEqual(
    JSON.parse(KEYED_JSON).options.map((o) => o.correct),
    [false, false, true, false],
  );
  assert.equal(sha256(PUBLIC_JSON), GOLDEN_REVISION);
  assert.equal(
    hkdfByHand(Buffer.from(SECRET, "utf8"), Buffer.alloc(0), "mctl-academy/session/content-mac/v1").toString(
      "hex",
    ),
    GOLDEN_MAC_KEY,
  );
  assert.equal(
    createHmac("sha256", Buffer.from(GOLDEN_MAC_KEY, "hex")).update(KEYED_JSON, "utf8").digest("hex"),
    GOLDEN_MAC,
  );
  assert.notEqual(sha256(KEYED_JSON), GOLDEN_REVISION);

  // The non-ASCII secret: UTF-8 gives the literal key, latin1 does not.
  const info = "mctl-academy/session/content-mac/v1";
  assert.equal(
    hkdfByHand(Buffer.from(NONASCII_SECRET, "utf8"), Buffer.alloc(0), info).toString("hex"),
    GOLDEN_MAC_KEY_NONASCII,
  );
  assert.notEqual(
    hkdfByHand(Buffer.from(NONASCII_SECRET, "latin1"), Buffer.alloc(0), info).toString("hex"),
    GOLDEN_MAC_KEY_NONASCII,
  );
  assert.equal(
    createHmac("sha256", Buffer.from(GOLDEN_MAC_KEY_NONASCII, "hex"))
      .update(KEYED_JSON, "utf8")
      .digest("hex"),
    GOLDEN_MAC_NONASCII,
  );

  // The order question: ids sorted by code unit, `correct` attached to its own option.
  assert.deepEqual(
    JSON.parse(ORDER_PUBLIC_JSON).options.map((o) => o.id),
    ["B", "_", "a", "d"],
  );
  assert.deepEqual(
    JSON.parse(ORDER_KEYED_JSON).options.map((o) => [o.id, o.correct]),
    [
      ["B", false],
      ["_", false],
      ["a", true],
      ["d", false],
    ],
  );
  assert.equal(sha256(ORDER_PUBLIC_JSON), ORDER_REVISION);
  assert.equal(
    createHmac("sha256", Buffer.from(GOLDEN_MAC_KEY, "hex")).update(ORDER_KEYED_JSON, "utf8").digest("hex"),
    ORDER_MAC,
  );
});

test("T7 bank: questionRevision and contentMac are the values written in the test", () => {
  const entry = bankOf(BUNDLE()).getQuestion("q-t7-golden-0001");
  assert.ok(entry);
  assert.equal(entry.questionRevision, sha256(PUBLIC_JSON));
  assert.equal(entry.questionRevision, GOLDEN_REVISION);
  assert.equal(entry.contentMac, GOLDEN_MAC);
  assert.match(entry.questionRevision, /^[0-9a-f]{64}$/);
  assert.match(entry.contentMac, /^[0-9a-f]{64}$/);
});

test("T7 bank: the secret enters the key as UTF-8 (a non-ASCII secret has its own golden MAC)", () => {
  const entry = bankOf(BUNDLE(), NONASCII_SECRET).getQuestion("q-t7-golden-0001");
  assert.ok(entry);
  assert.equal(entry.contentMac, GOLDEN_MAC_NONASCII);
  assert.notEqual(entry.contentMac, GOLDEN_MAC);
  assert.equal(entry.questionRevision, GOLDEN_REVISION);
});

test("T7 bank: options sort by id in code unit order, whatever the order in the file", () => {
  const forward = orderQuestion();
  const backward = orderQuestion({ options: [...forward.options].reverse() });
  for (const question of [forward, backward]) {
    const entry = bankOf([question]).getQuestion("q-t7-order-0001");
    assert.ok(entry);
    assert.equal(entry.questionRevision, ORDER_REVISION);
    assert.equal(entry.contentMac, ORDER_MAC);
  }
});

test("T7 bank: only {id, course_id, domain, stem, options id and text} feed the revision, plus correct for the MAC", () => {
  const base = bankOf(BUNDLE()).getQuestion("q-t7-golden-0001");
  assert.ok(base);
  const pairOf = (over) => {
    const e = bankOf([golden(over)]).getQuestion("q-t7-golden-0001");
    assert.ok(e);
    return [e.questionRevision, e.contentMac];
  };
  const same = [base.questionRevision, base.contentMac];

  // Not part of either value: objective, sources, explanations, any extra field.
  assert.deepEqual(pairOf({ objective: "domain-1/other" }), same);
  assert.deepEqual(pairOf({ sources: [{ title: "T", url: "https://example.test/x", excerpt: "e" }] }), same);
  assert.deepEqual(pairOf({ objectiveTitle: "Renamed", extra_field: { nested: [1, 2] } }), same);
  const reexplained = golden();
  for (const o of reexplained.options) o.explanation = `Reworded: ${o.explanation}`;
  assert.deepEqual(pairOf({ options: reexplained.options }), same);

  // The order of the options in the file is not part of either value.
  const ordered = golden();
  ordered.options.sort((a, b) => (a.id < b.id ? -1 : 1));
  assert.deepEqual(pairOf({ options: ordered.options }), same);
  const reversed = golden();
  reversed.options.reverse();
  assert.deepEqual(pairOf({ options: reversed.options }), same);

  // Each field of the set changes the revision and the MAC.
  const retext = golden();
  retext.options[0].text = "Option D, reworded";
  const reid = golden();
  reid.options[0].id = "e";
  for (const over of [{ stem: `${GOLDEN_STEM} ` }, { options: retext.options }, { options: reid.options }]) {
    const [revision, mac] = pairOf(over);
    assert.notEqual(revision, base.questionRevision);
    assert.notEqual(mac, base.contentMac);
  }
});

test("T7 bank: id, course and domain are in both values", () => {
  const base = bankOf(BUNDLE()).getQuestion("q-t7-golden-0001");
  assert.ok(base);
  // course-one lists domain-1 and domain-2; course-two lists domain-1 only.
  const other = {
    id: bankOf([golden({ id: "q-t7-golden-0002" })]).getQuestion("q-t7-golden-0002"),
    domain: bankOf([golden({ domain: "domain-2" })]).getQuestion("q-t7-golden-0001"),
    course: bankOf([golden({ course_id: "course-two" })]).getQuestion("q-t7-golden-0001"),
  };
  for (const [what, entry] of Object.entries(other)) {
    assert.ok(entry, what);
    assert.notEqual(entry.questionRevision, base.questionRevision, `revision ignores ${what}`);
    assert.notEqual(entry.contentMac, base.contentMac, `MAC ignores ${what}`);
  }
});

test("T7 bank: a key-only change moves the MAC and the bank version, never the public revision", () => {
  const prev = bankOf(BUNDLE());
  const swapped = golden();
  swapped.options.find((o) => o.id === "c").correct = false;
  swapped.options.find((o) => o.id === "a").correct = true;
  const next = bankOf([swapped, ...structuredClone(FIXTURE_BUNDLE)]);

  const a = prev.getQuestion("q-t7-golden-0001");
  const b = next.getQuestion("q-t7-golden-0001");
  assert.ok(a && b);
  assert.equal(b.questionRevision, a.questionRevision);
  assert.notEqual(b.contentMac, a.contentMac);
  assert.notEqual(next.bankVersion, prev.bankVersion);

  // The stored pair of the old bundle no longer matches; the other questions still do.
  assert.equal(next.isUnchanged(a.id, a.questionRevision, a.contentMac), false);
  assert.equal(next.isUnchanged(b.id, b.questionRevision, b.contentMac), true);
  const untouched = prev.getQuestion("q-fixture0000001");
  assert.ok(untouched);
  assert.equal(next.isUnchanged(untouched.id, untouched.questionRevision, untouched.contentMac), true);
});

test("T7 bank: revised, removed and restored content; two bundles alternating", () => {
  const original = bankOf(BUNDLE());
  const stored = original.getQuestion("q-t7-golden-0001");
  assert.ok(stored);
  const pair = [stored.questionRevision, stored.contentMac];

  const revised = bankOf([golden({ stem: "A reworded stem" }), ...structuredClone(FIXTURE_BUNDLE)]);
  assert.equal(revised.isUnchanged("q-t7-golden-0001", pair[0], pair[1]), false);
  const removed = bankOf(structuredClone(FIXTURE_BUNDLE));
  assert.equal(removed.getQuestion("q-t7-golden-0001"), undefined);
  assert.equal(removed.isUnchanged("q-t7-golden-0001", pair[0], pair[1]), false);

  // Alternating back: the same bytes give the same pair and the same version.
  const restored = bankOf(BUNDLE());
  assert.equal(restored.isUnchanged("q-t7-golden-0001", pair[0], pair[1]), true);
  assert.equal(restored.bankVersion, original.bankVersion);
  assert.notEqual(revised.bankVersion, original.bankVersion);
  assert.notEqual(removed.bankVersion, original.bankVersion);
});

test("T7 bank: isUnchanged needs an eligible question and BOTH values to match", () => {
  const bank = bankOf(BUNDLE());
  const e = bank.getQuestion("q-t7-golden-0001");
  const f = bank.getQuestion("q-fixture0000002");
  assert.ok(e && f);
  assert.equal(bank.isUnchanged(e.id, e.questionRevision, e.contentMac), true);
  assert.equal(
    bank.isUnchanged(e.id, f.questionRevision, e.contentMac),
    false,
    "revision of another question",
  );
  assert.equal(bank.isUnchanged(e.id, e.questionRevision, f.contentMac), false, "MAC of another question");
  assert.equal(bank.isUnchanged(e.id, "0".repeat(64), e.contentMac), false);
  assert.equal(bank.isUnchanged(e.id, e.questionRevision, "0".repeat(64)), false);
  assert.equal(bank.isUnchanged(e.id, e.questionRevision, e.contentMac.slice(0, 32)), false, "short MAC");
  assert.equal(bank.isUnchanged(e.id, e.questionRevision, `${e.contentMac}0`), false, "long MAC");
  assert.equal(bank.isUnchanged(e.id, e.questionRevision, "\u00e9".repeat(32)), false, "non-ASCII, 64 bytes");
  assert.equal(
    bank.isUnchanged(e.id, e.questionRevision, "\u00e9".repeat(64)),
    false,
    "64 characters, 128 bytes",
  );
  assert.equal(bank.isUnchanged(e.id, e.questionRevision, /** @type {any} */ (null)), false);
  assert.equal(bank.isUnchanged(e.id, /** @type {any} */ (undefined), e.contentMac), false);
  assert.equal(bank.isUnchanged("q-not-in-the-bank", e.questionRevision, e.contentMac), false);
});

test("T7 bank: isUnchanged compares the whole of both values, exactly (no prefix, no case folding)", () => {
  const bank = bankOf(BUNDLE());
  const e = bank.getQuestion("q-t7-golden-0001");
  assert.ok(e);
  // One hex digit changed, at every position of the 64: a compare that looks at
  // a part of the value, or at a part of each byte, passes one of these.
  const withDigitChanged = (hex, at) =>
    hex.slice(0, at) + ((Number.parseInt(hex[at], 16) + 1) % 16).toString(16) + hex.slice(at + 1);
  for (let at = 0; at < 64; at += 1) {
    assert.equal(
      bank.isUnchanged(e.id, e.questionRevision, withDigitChanged(e.contentMac, at)),
      false,
      `MAC digit ${at}`,
    );
    assert.equal(
      bank.isUnchanged(e.id, withDigitChanged(e.questionRevision, at), e.contentMac),
      false,
      `revision digit ${at}`,
    );
  }
  // Both are lower-case hex; the upper-case spelling of the same digits is a different string.
  const upperMac = e.contentMac.toUpperCase();
  const upperRevision = e.questionRevision.toUpperCase();
  assert.notEqual(upperMac, e.contentMac, "the golden MAC has a letter digit");
  assert.notEqual(upperRevision, e.questionRevision, "the golden revision has a letter digit");
  assert.equal(bank.isUnchanged(e.id, e.questionRevision, upperMac), false, "upper-case MAC");
  assert.equal(bank.isUnchanged(e.id, upperRevision, e.contentMac), false, "upper-case revision");
  // A prefix, and a value with the real one inside it, are not the real one.
  assert.equal(bank.isUnchanged(e.id, e.questionRevision.slice(0, 32), e.contentMac), false);
  assert.equal(bank.isUnchanged(e.id, `${e.questionRevision}0`, e.contentMac), false);
  assert.equal(bank.isUnchanged(e.id, ` ${e.questionRevision}`, e.contentMac), false);
  assert.equal(bank.isUnchanged(e.id, e.questionRevision, ` ${e.contentMac}`), false);
  // A stored value of 64 characters whose first character is one that Latin-1 would fold onto the real digit
  // (U+0100 + the digit): it is 65 bytes in UTF-8 and 64 in Latin-1, so a compare that reads the stored
  // string as Latin-1 takes it for the real MAC.
  const folded = String.fromCharCode(0x100 + e.contentMac.charCodeAt(0)) + e.contentMac.slice(1);
  assert.equal(folded.length, 64);
  assert.equal(bank.isUnchanged(e.id, e.questionRevision, folded), false, "a Latin-1 look-alike of the MAC");
  // And the unchanged pair, last, so the cases above cannot all be passing for a reason that also fails this.
  assert.equal(bank.isUnchanged(e.id, e.questionRevision, e.contentMac), true);
});

test("T7 bank: the revision does not depend on the secret, the MAC does (rotation makes open items unavailable)", () => {
  const first = bankOf(BUNDLE());
  const rotated = bankOf(BUNDLE(), `${SECRET}-rotated`);
  const a = first.getQuestion("q-t7-golden-0001");
  const b = rotated.getQuestion("q-t7-golden-0001");
  assert.ok(a && b);
  assert.equal(b.questionRevision, a.questionRevision);
  assert.notEqual(b.contentMac, a.contentMac);
  assert.equal(rotated.isUnchanged(a.id, a.questionRevision, a.contentMac), false);
  // The bank version is the bundle's, so a rotation leaves it alone.
  assert.equal(rotated.bankVersion, first.bankVersion);
});

test("T7 bank: bankVersion is the manifest SHA-256 of the eligible bundle file", () => {
  const dir = fixtureDir({ bundle: BUNDLE() });
  const bank = loadQuestionBank({ dir, secret: SECRET });
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const fileHash = createHash("sha256")
    .update(readFileSync(join(dir, "eligible-bundle.json")))
    .digest("hex");
  assert.equal(bank.bankVersion, fileHash);
  assert.equal(bank.bankVersion, manifest.files["eligible-bundle.json"].sha256);
  assert.match(bank.bankVersion, /^[0-9a-f]{64}$/);
  assert.notEqual(bank.bankVersion, manifest.files["course-catalog.json"].sha256);
});

test("T7 bank: the canonical form is sorted keys, no whitespace, raw UTF-8, arrays in order", () => {
  assert.equal(
    canonicalJson({ b: 1, a: [3, { d: null, c: true }, "x"] }),
    '{"a":[3,{"c":true,"d":null},"x"],"b":1}',
  );
  assert.equal(canonicalJson({ b: 1, a: 2 }), canonicalJson({ a: 2, b: 1 }));
  assert.equal(canonicalJson("caf\u00e9 \u{1D49C}"), '"caf\u00e9 \u{1D49C}"');
  assert.equal(canonicalJson('a"b\\c\n\t'), String.raw`"a\"b\\c\n\t"`);
  assert.equal(canonicalJson([]), "[]");
  assert.equal(canonicalJson({}), "{}");
  // A key is escaped like a string value: quote, backslash and control characters.
  assert.equal(canonicalJson({ 'a"b': 1, "c\\d": 2, "e\nf": 3 }), String.raw`{"a\"b":1,"c\\d":2,"e\nf":3}`);
  assert.equal(canonicalJson({ Z: 1, a: 2, _: 3, B: 4 }), '{"B":4,"Z":1,"_":3,"a":2}', "code unit order");
  assert.equal(canonicalJson(JSON.parse(PUBLIC_JSON)), PUBLIC_JSON);
  assert.equal(canonicalJson(JSON.parse(KEYED_JSON)), KEYED_JSON);
});

test("T7 bank: a value JSON cannot carry is refused, never dropped", () => {
  for (const bad of [
    { a: undefined },
    undefined,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    () => 1,
    new Date(0),
    new Map(),
    1n,
    Symbol("s"),
  ]) {
    assert.throws(() => canonicalJson(bad), TypeError, String(typeof bad));
  }
  assert.throws(() => canonicalJson([1, undefined]), TypeError);
});

test("T7 bank: what JSON.stringify would skip is refused too: holes, symbol keys, hidden properties", () => {
  // Each of these would hash like a smaller or different payload if it were skipped.
  assert.equal(canonicalJson({ a: 1 }), '{"a":1}');
  /** An array of the given values with the slot at `index` emptied (a hole, not undefined). */
  const withHole = (values, index) => {
    const array = [...values];
    delete array[index];
    return array;
  };
  assert.equal(JSON.stringify(withHole([1, 9, 2], 1)), "[1,null,2]", "JSON itself has no hole");

  assert.throws(() => canonicalJson(withHole([1, 9, 2], 1)), TypeError, "hole in the middle");
  assert.throws(() => canonicalJson(withHole([9, 1], 0)), TypeError, "hole at the start");
  assert.throws(() => canonicalJson(withHole([1, 9], 1)), TypeError, "hole at the end");
  assert.throws(() => canonicalJson(new Array(3)), TypeError, "empty slots");
  assert.throws(() => canonicalJson({ a: withHole([1, 9, 2], 1) }), TypeError, "hole inside an object");

  assert.throws(() => canonicalJson({ a: 1, [Symbol("k")]: 2 }), TypeError, "symbol key");
  assert.throws(() => canonicalJson({ a: { [Symbol("k")]: 2 } }), TypeError, "nested symbol key");
  const hidden = { a: 1 };
  Object.defineProperty(hidden, "b", { value: 2, enumerable: false });
  assert.throws(() => canonicalJson(hidden), TypeError, "non-enumerable property");

  const named = [1, 2];
  /** @type {any} */ (named).label = "x";
  assert.throws(() => canonicalJson(named), TypeError, "named property on an array");
  const hiddenNamed = [1, 2];
  Object.defineProperty(hiddenNamed, "label", { value: "x", enumerable: false });
  assert.throws(() => canonicalJson(hiddenNamed), TypeError, "non-enumerable named property on an array");
  const symbolic = [1, 2];
  /** @type {any} */ (symbolic)[Symbol("k")] = "x";
  assert.throws(() => canonicalJson(symbolic), TypeError, "symbol key on an array");
  // A hole and a hidden named property together keep the number of own keys right.
  const both = withHole([1, 9, 3], 1);
  Object.defineProperty(both, "label", { value: "x", enumerable: false });
  assert.throws(() => canonicalJson(both), TypeError, "hole plus hidden property");
});

// ------------------------------------------------------- T8: bank part

test("T8 bank: the course catalogue lists courses and domains, with or without eligible questions", () => {
  const bank = bankOf(BUNDLE());
  assert.deepEqual(bank.getCourse("course-one"), {
    id: "course-one",
    title: "Course One",
    domains: [
      { id: "domain-1", title: "First" },
      { id: "domain-2", title: "Second" },
    ],
  });
  assert.deepEqual(bank.getCourse("course-two"), {
    id: "course-two",
    title: "Course Two",
    domains: [{ id: "domain-1", title: "Only" }],
  });
  for (const unlisted of ["nope", "", "__proto__", "constructor", "COURSE-ONE"]) {
    assert.equal(bank.getCourse(unlisted), undefined, unlisted);
  }
});

test("T8 bank: the domain filter is honoured; listed-but-empty is [], unlisted is undefined", () => {
  const bank = bankOf(BUNDLE());
  const ids = (list) => list?.map((e) => e.id);
  assert.deepEqual(ids(bank.listQuestions("course-one")), [
    "q-t7-golden-0001",
    "q-fixture0000001",
    "q-fixture0000002",
    "q-fixture0000003",
  ]);
  assert.deepEqual(ids(bank.listQuestions("course-one", null)), ids(bank.listQuestions("course-one")));
  assert.deepEqual(ids(bank.listQuestions("course-one", "domain-1")), [
    "q-t7-golden-0001",
    "q-fixture0000001",
    "q-fixture0000002",
  ]);
  assert.deepEqual(ids(bank.listQuestions("course-one", "domain-2")), ["q-fixture0000003"]);

  // Listed, nothing eligible: an empty list, which a caller must tell from "not listed".
  assert.deepEqual(bank.listQuestions("course-two"), []);
  assert.deepEqual(bank.listQuestions("course-two", "domain-1"), []);
  // Not listed: undefined, for a course, for a domain, and for the domain of another course.
  assert.equal(bank.listQuestions("nope"), undefined);
  assert.equal(bank.listQuestions("nope", "domain-1"), undefined);
  assert.equal(bank.listQuestions("course-one", "domain-9"), undefined);
  assert.equal(bank.listQuestions("course-two", "domain-2"), undefined);
  assert.equal(bank.listQuestions("course-one", ""), undefined);
  assert.equal(bank.listQuestions("__proto__"), undefined);
  assert.equal(bank.listQuestions("course-one", "__proto__"), undefined);

  // Every entry sits where its own course and domain say.
  for (const e of bank.listQuestions("course-one", "domain-1") ?? []) {
    assert.equal(e.courseId, "course-one");
    assert.equal(e.domain, "domain-1");
  }
});

test("T8 bank: only the questions of the eligible bundle exist; any other id is absent", () => {
  const bank = bankOf(BUNDLE());
  assert.ok(bank.getQuestion("q-fixture0000001"));
  for (const id of ["q-draft00000001", "q-retired0000001", "", "__proto__", "constructor", "toString"]) {
    assert.equal(bank.getQuestion(id), undefined, id);
  }
});

/** A content directory run through the real builder, read back as the server copy. */
function buildServerCopy({ questions, sources, courses }) {
  const dir = mkdtempSync(join(tmpdir(), "academy-bank-build-"));
  scratch.push(dir);
  for (const sub of ["questions", "sources", "courses", "reviews"])
    mkdirSync(join(dir, sub), { recursive: true });
  for (const c of courses) writeFileSync(join(dir, "courses", `${c.id}.yaml`), JSON.stringify(c));
  for (const s of sources) writeFileSync(join(dir, "sources", `${s.id}.yaml`), JSON.stringify(s));
  for (const q of questions) writeFileSync(join(dir, "questions", `${q.id}.yaml`), JSON.stringify(q));
  const out = join(dir, "out");
  execFileSync(process.execPath, [join(ROOT, "scripts", "build-content-bundle.mjs")], {
    env: {
      ...process.env,
      ACADEMY_CONTENT_DIR: dir,
      ACADEMY_REVIEW_DIR: join(dir, "reviews"),
      ACADEMY_BUNDLE_OUT: join(out, "content-bundle.json"),
      ACADEMY_CATALOG_OUT: join(out, "course-catalog.json"),
      ACADEMY_SERVER_GENERATED_DIR: join(out, "server-generated"),
    },
    stdio: "ignore",
  });
  return join(out, "server-generated");
}

test("T8 bank: no non-published question is selectable, through the real builder", () => {
  const HASH = "a".repeat(64);
  const course = {
    schema_version: 1,
    id: "agentic-ai-builder",
    prepares_for: "Some Vendor Certification",
    title: "Agentic AI Builder",
    description: "Course description mentioning Some Vendor.",
    mock: { question_count: 30, time_limit_minutes: 60, disclose_bank_size: true },
    domains: [
      {
        id: "domain-1",
        title: "One",
        weight: 50,
        mock_questions: 15,
        objectives: [{ id: "alpha", title: "Alpha" }],
      },
      {
        id: "domain-2",
        title: "Two",
        weight: 50,
        mock_questions: 15,
        objectives: [{ id: "alpha", title: "Alpha" }],
      },
    ],
  };
  const source = (id, status) => ({
    schema_version: 1,
    id,
    url: "https://docs.nebius.com/x",
    title: id,
    retrieved_at: "2026-08-06T10:00:00Z",
    sha256: HASH,
    status,
    snapshot: { bucket: "academy-source-snapshots", key: HASH },
    objectives: ["domain-1/alpha"],
  });
  const question = (id, status, domain = "domain-1", sourceId = "src-current") => ({
    schema_version: 1,
    id,
    course_id: "agentic-ai-builder",
    status,
    domain,
    objective: `${domain}/alpha`,
    stem: `Stem for ${id}`,
    options: [
      { id: "a", text: "An API key", correct: true, explanation: "Keys are issued per project." },
      { id: "b", text: "Two", correct: false, explanation: "No, that is not it." },
      { id: "c", text: "Three", correct: false, explanation: "No, that is not it." },
      { id: "d", text: "Four", correct: false, explanation: "No, that is not it." },
    ],
    evidence: [{ source_id: sourceId, source_sha256: HASH, excerpt: "authenticate using an API key" }],
    authored: { by: "agent:claude", at: "2026-08-06T00:00:00Z" },
    reviewed: { by: "mashkovd", at: "2026-08-06T11:00:00Z" },
  });
  const dir = buildServerCopy({
    courses: [course],
    sources: [source("src-current", "current"), source("src-drifted", "drifted")],
    questions: [
      question("q-publishe0001", "published"),
      question("q-publishe0002", "published", "domain-2"),
      question("q-draft0001000", "draft"),
      question("q-needsrevi001", "needs_review"),
      question("q-reviewrea001", "review_ready"),
      question("q-retired00010", "retired"),
      question("q-drifted00010", "published", "domain-1", "src-drifted"),
    ],
  });
  const bank = loadQuestionBank({ dir, secret: SECRET });
  const ids = (list) => list?.map((e) => e.id).sort();
  assert.deepEqual(ids(bank.listQuestions("agentic-ai-builder")), ["q-publishe0001", "q-publishe0002"]);
  assert.deepEqual(ids(bank.listQuestions("agentic-ai-builder", "domain-1")), ["q-publishe0001"]);
  assert.deepEqual(ids(bank.listQuestions("agentic-ai-builder", "domain-2")), ["q-publishe0002"]);
  for (const withheld of [
    "q-draft0001000",
    "q-needsrevi001",
    "q-reviewrea001",
    "q-retired00010",
    "q-drifted00010",
  ]) {
    assert.equal(bank.getQuestion(withheld), undefined, withheld);
  }
  assert.equal(bank.getCourse("agentic-ai-builder")?.domains.length, 2);
});

test("T8 bank: loads what the real builder writes for the real content", () => {
  const dir = mkdtempSync(join(tmpdir(), "academy-bank-real-"));
  scratch.push(dir);
  execFileSync(process.execPath, [join(ROOT, "scripts", "build-content-bundle.mjs")], {
    env: {
      ...process.env,
      ACADEMY_BUNDLE_OUT: join(dir, "web", "content-bundle.json"),
      ACADEMY_CATALOG_OUT: join(dir, "web", "course-catalog.json"),
      ACADEMY_SERVER_GENERATED_DIR: join(dir, "generated"),
    },
    stdio: "ignore",
  });
  const generated = join(dir, "generated");
  const bank = loadQuestionBank({ dir: generated, secret: SECRET });
  const bundle = JSON.parse(readFileSync(join(generated, "eligible-bundle.json"), "utf8"));
  const catalog = JSON.parse(readFileSync(join(generated, "course-catalog.json"), "utf8"));
  assert.ok(bundle.length > 0);
  let total = 0;
  for (const course of catalog) {
    const listed = bank.listQuestions(course.id);
    assert.ok(listed, course.id);
    total += listed.length;
    assert.equal(listed.length, course.publishedQuestionCount);
    for (const d of course.mock.domains) {
      assert.equal(bank.getCourse(course.id)?.domains.find((x) => x.id === d.id)?.title, d.title);
    }
  }
  assert.equal(total, bundle.length);
  for (const q of bundle) {
    const e = bank.getQuestion(q.id);
    assert.ok(e, q.id);
    assert.match(e.questionRevision, /^[0-9a-f]{64}$/);
    assert.match(e.contentMac, /^[0-9a-f]{64}$/);
  }
});

test("T8 bank: entries, lists and courses are frozen", () => {
  const bank = bankOf(BUNDLE());
  const entry = bank.getQuestion("q-t7-golden-0001");
  const list = /** @type {any} */ (bank.listQuestions("course-one"));
  const byDomain = /** @type {any} */ (bank.listQuestions("course-one", "domain-1"));
  assert.ok(entry && list);
  assert.throws(() => {
    /** @type {any} */ (entry).contentMac = "x";
  }, TypeError);
  assert.throws(() => {
    entry.question.options[0].correct = true;
  }, TypeError);
  assert.throws(() => {
    entry.question.stem = "x";
  }, TypeError);
  assert.throws(() => list.push(entry), TypeError);
  assert.throws(() => byDomain.push(entry), TypeError);
  const course = /** @type {any} */ (bank.getCourse("course-one"));
  assert.throws(() => {
    course.title = "x";
  }, TypeError);
  assert.throws(() => {
    course.domains = [];
  }, TypeError);
  assert.throws(() => course.domains.push({ id: "x", title: "x" }), TypeError);
  assert.throws(() => {
    course.domains[0].title = "x";
  }, TypeError);
  assert.throws(() => {
    /** @type {any} */ (bank).bankVersion = "x";
  }, TypeError);
});

// ---------------------------------------- fail closed: the manifest check

test("fails closed on every manifest failure the catalogue also refuses", () => {
  const load = (dir) => () => loadQuestionBank({ dir, secret: SECRET });

  const missing = fixtureDir({ bundle: BUNDLE() });
  unlinkSync(join(missing, "eligible-bundle.json"));
  assert.throws(load(missing), /^Error: academy question bank: cannot read eligible-bundle\.json/);

  const noCatalogue = fixtureDir({ bundle: BUNDLE() });
  unlinkSync(join(noCatalogue, "course-catalog.json"));
  assert.throws(load(noCatalogue), /academy question bank: cannot read course-catalog\.json/);

  assert.throws(
    load(join(tmpdir(), "academy-bank-no-such-dir")),
    /academy question bank: cannot read manifest\.json/,
  );

  assert.throws(
    load(
      fixtureDir({
        bundle: BUNDLE(),
        mutate: (files) => {
          files["eligible-bundle.json"] += " ";
        },
      }),
    ),
    /academy question bank: eligible-bundle\.json does not match its manifest hash/,
  );
  assert.throws(
    load(
      fixtureDir({
        bundle: BUNDLE(),
        mutate: (files) => {
          files["course-catalog.json"] += " ";
        },
      }),
    ),
    /academy question bank: course-catalog\.json does not match its manifest hash/,
  );
  assert.throws(
    load(
      fixtureDir({
        bundle: BUNDLE(),
        mutate: (_files, manifest) => {
          manifest.files["eligible-bundle.json"].bytes += 1;
        },
      }),
    ),
    /academy question bank: eligible-bundle\.json does not match its manifest size/,
  );
  assert.throws(
    load(
      fixtureDir({
        bundle: BUNDLE(),
        mutate: (_files, manifest) => {
          delete manifest.files["eligible-bundle.json"];
        },
      }),
    ),
    /academy question bank: manifest does not list eligible-bundle\.json/,
  );
  assert.throws(
    load(
      fixtureDir({
        bundle: BUNDLE(),
        mutate: (_files, manifest) => {
          manifest.schema_version = 2;
        },
      }),
    ),
    /academy question bank: manifest has an unsupported shape/,
  );
  assert.throws(
    load(
      fixtureDir({
        bundle: BUNDLE(),
        mutate: (_files, manifest) => {
          manifest.counts.questions += 1;
        },
      }),
    ),
    /academy question bank: manifest counts do not match the artefacts/,
  );

  const corrupt = fixtureDir({ bundle: BUNDLE() });
  writeFileSync(join(corrupt, "manifest.json"), "{not json");
  assert.throws(load(corrupt), /academy question bank: manifest\.json is not valid JSON/);

  const notArrays = fixtureDir({
    bundle: BUNDLE(),
    mutate: (files, manifest) => {
      files["eligible-bundle.json"] = "{}\n";
      manifest.files["eligible-bundle.json"] = {
        sha256: sha256(files["eligible-bundle.json"]),
        bytes: Buffer.byteLength(files["eligible-bundle.json"]),
      };
    },
  });
  assert.throws(load(notArrays), /academy question bank: bundle and catalogue must be arrays/);
});

test("the shared check keeps each caller's own message prefix", () => {
  const dir = fixtureDir({
    bundle: BUNDLE(),
    mutate: (files) => {
      files["eligible-bundle.json"] += " ";
    },
  });
  assert.throws(
    () => loadAcademyCatalog(dir),
    /^Error: academy catalog: eligible-bundle\.json does not match/,
  );
  assert.throws(
    () => loadQuestionBank({ dir, secret: SECRET }),
    /^Error: academy question bank: eligible-bundle\.json does not match/,
  );
});

// Both callers run the one shared check, so each case below is asserted for the
// bank and for the catalogue: a change to the check cannot move one and not the other.
const refusedBy = (dir, pattern) => {
  assert.throws(() => loadQuestionBank({ dir, secret: SECRET }), pattern);
  assert.throws(() => loadAcademyCatalog(dir), pattern);
};
const both = (tail) => new RegExp(`^Error: academy (?:question bank|catalog): ${tail}`);

test("the manifest counts of questions AND of courses are checked, and a missing count is refused", () => {
  const clean = fixtureDir();
  assert.ok(loadAcademyCatalog(clean));
  assert.ok(loadQuestionBank({ dir: clean, secret: SECRET }));

  for (const field of ["questions", "courses"]) {
    for (const delta of [1, -1]) {
      const dir = fixtureDir({
        mutate: (_files, manifest) => {
          manifest.counts[field] += delta;
        },
      });
      refusedBy(dir, both("manifest counts do not match the artefacts"));
    }
    const dropped = fixtureDir({
      mutate: (_files, manifest) => {
        delete manifest.counts[field];
      },
    });
    refusedBy(dropped, both("manifest counts do not match the artefacts"));
  }
  const noCounts = fixtureDir({
    mutate: (_files, manifest) => {
      delete manifest.counts;
    },
  });
  refusedBy(noCounts, both("manifest counts do not match the artefacts"));
});

test("a manifest hash is compared as the exact lower-case string the builder writes", () => {
  for (const name of ["eligible-bundle.json", "course-catalog.json"]) {
    const dir = fixtureDir({
      mutate: (_files, manifest) => {
        const listed = manifest.files[name].sha256;
        assert.notEqual(listed.toUpperCase(), listed, "the hash has a letter digit");
        manifest.files[name].sha256 = listed.toUpperCase();
      },
    });
    refusedBy(dir, both(`${name.replace(".", "\\.")} does not match its manifest hash`));
  }
});

test("a manifest hash is compared in full: one digit changed at any position is refused", () => {
  for (const name of ["eligible-bundle.json", "course-catalog.json"]) {
    for (const at of [0, 1, 31, 32, 62, 63]) {
      const dir = fixtureDir({
        mutate: (_files, manifest) => {
          const listed = manifest.files[name].sha256;
          const digit = (Number.parseInt(listed[at], 16) + 1) % 16;
          manifest.files[name].sha256 = listed.slice(0, at) + digit.toString(16) + listed.slice(at + 1);
        },
      });
      refusedBy(dir, both(`${name.replace(".", "\\.")} does not match its manifest hash`));
    }
  }
});

test("the catalogue reports its own per-item errors before the manifest counts, and the counts before the course list", () => {
  // A bundle item without an id AND a wrong count: the item is what is reported,
  // which is the order loadAcademyCatalog had before the check was shared.
  const noId = fixtureDir({
    bundle: [{ ...structuredClone(FIXTURE_BUNDLE[0]), id: "" }],
    mutate: (_files, manifest) => {
      manifest.counts.questions += 1;
    },
  });
  assert.throws(() => loadAcademyCatalog(noId), /^Error: academy catalog: bundle item without an id$/);

  // A wrong count AND a malformed course: the count is what is reported.
  const badCourse = fixtureDir({
    catalog: [{ ...structuredClone(FIXTURE_CATALOG[0]), id: "Not A Slug" }],
    mutate: (_files, manifest) => {
      manifest.counts.questions += 1;
    },
  });
  assert.throws(
    () => loadAcademyCatalog(badCourse),
    /^Error: academy catalog: manifest counts do not match the artefacts$/,
  );
});

// ------------------------------------- fail closed: what the bank itself needs

test("fails closed on a question the bank cannot grade or revise", () => {
  const load = (bundle) => () => bankOf(bundle);
  const withOptions = (options) => [golden({ options })];
  const opt = (id, correct, text = `Option ${id}`) => ({ id, text, correct });

  assert.throws(load([golden(), golden()]), /academy question bank: duplicate question id/);
  assert.throws(
    load(withOptions([opt("a", true), opt("b", true), opt("c", false)])),
    /exactly one correct option, has 2/,
  );
  assert.throws(load(withOptions([opt("a", false), opt("b", false)])), /exactly one correct option, has 0/);
  assert.throws(load(withOptions([opt("a", true), opt("a", false)])), /repeats option id a/);
  assert.throws(
    load(withOptions([opt("a", true), { id: "b", text: "B" }])),
    /option without a boolean correct/,
  );
  assert.throws(
    load(withOptions([opt("a", true), { ...opt("b", false), correct: "false" }])),
    /boolean correct/,
  );
  assert.throws(load(withOptions([opt("a", true), { ...opt("b", false), text: "" }])), /malformed option/);
  assert.throws(load(withOptions([opt("a", true), { ...opt("b", false), id: "" }])), /malformed option/);
  assert.throws(load(withOptions([opt("a", true), null])), /malformed option/);
  assert.throws(load(withOptions([])), /has no options/);
  assert.throws(load(withOptions(/** @type {any} */ ("abcd"))), /has no options/);
  for (const field of ["id", "course_id", "domain", "stem"]) {
    assert.throws(load([golden({ [field]: "" })]), new RegExp(`has no ${field}`), field);
    assert.throws(load([golden({ [field]: undefined })]), new RegExp(`has no ${field}`), field);
  }
  assert.throws(load(/** @type {any} */ ([null])), /bundle item 0 is not an object/);
  assert.throws(load(/** @type {any} */ (["q"])), /bundle item 0 is not an object/);
});

test("fails closed on a question outside the course catalogue", () => {
  assert.throws(
    () => bankOf([golden({ course_id: "ghost" })]),
    /academy question bank: eligible bundle names unknown course ghost/,
  );
  assert.throws(
    () => bankOf([golden({ domain: "domain-9" })]),
    /academy question bank: eligible bundle names a domain that course-one does not list/,
  );
  // domain-2 exists in course-one but not in course-two.
  assert.throws(
    () => bankOf([golden({ course_id: "course-two", domain: "domain-2" })]),
    /course-two does not list/,
  );
});

test("fails closed on a malformed course catalogue", () => {
  const load = (catalog) => () =>
    loadQuestionBank({ dir: fixtureDir({ bundle: [], catalog }), secret: SECRET });
  const course = (over = {}) => ({
    id: "course-one",
    title: "Course One",
    publishedQuestionCount: 0,
    available: false,
    mock: {
      questionCount: 1,
      timeLimitMinutes: 1,
      domains: [{ id: "domain-1", title: "First", weight: 100 }],
    },
    ...over,
  });
  assert.equal(load([course()])().getCourse("course-one")?.title, "Course One");
  assert.throws(load([course({ id: "Not A Slug" })]), /course without a valid id\/title/);
  assert.throws(load([course({ id: "-lead" })]), /course without a valid id\/title/);
  assert.throws(load([course({ title: "" })]), /course without a valid id\/title/);
  assert.throws(load([null]), /course without a valid id\/title/);
  assert.throws(load([course(), course()]), /duplicate course course-one/);
  assert.throws(load([course({ mock: {} })]), /course-one: missing mock domains/);
  assert.throws(load([course({ mock: undefined })]), /course-one: missing mock domains/);
  assert.throws(
    load([course({ mock: { domains: [{ id: "domain-1", title: "" }] } })]),
    /course-one: bad domain/,
  );
  assert.throws(
    load([
      course({
        mock: {
          domains: [
            { id: "domain-1", title: "A" },
            { id: "domain-1", title: "B" },
          ],
        },
      }),
    ]),
    /course-one: duplicate domain domain-1/,
  );
});

test("fails closed without a secret: absent, empty, or not a string", () => {
  const dir = fixtureDir({ bundle: BUNDLE() });
  withEnv({ BETTER_AUTH_SECRET: undefined }, () => {
    assert.throws(() => loadQuestionBank({ dir }), /academy question bank: no secret to derive/);
    assert.throws(() => loadQuestionBank({ dir, secret: "" }), /no secret to derive/);
    assert.throws(() => loadQuestionBank({ dir, secret: /** @type {any} */ (12345) }), /no secret to derive/);
    assert.throws(() => loadQuestionBank({ dir, secret: /** @type {any} */ (null) }), /no secret to derive/);
  });
  withEnv({ BETTER_AUTH_SECRET: "" }, () => {
    assert.throws(() => loadQuestionBank({ dir }), /no secret to derive/);
  });
});

test("defaults: BETTER_AUTH_SECRET and ACADEMY_MCP_GENERATED_DIR, like the catalogue", () => {
  const dir = fixtureDir({ bundle: BUNDLE() });
  const explicit = bankOf(BUNDLE()).getQuestion("q-t7-golden-0001");
  assert.ok(explicit);
  withEnv({ BETTER_AUTH_SECRET: SECRET, ACADEMY_MCP_GENERATED_DIR: dir }, () => {
    const bank = loadQuestionBank();
    assert.equal(bank.getQuestion("q-t7-golden-0001")?.contentMac, GOLDEN_MAC);
    assert.equal(bank.getQuestion("q-t7-golden-0001")?.contentMac, explicit.contentMac);
  });
  // An explicit secret wins over the environment.
  withEnv({ BETTER_AUTH_SECRET: "some-other-secret", ACADEMY_MCP_GENERATED_DIR: dir }, () => {
    assert.equal(
      loadQuestionBank({ secret: SECRET }).getQuestion("q-t7-golden-0001")?.contentMac,
      GOLDEN_MAC,
    );
    assert.notEqual(loadQuestionBank().getQuestion("q-t7-golden-0001")?.contentMac, GOLDEN_MAC);
  });
});
