import { test } from "node:test";
import assert from "node:assert/strict";
import { APIError } from "better-auth/api";
import {
  basicClientId,
  describeClientAuth,
  describeClientId,
  describeDescription,
  tokenRefusalEntry,
  tokenRefusalLogPlugin,
} from "../server/academy/token-refusal-log.mjs";
import { formatLogLine } from "../server/academy/runtime-report.mjs";

const SECRETS = [
  "the-code-value",
  "the-verifier-value",
  "the-secret-value",
  "the.assertion.jwt",
  "dXNlcjpwYXNz",
];
/**
 * @param {string} description
 * @param {"BAD_REQUEST" | "UNAUTHORIZED"} [status]
 */
const refusal = (description, status = "BAD_REQUEST") =>
  new APIError(status, { error: "invalid_client", error_description: description });

test("an invalid_client refusal is logged with the request's shape and no value", () => {
  const entry = tokenRefusalEntry({
    returned: refusal("client registered for none cannot use client_secret_post"),
    body: {
      grant_type: "authorization_code",
      client_id: "openai-platform-review",
      client_secret: "the-secret-value",
      code: "the-code-value",
      code_verifier: "the-verifier-value",
      redirect_uri: "https://chatgpt.com/connector/oauth/x",
      resource: "https://academy.mctl.ai/mcp/me",
    },
    authorization: null,
  });
  const line = formatLogLine(/** @type {Record<string, unknown>} */ (entry));
  assert.deepEqual(JSON.parse(line), {
    level: "warn",
    msg: "oauth_token_refused",
    status: 400,
    error: "invalid_client",
    description: "client registered for none cannot use client_secret_post",
    grant_type: "authorization_code",
    client_auth: "client_secret_post",
    client: "openai-platform-review",
    fields: ["client_id", "client_secret", "code", "code_verifier", "redirect_uri", "resource"],
  });
  for (const s of SECRETS) assert.ok(!line.includes(s), `the line must not carry ${s}`);
});

test("values the request chose are printed only from fixed lists", () => {
  const entry = tokenRefusalEntry({
    returned: refusal("rejected the-secret-value"),
    body: {
      grant_type: "the-secret-value",
      client_id: "the-secret-value",
      client_assertion: "the.assertion.jwt",
    },
    authorization: "Basic dXNlcjpwYXNz",
  });
  const line = formatLogLine(/** @type {Record<string, unknown>} */ (entry));
  const parsed = JSON.parse(line);
  assert.equal(parsed.description, "other");
  assert.equal(parsed.grant_type, "other");
  assert.equal(parsed.client, "unknown:len16");
  assert.equal(parsed.client_auth, "client_assertion");
  for (const s of SECRETS) assert.ok(!line.includes(s), `the line must not carry ${s}`);
});

test("anything but an invalid_client APIError is not logged", () => {
  for (const returned of [
    new APIError("BAD_REQUEST", { error: "invalid_grant", error_description: "invalid code" }),
    { access_token: "a" },
    undefined,
    { body: { error: "invalid_client" } },
  ]) {
    assert.equal(tokenRefusalEntry({ returned, body: {}, authorization: null }), null);
  }
});

test("a 401 refusal keeps its status", () => {
  const entry = tokenRefusalEntry({
    returned: refusal("invalid authorization header format", "UNAUTHORIZED"),
    body: {},
    authorization: "Basic !!",
  });
  assert.equal(entry?.status, 401);
  assert.equal(entry?.client_auth, "client_secret_basic");
  assert.equal(entry?.client, "basic:unreadable");
});

test("an unreadable body is said to be unreadable", () => {
  for (const body of [undefined, null, "x", ["a"]]) {
    const entry = tokenRefusalEntry({ returned: refusal("client not found"), body, authorization: null });
    assert.equal(entry?.request, "unreadable", String(body));
    assert.equal(entry?.grant_type, undefined, "no default field values for an unread body");
    assert.equal(entry?.client_auth, undefined);
    assert.equal(entry?.fields, undefined);
    assert.doesNotThrow(() => formatLogLine(/** @type {Record<string, unknown>} */ (entry)));
  }
  const ok = tokenRefusalEntry({ returned: refusal("client not found"), body: {}, authorization: null });
  assert.equal(ok?.request, undefined);
});

