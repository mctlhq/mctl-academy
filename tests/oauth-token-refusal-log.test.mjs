import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import {
  READ_DEADLINE_MS,
  declaredLength,
  peekBody,
  parseForm,
  describeClientAuth,
  describeClientId,
  mediaType,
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

/** The line is written off the response path: give it a turn to land. */
const flush = () => new Promise((r) => setTimeout(r, 30));

async function post(app, fields, headers = {}) {
  const res = await app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(fields).toString(),
  });
  await flush();
  return res;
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
  await post(app, { grant_type: "the-secret-value", client_id: "the-secret-value" });
  const [basic, assertion, smuggled] = lines.map((l) => JSON.parse(l));
  assert.equal(smuggled.grant_type, "other");
  assert.equal(smuggled.client, "unknown:len16");
  assert.equal(basic.description, "other", "free text from the provider is not echoed");
  assert.equal(basic.client_auth, "client_secret_basic");
  assert.equal(basic.client, "absent");
  assert.equal(assertion.client_auth, "client_assertion");
  assert.equal(assertion.client, "unknown-url:len41", "an untrusted or query-carrying URL is not printed");
  for (const l of lines) for (const s of SECRETS) assert.ok(!l.includes(s));
});

test("a 400 JSON answer that parses but is not an OAuth error is logged as unreadable", async () => {
  for (const raw of [
    '{"error":"invalid_client","error":"invalid_grant"}',
    '{"error":"invalid_client","pad":"' + "x".repeat(9000) + '"}',
    "42",
    '""',
    "null",
    "[]",
    '{"error":42}',
    '{"error":""}',
    '{"error":"Not A Code"}',
  ]) {
    const lines = [];
    const app = new Hono();
    app.post(
      "/api/auth/oauth2/token",
      tokenRefusalLog((e) => lines.push(formatLogLine(e))),
      () => new Response(raw, { status: 400, headers: { "content-type": "application/json" } }),
    );
    await post(app, { grant_type: "authorization_code", client_id: "openai-platform-review" });
    assert.equal(lines.length, 1, raw);
    assert.equal(JSON.parse(lines[0]).error, "unreadable", raw);
  }
});

test("media types are compared case-insensitively and exactly", async () => {
  const lines = [];
  const app = new Hono();
  app.post(
    "/api/auth/oauth2/token",
    tokenRefusalLog((e) => lines.push(formatLogLine(e))),
    () =>
      new Response('{"error":"invalid_client"}', {
        status: 401,
        headers: { "content-type": "Application/JSON; charset=utf-8" },
      }),
  );
  await app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "APPLICATION/X-WWW-FORM-URLENCODED; charset=UTF-8" },
    body: "grant_type=authorization_code&client_id=openai-platform-review",
  });
  await flush();
  await app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencodedjson" },
    body: '{"client_id":"openai-platform-review"}',
  });
  await flush();
  await app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "grant_type=authorization_code&client%ZZid=openai-platform-review",
  });
  await flush();
  const [form, notForm, malformed] = lines.map((l) => JSON.parse(l));
  assert.equal(malformed.request, "unreadable", "malformed percent-encoding is not read as a form");
  assert.equal(form.client, "openai-platform-review");
  assert.equal(notForm.request, "unreadable");
  assert.equal(mediaType(" Text/HTML ; x=1"), "text/html");
  assert.equal(mediaType(null), "");
});

test("an oversized streamed request body is skipped and the handler still reads it", async () => {
  const lines = [];
  const app = appAnswering(400, { error: "invalid_client", error_description: "client not found" }, lines);
  const big = "grant_type=authorization_code&client_id=c&pad=" + "x".repeat(20000);
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(big));
      controller.close();
    },
  });
  const res = await app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: stream,
    // @ts-ignore Node needs it for a stream body
    duplex: "half",
  });
  assert.equal((await res.json()).echoed_grant, "authorization_code", "the handler got the whole body");
  await flush();
  assert.equal(JSON.parse(lines[0]).request, "unreadable");
});

