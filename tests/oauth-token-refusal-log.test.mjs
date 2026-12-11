import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import {
  describeClientAuth,
  describeClientId,
  safeDescription,
  tokenRefusalEntry,
  tokenRefusalLog,
} from "../server/academy/token-refusal-log.mjs";
import { formatLogLine } from "../server/academy/runtime-report.mjs";

const SECRETS = [
  "the-code-value",
  "the-verifier-value",
  "the-secret-value",
  "the.assertion.jwt",
  "dXNlcjpwYXNz",
];

/** An app whose token endpoint answers like the provider with the given status and body. */
function appAnswering(status, body, lines) {
  const app = new Hono();
  app.post(
    "/api/auth/oauth2/token",
    tokenRefusalLog((e) => lines.push(formatLogLine(e))),
    async (c) => {
      // The handler still reads the body: the middleware must not consume it.
      const form = new URLSearchParams(await c.req.text());
      return c.json({ ...body, echoed_grant: form.get("grant_type") }, status);
    },
  );
  return app;
}

function post(app, fields, headers = {}) {
  return app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
}

test("an invalid_client answer is logged with the request's shape and no secret", async () => {
  const lines = [];
  const app = appAnswering(400, { error: "invalid_client", error_description: "client not found" }, lines);
  const res = await post(app, {
    grant_type: "authorization_code",
    client_id: "openai-platform-review",
    client_secret: "the-secret-value",
    code: "the-code-value",
    code_verifier: "the-verifier-value",
    redirect_uri: "https://chatgpt.com/connector/oauth/x",
    resource: "https://academy.mctl.ai/mcp/me",
  });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).echoed_grant, "authorization_code", "the handler still reads the body");
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.deepEqual(entry, {
    level: "warn",
    msg: "oauth_token_refused",
    status: 400,
    error: "invalid_client",
    description: "client not found",
    grant_type: "authorization_code",
    client_auth: "client_secret_post",
    client: "openai-platform-review",
    client_ids: 1,
    fields: ["client_secret", "code", "code_verifier", "redirect_uri", "resource"],
  });
  for (const s of SECRETS) assert.ok(!lines[0].includes(s), `the line must not carry ${s}`);
});

test("Basic and assertion requests are told apart without their values", async () => {
  const lines = [];
  const app = appAnswering(401, { error: "invalid_client", error_description: "x" }, lines);
  await post(
    app,
    { grant_type: "authorization_code", code: "the-code-value" },
    { authorization: "Basic dXNlcjpwYXNz" },
  );
  await post(app, {
    grant_type: "authorization_code",
    client_id: "https://chatgpt.com/oauth/client.json?x=1",
    client_assertion: "the.assertion.jwt",
  });
  const [basic, assertion] = lines.map((l) => JSON.parse(l));
  assert.equal(basic.client_auth, "client_secret_basic");
  assert.equal(basic.client, "absent");
  assert.equal(assertion.client_auth, "client_assertion");
  assert.equal(assertion.client, "url:https://chatgpt.com/oauth/client.json");
  for (const l of lines) for (const s of SECRETS) assert.ok(!l.includes(s));
});

test("other answers are not logged", async () => {
  /** @type {Array<{ status: number, body: Record<string, string> }>} */
  const cases = [
    { status: 400, body: { error: "invalid_grant", error_description: "invalid code" } },
    { status: 200, body: { access_token: "a" } },
    { status: 400, body: { error: "invalid_target" } },
  ];
  for (const { status, body } of cases) {
    const lines = [];
    await post(appAnswering(status, body, lines), { grant_type: "authorization_code", client_id: "c" });
    assert.deepEqual(lines, [], `status ${status} ${body.error ?? "ok"}`);
  }
});

test("a 400 JSON answer that cannot be read is still logged, as unreadable", async () => {
  const lines = [];
  const app = new Hono();
  app.post(
    "/api/auth/oauth2/token",
    tokenRefusalLog((e) => lines.push(formatLogLine(e))),
    () => new Response("{not json", { status: 400, headers: { "content-type": "application/json" } }),
  );
  await post(app, { grant_type: "authorization_code", client_id: "c", code: "the-code-value" });
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.error, "unreadable");
  assert.equal(entry.description, undefined);
  assert.equal(entry.client, "c");
  assert.ok(!lines[0].includes("the-code-value"));
});

test("a body that is not a form is logged as unreadable", () => {
  const entry = tokenRefusalEntry({
    form: null,
    authorization: null,
    status: 400,
    body: { error: "invalid_client" },
  });
  assert.equal(entry.request, "unreadable");
  assert.doesNotThrow(() => formatLogLine(entry));
});

test("client ids are reduced to what is safe to print", () => {
  assert.equal(describeClientId(undefined), "absent");
  assert.equal(describeClientId(""), "absent");
  assert.equal(describeClientId("openai-platform-review"), "openai-platform-review");
  assert.equal(describeClientId("dcr_" + "a".repeat(32)), "dcr");
  assert.equal(describeClientId("has space <script>"), "other");
  assert.equal(describeClientId("https://u:p@evil.example/p?q#f"), "url:https://evil.example/p");
});

test("client authentication is read from the header and the body", () => {
  const f = (o) => new URLSearchParams(o);
  assert.equal(describeClientAuth(f({ client_id: "c" }), null), "none");
  assert.equal(describeClientAuth(f({ client_secret: "" }), null), "client_secret_post_empty");
  assert.equal(describeClientAuth(f({ client_secret: "s" }), null), "client_secret_post");
  assert.equal(describeClientAuth(f({}), "Bearer abc"), "header:bearer");
  assert.equal(describeClientAuth(f({}), "@@@ abc"), "header:other");
  assert.equal(describeClientAuth(f({}), "Custom abc"), "header:other");
  // A bare credential without a scheme is never echoed.
  assert.equal(describeClientAuth(f({}), "skabc123"), "header:no-scheme");
  assert.equal(describeClientAuth(f({}), "  skabc123  "), "header:no-scheme");
  assert.equal(describeClientAuth(f({ client_assertion_type: "t" }), "Basic x"), "client_assertion");
});

test("provider text is cut and limited to printable ASCII", () => {
  assert.equal(safeDescription("a\nb\u0000c"), "a?b?c");
  assert.equal(safeDescription("ab ".repeat(200)).length, 200);
  assert.equal(safeDescription(undefined), undefined);
  assert.equal(
    safeDescription("bad assertion eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0 here"),
    "bad assertion [redacted] here",
  );
  assert.equal(safeDescription("client not found"), "client not found");
});
