import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import {
  SESSION_APP_HTML,
  SESSION_APP_SHA256,
  SESSION_APP_URI,
  SESSION_UI_META,
} from "../server/academy/session/session-widget.mjs";

// The practice view that /mcp/me serves (issue #746, view 1.9.0 since a start with no remaining questions offers Practice all again) is the document the harness and the browser suites test
// (tests/session-app/session-widget-1.9.0.html), byte for byte, and its digest is the one the conformance note records.
// A changed byte is a new URI and a new file, never a new digest here (hosts cache a view by URI).
const sha = (text) => createHash("sha256").update(text).digest("hex");

test("the served view is the tested view, byte for byte, at its pinned digest and budget", () => {
  const tested = readFileSync(new URL("./session-app/session-widget-1.9.0.html", import.meta.url), "utf8");
  assert.equal(SESSION_APP_HTML, tested);
  assert.equal(sha(SESSION_APP_HTML), SESSION_APP_SHA256);
  assert.equal(SESSION_APP_SHA256, "90bb222f825fe9e39c2a13dd0fcdcbb86e26f9df8b1aab206cade0fe8b4bb07b");
  assert.equal(SESSION_APP_URI, "ui://academy/session/1.9.0");
  assert.ok(Buffer.byteLength(SESSION_APP_HTML) <= 45_568);
  assert.ok(gzipSync(SESSION_APP_HTML, { level: 9 }).length <= 12_288);
});

test("the view reaches no origin: every CSP allowlist is empty", () => {
  assert.deepEqual(SESSION_UI_META.ui.csp, {
    connectDomains: [],
    resourceDomains: [],
    frameDomains: [],
    baseUriDomains: [],
  });
});