test("a form that URLSearchParams would decode leniently is unreadable", () => {
  assert.equal(parseForm("client%ZZid=x"), null);
  assert.equal(parseForm("client%FFid=x"), null, "invalid UTF-8 becomes U+FFFD");
  assert.equal(parseForm("client_id=%FF"), null);
  assert.equal(parseForm(null), null);
  assert.equal(parseForm("?client_id=x"), null, "a leading ? would be dropped and rename the field");
  assert.equal(parseForm("client_id=a%20b")?.get("client_id"), "a b");
  assert.equal(
    parseForm("client_id%EF%BF%BD=x")?.get("client_id\uFFFD"),
    "x",
    "valid UTF-8 for U+FFFD is readable",
  );
});

test("a request body that stalls delays the answer by at most the deadline", async () => {
  const lines = [];
  const app = new Hono();
  app.post(
    "/api/auth/oauth2/token",
    tokenRefusalLog((e) => lines.push(formatLogLine(e))),
    (c) => c.json({ error: "invalid_client", error_description: "client not found" }, 400),
  );
  const stream = new ReadableStream({
    start(ctl) {
      ctl.enqueue(new TextEncoder().encode("grant_type=authorization_code&client_id=openai-platform-review"));
    },
  });
  const answered = app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: stream,
    // @ts-ignore Node needs it for a stream body
    duplex: "half",
  });
  const res = await Promise.race([
    answered,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("the answer waited past the deadline")), READ_DEADLINE_MS + 1000),
    ),
  ]);
  assert.equal(res.status, 400);
  await flush();
  assert.equal(JSON.parse(lines[0]).request, "unreadable");
});

test("the provider gets exactly the bytes sent, read or not", async () => {
  for (const size of [10, 8 * 1024, 8 * 1024 + 1, 100000]) {
    const app = new Hono();
    app.post(
      "/api/auth/oauth2/token",
      tokenRefusalLog(() => {}),
      async (c) => c.json({ length: (await c.req.text()).length }),
    );
    const body = "grant_type=authorization_code&pad=" + "x".repeat(size);
    const chunks = body.match(/[\s\S]{1,1000}/g) ?? [];
    const stream = new ReadableStream({
      start(ctl) {
        for (const ch of chunks) ctl.enqueue(new TextEncoder().encode(ch));
        ctl.close();
      },
    });
    const res = await app.request("/api/auth/oauth2/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: stream,
      // @ts-ignore Node needs it for a stream body
      duplex: "half",
    });
    assert.equal((await res.json()).length, body.length, `size ${size}`);
  }
});

test("peekBody: a body declared larger than the limit is not read or waited for", async () => {
  const stream = new ReadableStream({ start() {} }); // never yields
  const req = new Request("http://x/", {
    method: "POST",
    headers: { "content-length": "100000" },
    body: stream,
    // @ts-ignore Node needs it for a stream body
    duplex: "half",
  });
  const t0 = performance.now();
  const peeked = await peekBody(req, 8 * 1024);
  assert.ok(performance.now() - t0 < 500, "no wait");
  assert.deepEqual(peeked, { text: null, body: null });
  assert.equal(req.bodyUsed, false, "the original body is left for the provider");
});

test("peekBody: a stream of empty chunks gives up instead of starving the handler", async () => {
  const stream = new ReadableStream({
    pull(ctl) {
      ctl.enqueue(new Uint8Array(0));
    },
  });
  const req = new Request("http://x/", {
    method: "POST",
    body: stream,
    // @ts-ignore Node needs it for a stream body
    duplex: "half",
  });
  const peeked = await Promise.race([
    peekBody(req, 8 * 1024),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("peek never returned")), READ_DEADLINE_MS + 1000),
    ),
  ]);
  assert.equal(peeked.text, null);
});

test("peekBody: a malformed Content-Length is unreadable and left untouched", async () => {
  for (const len of ["0x0", "1e3", "-1", "", "12, 12"]) {
    const req = new Request("http://x/", {
      method: "POST",
      headers: { "content-length": len },
      body: "",
    });
    assert.deepEqual(await peekBody(req, 100), { text: null, body: null }, len);
  }
  assert.ok(Number.isNaN(declaredLength(new Headers({ "content-length": "0x0" }))));
  assert.equal(declaredLength(new Headers({ "content-length": " 42 " })), 42);
  assert.equal(declaredLength(new Headers()), null);
});