test("a client id sent by HTTP Basic is described, its secret never", () => {
  const header = "Basic " + Buffer.from("openai-platform-review:the-secret-value").toString("base64");
  const entry = tokenRefusalEntry({
    returned: refusal("invalid client_secret"),
    body: {},
    authorization: header,
  });
  const line = formatLogLine(/** @type {Record<string, unknown>} */ (entry));
  assert.equal(JSON.parse(line).client, "openai-platform-review");
  assert.ok(!line.includes("the-secret-value"));
  assert.deepEqual(basicClientId("Basic " + Buffer.from("a%20b:s").toString("base64")), {
    ok: true,
    id: "a b",
  });
  for (const bad of [
    "Basic !!!",
    "Basic ",
    "Basic Og",
    "Basic " + Buffer.from("nocolon").toString("base64"),
    "Basic " + Buffer.from(":secret").toString("base64"),
    "Basic " + Buffer.from("%ZZ:s").toString("base64"),
  ]) {
    assert.deepEqual(basicClientId(bad), { ok: false }, bad);
    const e = tokenRefusalEntry({ returned: refusal("invalid client_secret"), body: {}, authorization: bad });
    assert.equal(e?.client, "basic:unreadable", bad);
  }
  assert.equal(basicClientId(null), undefined);
  assert.equal(basicClientId("Bearer x"), undefined);
  // A real id that spells the marker is described, not taken for it.
  const spoof = "Basic " + Buffer.from("basic%3Aunreadable:s").toString("base64");
  const e = tokenRefusalEntry({ returned: refusal("invalid client_secret"), body: {}, authorization: spoof });
  assert.equal(e?.client, "unknown:len16");
  assert.equal(describeClientAuth({}, "Basic "), "client_secret_basic_empty");
  assert.equal(describeClientAuth({}, "Basic abc"), "client_secret_basic");
});

test("client ids", () => {
  assert.equal(describeClientId(undefined), "absent");
  assert.equal(describeClientId("openai-platform-review"), "openai-platform-review");
  assert.equal(
    describeClientId("https://chatgpt.com/oauth/client.json"),
    "https://chatgpt.com/oauth/client.json",
  );
  assert.equal(describeClientId("dcr_" + "a".repeat(32)), "dcr");
  assert.equal(describeClientId("some-other-client"), "unknown:len17");
  assert.equal(describeClientId("https://evil.example/x"), "unknown-url:len22");
  assert.equal(describeClientId(["a", "b"]), "repeated");
});

test("client authentication", () => {
  assert.equal(describeClientAuth({ client_id: "c" }, null), "none");
  assert.equal(describeClientAuth({ client_secret: "" }, null), "client_secret_post_empty");
  assert.equal(describeClientAuth({ client_secret: "s" }, null), "client_secret_post");
  assert.equal(describeClientAuth({}, "Bearer abc"), "header:bearer");
  assert.equal(describeClientAuth({}, "Custom abc"), "header:other");
  assert.equal(describeClientAuth({}, "skabc123"), "header:no-scheme");
  assert.equal(describeClientAuth({}, ""), "header:empty");
});

test("descriptions", () => {
  assert.equal(describeDescription("client not found"), "client not found");
  assert.equal(
    describeDescription("client registered for private_key_jwt cannot use none"),
    "client registered for private_key_jwt cannot use none",
  );
  assert.equal(describeDescription("client not found the-secret-value"), "other");
  assert.equal(describeDescription(undefined), "absent");
});

test("the plugin hooks after /oauth2/token only", () => {
  const [hook] = tokenRefusalLogPlugin(() => {}).hooks.after;
  assert.equal(hook.matcher({ path: "/oauth2/token" }), true);
  assert.equal(hook.matcher({ path: "/oauth2/authorize" }), false);
  assert.equal(hook.matcher({ path: "/oauth2/revoke" }), false);
});
