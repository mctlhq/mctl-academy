import { test } from "node:test";
import assert from "node:assert/strict";
import {
  HTTPS_REDIRECT_ALLOWLIST,
  classifyRedirectUri,
  dbErrorSummary,
  specDigest,
  validateCreateSpec,
} from "../server/academy/oauth-client-policy.mjs";
import { MCP_AUTH_INVARIANTS } from "../server/academy/mcp-auth.mjs";

const RESOURCE = "http://localhost:8080/mcp/me";
const good = {
  clientId: "syn-loopback",
  name: "Synthetic loopback",
  redirectUris: ["http://127.0.0.1:33418/callback"],
  actor: "operator-1",
};
// Either variant of the result is read through its fields, so tests see it untyped.
/** @returns {any} */
const check = (over) => validateCreateSpec({ ...good, ...over }, { resource: RESOURCE });

test("T1 accepted redirect URIs", () => {
  for (const u of [
    "http://127.0.0.1:33418/callback",
    "http://[::1]:33418/callback",
    "http://localhost:33418/callback",
  ]) {
    assert.equal(classifyRedirectUri(u), "loopback", u);
  }
  assert.equal(classifyRedirectUri("https://claude.ai/api/mcp/auth_callback"), "https");
  assert.deepEqual([...HTTPS_REDIRECT_ALLOWLIST], ["https://claude.ai/api/mcp/auth_callback"]);
});

test("T1 refused redirect URIs each name a problem", () => {
  for (const u of [
    "http://127.0.0.1/callback",
    "http://127.0.0.1:0/callback",
    "https://127.0.0.1:1/x",
    "http://example.com:8080/cb",
    "https://claude.ai/api/mcp/auth_callback/",
    "https://claude.ai/api/mcp/auth_callback?x=1",
    "https://claude.ai/api/mcp/auth_callback#f",
    "http://u:p@127.0.0.1:3000/cb",
    "*",
    "HTTP://127.0.0.1:3000/cb",
    "http://127.0.0.1:3000/a/../cb",
    "http://127.0.0.1:3000/",
    "",
    "not a uri",
  ]) {
    const c = /** @type {any} */ (classifyRedirectUri(u));
    assert.equal(typeof c.problem, "string", `${u} must be refused`);
  }
});

test("T1 spec validation", () => {
  const ok = check({});
  assert.equal(ok.problem, undefined);
  assert.deepEqual(ok.row.scopes, MCP_AUTH_INVARIANTS.scopes);
  assert.equal(ok.row.tokenEndpointAuthMethod, MCP_AUTH_INVARIANTS.tokenEndpointAuthMethods[0]);
  assert.equal(ok.row.requirePKCE, true);
  assert.equal(ok.row.skipConsent, false);
  assert.equal(ok.row.clientSecret, null);
  assert.equal(ok.row.contacts, null);
  assert.equal(ok.row.applicationType, "native");
  assert.deepEqual(ok.link, { id: "cr-syn-loopback", clientId: "syn-loopback", resourceId: RESOURCE });
  assert.equal(
    check({ redirectUris: ["https://claude.ai/api/mcp/auth_callback"] }).row.applicationType,
    "web",
  );
  assert.equal(check({ uri: "https://example.org/product" }).problem, undefined);

  const refused = [
    { redirectUris: [] },
    { redirectUris: ["http://127.0.0.1:1/a", "https://claude.ai/api/mcp/auth_callback"] },
    { redirectUris: ["http://127.0.0.1:1/a", "http://127.0.0.1:1/a"] },
    { redirectUris: Array.from({ length: 9 }, (_, i) => `http://127.0.0.1:${i + 1}/cb`) },
    { name: "" },
    { name: "x".repeat(81) },
    { name: "bad\nname" },
    { actor: "op@example.org" },
    { actor: "" },
    { uri: "http://example.org/" },
    { clientId: "Bad_Id" },
    { clientId: "ab" },
  ];
  for (const over of refused) {
    assert.equal(typeof check(over).problem, "string", JSON.stringify(over));
  }
});

test("T1 specDigest is stable across redirect order and changes with the spec", () => {
  const a = check({ redirectUris: ["http://127.0.0.1:1/a", "http://127.0.0.1:2/b"] });
  const b = check({ redirectUris: ["http://127.0.0.1:2/b", "http://127.0.0.1:1/a"] });
  assert.equal(a.specDigest, b.specDigest);
  assert.notEqual(a.specDigest, check({ name: "Other" }).specDigest);
  assert.equal(specDigest(a.row, RESOURCE), a.specDigest);
});

test("T10 dbErrorSummary keeps only the SQLSTATE and constraint", () => {
  const err = Object.assign(new Error('secret value "p4ss" in DETAIL'), {
    code: "23514",
    constraint: "oauthClient_public_only",
    detail: "Failing row contains p4ss",
  });
  assert.deepEqual(dbErrorSummary(err), { code: "23514", constraint: "oauthClient_public_only" });
  assert.deepEqual(dbErrorSummary(new Error("x")), { code: "unknown", constraint: null });
});
