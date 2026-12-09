import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";

// Issue #711, A8a task 2: the document of view 2.0.0 (practice plus the mock screens) is pinned by digest, held to
// its size budget (A8-D5) and scanned for external references, and view 1.0.0 is byte-identical to what A5 pinned.
// No database and no server: the file is read from disk. The behaviour of the view is tested in
// client/src/__tests__/mockSessionWidget.test.ts and e2e/session-app-mock.spec.mjs.
const read = (/** @type {string} */ name) =>
  readFileSync(new URL(`./session-app/${name}`, import.meta.url), "utf8");
const V1 = read("session-widget.html");
const V2 = read("session-widget-2.0.0.html");
const sha = (/** @type {string} */ text) => createHash("sha256").update(text).digest("hex");

/**
 * A changed byte of a published view is a new version of the URI, never a new digest here. One exception, A8a task 5
 * (issue #711): 2.0.0 has never been registered or served outside tests/ (T1), so no host can hold it, and its follow-up
 * bytes were re-pinned in place under the same URI. From its registration on, any change is a new version.
 */
const PINNED_V1 = "a3163b8356c4d13345a91a6e3818a0e56c8b0884fa39bf3a48c90133bf7f484c";
const PINNED_V2 = "461670da80b5fb73029fad794b6beaa17798c39df523e4b3f21d8c2a66a998ee";
const BUDGET_V2 = { raw: 65_536, gzip: 16_384 };

/** The same scan as tests/session-app-harness.test.mjs (that file needs a database, this one must not). */
function staticFindings(/** @type {string} */ html) {
  const forbidden = [
    /<script[^>]+src=/i,
    /<link\b/i,
    /<img\b|<iframe\b|<object\b|<embed\b|<form\b|<a\b[^>]*href/i,
    /<base\b|<meta\b[^>]*refresh|<video\b|<audio\b|<source\b|<track\b/i,
    /\b(src|href|action|formaction|poster|data)\s*=\s*["']?\/\//i,
    /new\s+Image\b|createElement\(\s*["'`](img|iframe|script|link|object|embed|video|audio|source|form|base|meta)["'`]/,
    /@import|url\(/,
    /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|import\s*\(/,
    /localStorage|sessionStorage|indexedDB|document\.cookie|caches\b/,
    /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function/,
    /ui\/message|ui\/update-model-context/,
  ];
  const found = forbidden.filter((pattern) => pattern.test(html)).map(String);
  const urls = [...new Set(html.match(/https?:\/\/[^\s"'`)<]*/g) ?? [])];
  for (const url of urls) if (url !== "https://academy.mctl.ai/") found.push(`url ${url}`);
  return found;
}

describe("view 1.0.0 is untouched", () => {
  test("its bytes still hash to the digest A5 pinned", () => {
    assert.equal(sha(V1), PINNED_V1);
  });
});

describe("view 2.0.0 (T10)", () => {
  test("stays within the size budget and is pinned by digest", () => {
    const raw = Buffer.byteLength(V2);
    const gz = gzipSync(V2, { level: 9 }).length;
    assert.ok(raw <= BUDGET_V2.raw, `raw ${raw} B, budget ${BUDGET_V2.raw}`);
    assert.ok(gz <= BUDGET_V2.gzip, `gzip ${gz} B, budget ${BUDGET_V2.gzip}`);
    assert.equal(sha(V2), PINNED_V2);
  });

  test("the pin and the budget can fail: one added byte moves the digest, a padded file leaves the budget", () => {
    assert.notEqual(sha(`${V2} `), PINNED_V2);
    assert.ok(Buffer.byteLength(V2 + " ".repeat(BUDGET_V2.raw)) > BUDGET_V2.raw);
    // Incompressible padding is what moves the gzip size.
    const noise = Array.from({ length: 20_000 }, (_, n) => ((n * 2654435761) >>> 0).toString(36)).join("");
    assert.ok(gzipSync(V2 + noise, { level: 9 }).length > BUDGET_V2.gzip);
  });

  test("is one self-contained file: no external reference, no network, no storage, no innerHTML", () => {
    assert.match(V2, /^<!doctype html>/);
    assert.deepEqual(staticFindings(V2), []);
    assert.equal((V2.match(/<script>/gi) ?? []).length, 1);
  });

  test("the scan can fail on this document: a fetch, a store, a markup setter or a resource each trip it", () => {
    for (const bad of [
      "fetch('x')",
      "el.innerHTML = 'x'",
      "localStorage.a",
      "<link rel=stylesheet>",
      "https://evil.test/",
      '<img src="//evil.test/a.png">',
      "new Image()",
      '<script src="x.js"></script>',
      'send("ui/message")',
    ]) {
      assert.notDeepEqual(staticFindings(`${V2}\n${bad}`), [], bad);
    }
  });

  test("announces its own version and title", () => {
    assert.match(V2, /version: "2\.0\.0"/);
    assert.match(V2, /MCTL Academy practice and mock exam/);
  });

  test("carries no question text and no Academy bank payload, and no tool outside the six it may call", () => {
    for (const marker of ["STEM", "EXPLAIN", "EXCERPT", "SRC-TITLE", 'correctOptionId":"']) {
      assert.ok(!V2.includes(`"${marker}`), marker);
    }
    const tools = new Set([...V2.matchAll(/["'`](academy_[a-z_]+)["'`]/g)].map((m) => m[1]));
    assert.deepEqual([...tools].sort(), [
      "academy_course",
      "academy_finish_session",
      "academy_get_session",
      "academy_session_results",
      "academy_start_session",
      "academy_submit_answer",
    ]);
  });
});

describe("the in-memory A7 stand-in is test-only and has no door to a database or a route", () => {
  const memory = read("mock-memory.mjs");
  test("it imports only the pure policy of the server, the error type and the test fixtures", () => {
    const specifiers = [...memory.matchAll(/^import[\s\S]*?from\s+"([^"]+)";/gm)].map((m) => m[1]);
    assert.deepEqual(specifiers.sort(), [
      "../../server/academy/mock-availability.mjs",
      "../../server/academy/session/errors.mjs",
      "../../server/academy/session/mock-policy.mjs",
      "../helpers/session-fixture.mjs",
    ]);
  });
  test("it can fail: a stand-in that imported the service or a pool would be named here", () => {
    assert.ok(!/session\/service\.mjs|from\s+"pg"|createPool|DATABASE_URL/.test(memory));
    assert.ok(/session\/service\.mjs|from\s+"pg"/.test(`${memory}\nimport pg from "pg";`));
  });
});