test("a body that errors after a chunk reaches the provider as the same error", async () => {
  let seen = null;
  const app = new Hono();
  app.post(
    "/api/auth/oauth2/token",
    tokenRefusalLog(() => {}),
    async (c) => {
      try {
        await c.req.text();
        seen = "read";
      } catch (err) {
        seen = String(err?.message ?? err);
      }
      return c.json({ error: "invalid_request" }, 400);
    },
  );
  let n = 0;
  const stream = new ReadableStream({
    pull(ctl) {
      if (n++ === 0) ctl.enqueue(new TextEncoder().encode("grant_type=authorization_code"));
      else ctl.error(new Error("upload broke"));
    },
  });
  const res = await app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: stream,
    // @ts-ignore Node needs it for a stream body
    duplex: "half",
  });
  assert.equal(res.status, 400);
  assert.equal(seen, "upload broke", "the provider sees the upload's own error");
});

test("readBodyBounded-backed response read gives up on a stream of empty chunks", async () => {
  const lines = [];
  const app = new Hono();
  app.post(
    "/api/auth/oauth2/token",
    tokenRefusalLog((e) => lines.push(formatLogLine(e))),
    () => {
      const stream = new ReadableStream({
        pull(ctl) {
          ctl.enqueue(new Uint8Array(0));
        },
      });
      return new Response(stream, { status: 400, headers: { "content-type": "application/json" } });
    },
  );
  const res = await post(app, { grant_type: "authorization_code", client_id: "openai-platform-review" });
  assert.equal(res.status, 400);
  await new Promise((r) => setTimeout(r, READ_DEADLINE_MS + 300));
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).error, "unreadable");
  res.body?.cancel().catch(() => {});
});

test("peekBody: a body already read from is unreadable and left as is", async () => {
  const req = new Request("http://x/", { method: "POST", body: "client_id=x&grant_type=y" });
  const r = req.body?.getReader();
  await r?.read();
  r?.releaseLock();
  assert.deepEqual(await peekBody(req, 100), { text: null, body: null });
});

test("peekBody: a missing body that declared a length is unreadable", async () => {
  const req = new Request("http://x/", { method: "POST", headers: { "content-length": "10" } });
  assert.deepEqual(await peekBody(req, 100), { text: null, body: null });
  const empty = new Request("http://x/", { method: "POST" });
  assert.deepEqual(await peekBody(empty, 100), { text: "", body: null });
});

test("a request body that never closes is logged as unreadable after the deadline", async () => {
  const lines = [];
  const app = new Hono();
  app.post(
    "/api/auth/oauth2/token",
    tokenRefusalLog((e) => lines.push(formatLogLine(e))),
    (c) => c.json({ error: "invalid_client", error_description: "client not found" }, 400),
  );
  const stream = new ReadableStream({
    start(ctl) {
      ctl.enqueue(new TextEncoder().encode("grant_type=authorization_code&client_id=x"));
    },
  });
  const res = await app.request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: stream,
    // @ts-ignore Node needs it for a stream body
    duplex: "half",
  });
  assert.equal(res.status, 400);
  await new Promise((r) => setTimeout(r, READ_DEADLINE_MS + 300));
  assert.equal(lines.length, 1, "the confirmed refusal is logged");
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.description, "client not found");
  assert.equal(entry.request, "unreadable");
});

test("a response whose body cannot be cloned is still logged, as unreadable", async () => {
  const lines = [];
  const app = new Hono();
  app.post(
    "/api/auth/oauth2/token",
    tokenRefusalLog((e) => lines.push(formatLogLine(e))),
    () => {
      const res = new Response('{"error":"invalid_client"}', {
        status: 401,
        headers: { "content-type": "application/json" },
      });
      res.body?.getReader(); // locks the body: clone() throws
      return res;
    },
  );
  await post(app, { grant_type: "authorization_code", client_id: "openai-platform-review" });
  assert.equal(lines.length, 1);
  const entry = JSON.parse(lines[0]);
  assert.equal(entry.error, "unreadable");
  assert.equal(entry.status, 401);
});

test("a JSON answer with invalid UTF-8 is unreadable, not a readable non-refusal", async () => {
  const lines = [];
  const app = new Hono();
  const bytes = Buffer.concat([
    Buffer.from('{"error":"invalid_grant","error_description":"x'),
    Buffer.from([0xff]),
    Buffer.from('"}'),
  ]);
  app.post(
    "/api/auth/oauth2/token",
    tokenRefusalLog((e) => lines.push(formatLogLine(e))),
    () => new Response(bytes, { status: 400, headers: { "content-type": "application/json" } }),
  );
  await post(app, { grant_type: "authorization_code", client_id: "openai-platform-review" });
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).error, "unreadable");
});

test("a body cut off before its declared length is unreadable", async () => {
  const lines = [];
  const app = new Hono();
  app.post(
    "/api/auth/oauth2/token",
    tokenRefusalLog((e) => lines.push(formatLogLine(e))),
    () => {
      const stream = new ReadableStream({
        start(ctl) {
          ctl.enqueue(new TextEncoder().encode('{"error":"invalid_grant"}'));
          ctl.close();
        },
      });
      return new Response(stream, {
        status: 400,
        headers: { "content-type": "application/json", "content-length": "100" },
      });
    },
  );
  await post(app, { grant_type: "authorization_code", client_id: "openai-platform-review" });
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).error, "unreadable");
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
  assert.equal(entry.client, "unknown:len1");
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
  assert.equal(
    describeClientId("https://chatgpt.com/oauth/client.json"),
    "https://chatgpt.com/oauth/client.json",
  );
  assert.equal(describeClientId("dcr_" + "a".repeat(32)), "dcr");
  assert.equal(describeClientId("some-other-client"), "unknown:len17");
  assert.equal(describeClientId("https://u:p@evil.example/p?q#f"), "unknown-url:len30");
});

test("client authentication is read from the header and the body", () => {
  const f = (o) => new URLSearchParams(o);
  assert.equal(describeClientAuth(f({ client_id: "c" }), null), "none");
  assert.equal(describeClientAuth(f({ client_secret: "" }), null), "client_secret_post_empty");
  assert.equal(describeClientAuth(f({ client_secret: "s" }), null), "client_secret_post");
  assert.equal(describeClientAuth(f({}), "Bearer abc"), "header:bearer");
  assert.equal(describeClientAuth(f({ client_id: "c" }), ""), "header:empty");
  assert.equal(describeClientAuth(f({ client_id: "c" }), "   "), "header:empty");
  assert.equal(describeClientAuth(f({}), "@@@ abc"), "header:other");
  assert.equal(describeClientAuth(f({}), "Custom abc"), "header:other");
  // A bare credential without a scheme is never echoed.
  assert.equal(describeClientAuth(f({}), "skabc123"), "header:no-scheme");
  assert.equal(describeClientAuth(f({}), "  skabc123  "), "header:no-scheme");
  assert.equal(describeClientAuth(f({ client_assertion_type: "t" }), "Basic x"), "client_assertion");
});

test("only the provider's fixed refusals are printed", () => {
  assert.equal(safeDescription(undefined), undefined);
  assert.equal(safeDescription("client not found"), "client not found");
  assert.equal(
    safeDescription("client registered for none cannot use client_secret_post"),
    "client registered for none cannot use client_secret_post",
  );
  assert.equal(
    safeDescription("client assertion exp is too far in the future (max 300s)"),
    "client assertion exp is too far in the future (max 300s)",
  );
  assert.equal(safeDescription("rejected secret the-secret-value"), "other");
  assert.equal(safeDescription("unsupported assertion signing algorithm: the-secret-value"), "other");
  assert.equal(safeDescription("client not found the-secret-value"), "other");
});
