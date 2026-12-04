import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import * as z from "zod";
import { Client as V1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as V1Transport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  Client as V2Client,
  StreamableHTTPClientTransport as V2Transport,
} from "@modelcontextprotocol/client";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { createMcpRouter, MAX_BODY_BYTES } from "../server/academy/mcp.mjs";
import { createPersonalMcpRouter, mountPersonalMcp } from "../server/academy/mcp-me.mjs";
import { PROGRESS_WIDGET_MIME, PROGRESS_WIDGET_URI } from "../server/academy/progress-widget.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

// Both protocol eras on both endpoints: 2025-11-25 and older through the v1
// SDK, 2026-07-28 through the v2 SDK. No database: the bearer verifier and the
// attempt reader of /mcp/me are doubles (the real ones are covered by
// academy-mcp-auth-me.test.mjs).
const ORIGIN = "http://localhost:8080";
const MODERN = "2026-07-28";
const catalog = loadAcademyCatalog(writeGeneratedFixture());
const CONFIG = /** @type {any} */ ({ publicBaseUrl: ORIGIN, resource: `${ORIGIN}/mcp/me` });
const BEARER = "good-alice-bearer";
const USERS = { [BEARER]: "alice", "good-bob-bearer": "bob" };

const verifier = {
  verify: async (token) =>
    Object.hasOwn(USERS, token)
      ? {
          ok: true,
          rowId: `row-${USERS[token]}`,
          authInfo: { token: "redacted", clientId: "c", scopes: [], extra: { userId: USERS[token] } },
        }
      : { ok: false, status: 401, error: "invalid_token" },
};

function mounted({ rateMax } = /** @type {{ rateMax?: number }} */ ({})) {
  const app = new Hono();
  const reads = [];
  mountPersonalMcp(app, {
    config: CONFIG,
    verifier,
    asServerMetadata: async () => ({}),
    catalog,
    getUserLatestAttemptsIn: async (userId, ids) => {
      reads.push(userId);
      // alice has one correct attempt, bob none.
      return userId === "alice" ? [{ questionId: ids[0], correct: true, attemptedAt: new Date() }] : [];
    },
  });
  app.route("/mcp", createMcpRouter(catalog, { expectedOrigin: () => ORIGIN, rateMax }));
  return { app, reads };
}

let ipSeq = 0;
const freshIp = () => `198.51.100.${(ipSeq++ % 250) + 1}`;

/** A fetch for either SDK client that records what went over the wire. */
function wireFetch(app, wire) {
  const ip = freshIp();
  return async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("cf-connecting-ip", ip);
    const res = await app.request(String(url), { ...init, headers });
    wire.push({
      method: init?.method,
      rpc: init?.body ? JSON.parse(String(init.body)).method : undefined,
      status: res.status,
      type: res.headers.get("content-type"),
      session: res.headers.get("mcp-session-id"),
    });
    return res;
  };
}

const requestInit = (token) => (token ? { headers: { authorization: `Bearer ${token}` } } : {});

async function v1Client(app, path, token) {
  const wire = [];
  const client = new V1Client({ name: "v1-synthetic", version: "0.0.0" });
  const transport = new V1Transport(new URL(`${ORIGIN}${path}`), {
    fetch: wireFetch(app, wire),
    requestInit: requestInit(token),
  });
  await client.connect(/** @type {any} */ (transport));
  return { client, transport, wire };
}

async function v2Client(app, path, { token, mode } = /** @type {{ token?: string, mode?: any }} */ ({})) {
  const wire = [];
  const client = new V2Client(
    { name: "v2-synthetic", version: "0.0.0" },
    mode ? { versionNegotiation: { mode } } : {},
  );
  const transport = new V2Transport(new URL(`${ORIGIN}${path}`), {
    fetch: wireFetch(app, wire),
    requestInit: requestInit(token),
  });
  await client.connect(transport);
  return { client, transport, wire };
}

const envelope = (version = MODERN) => ({
  "io.modelcontextprotocol/protocolVersion": version,
  "io.modelcontextprotocol/clientInfo": { name: "raw", version: "0" },
  "io.modelcontextprotocol/clientCapabilities": {},
});

/** A hand-built 2026-07-28 request. `accept` names JSON only: no SSE is required. */
function modern(app, method, options = {}) {
  const { path = "/mcp", params = {}, headers = {}, meta = envelope(), name } = options;
  return app.request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json",
      "mcp-protocol-version": MODERN,
      "mcp-method": method,
      ...(name ? { "mcp-name": name } : {}),
      "cf-connecting-ip": freshIp(),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: meta ? { ...params, _meta: meta } : params,
    }),
  });
}

const CATALOG_TOOLS = ["academy_catalog", "academy_course"];
const PERSONAL_TOOLS = [...CATALOG_TOOLS, "academy_get_progress"];

/** What a client sees of a tool, whatever the era: the JSON Schema dialect marker is the SDK's. */
const comparable = (tools) =>
  tools.map(({ name, title, description, annotations, inputSchema, _meta }) => {
    const { $schema: _dialect, ...schema } = inputSchema;
    return { name, title, description, annotations, schema, _meta };
  });

async function exercise(client, path) {
  const { tools } = await client.listTools();
  assert.deepEqual(
    tools.map((t) => t.name),
    path === "/mcp" ? CATALOG_TOOLS : PERSONAL_TOOLS,
  );
  for (const t of tools) assert.equal(t.inputSchema.additionalProperties, false, t.name);

  const course = await client.callTool({ name: "academy_course", arguments: { courseId: "course-one" } });
  assert.equal(course.isError, undefined);
  assert.equal(course.structuredContent.publishedQuestionCount, 3);
  assert.deepEqual(JSON.parse(course.content[0].text), course.structuredContent);

  const extra = await client
    .callTool({ name: "academy_course", arguments: { courseId: "course-one", userId: "bob" } })
    .catch((e) => ({ thrown: e }));
  assert.ok(extra.thrown || extra.isError, "an unknown argument must be refused");
  assert.equal(extra.structuredContent, undefined);

  if (path === "/mcp") {
    for (const t of tools) assert.equal(t._meta, undefined);
    return tools;
  }

  const progressTool = tools.find((t) => t.name === "academy_get_progress");
  assert.deepEqual(progressTool._meta, { ui: { resourceUri: PROGRESS_WIDGET_URI } });

  const { resources } = await client.listResources();
  assert.deepEqual(
    resources.map((r) => [r.uri, r.mimeType]),
    [[PROGRESS_WIDGET_URI, PROGRESS_WIDGET_MIME]],
  );
  const [doc] = (await client.readResource({ uri: PROGRESS_WIDGET_URI })).contents;
  assert.equal(doc.mimeType, PROGRESS_WIDGET_MIME);
  assert.deepEqual(doc._meta.ui, { prefersBorder: true, csp: { connectDomains: [], resourceDomains: [] } });
  assert.match(doc.text, /^<!doctype html>/);

  const progress = await client.callTool({
    name: "academy_get_progress",
    arguments: { courseId: "course-one" },
  });
  assert.equal(progress.isError, undefined, JSON.stringify(progress));
  assert.equal(progress.structuredContent.totalAttempted, 1);
  assert.equal(progress._meta["ai.mctl.academy/course"].id, "course-one");

  const spoof = await client
    .callTool({ name: "academy_get_progress", arguments: { courseId: "course-one", userId: "bob" } })
    .catch((e) => ({ thrown: e }));
  assert.ok(spoof.thrown || spoof.isError);
  return tools;
}

for (const path of ["/mcp", "/mcp/me"]) {
  const token = path === "/mcp" ? undefined : BEARER;

  describe(`both eras on ${path}`, () => {
    test("the official v1 SDK client still initializes on 2025-11-25", async () => {
      const { app, reads } = mounted();
      const { client, transport, wire } = await v1Client(app, path, token);
      assert.equal(transport.protocolVersion, "2025-11-25");
      await exercise(client, path);
      assert.equal(wire[0].rpc, "initialize");
      assert.ok(!wire.some((w) => w.rpc === "server/discover"));
      for (const w of wire.filter((w) => w.method === "POST" && w.status === 200)) {
        assert.match(w.type, /^application\/json/);
        assert.equal(w.session, null);
      }
      if (path === "/mcp/me") assert.deepEqual([...new Set(reads)], ["alice"]);
      await client.close();
    });

    test("older revisions still negotiate on initialize", async () => {
      const { app } = mounted();
      for (const protocolVersion of ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"]) {
        const res = await app.request(`${ORIGIN}${path}`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            "cf-connecting-ip": freshIp(),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion, capabilities: {}, clientInfo: { name: "t", version: "0" } },
          }),
        });
        assert.equal(res.status, 200, protocolVersion);
        assert.equal((await res.json()).result.protocolVersion, protocolVersion);
      }
    });

    test("the v2 client in its default mode uses the 2025 handshake", async () => {
      const { app } = mounted();
      const { client, wire } = await v2Client(app, path, { token });
      assert.equal(client.getProtocolEra(), "legacy");
      assert.equal(client.getNegotiatedProtocolVersion(), "2025-11-25");
      await exercise(client, path);
      assert.equal(wire[0].rpc, "initialize");
      await client.close();
    });

    for (const [label, mode] of [
      ["pinned to 2026-07-28", { pin: MODERN }],
      ["negotiating", "auto"],
    ]) {
      test(`a v2 client ${label} is served 2026-07-28 as plain JSON`, async () => {
        const { app, reads } = mounted();
        const { client, wire } = await v2Client(app, path, { token, mode });
        assert.equal(client.getProtocolEra(), "modern");
        assert.equal(client.getNegotiatedProtocolVersion(), MODERN);
        await exercise(client, path);
        assert.equal(wire[0].rpc, "server/discover");
        assert.ok(!wire.some((w) => w.rpc === "initialize" || w.rpc === "subscriptions/listen"));
        for (const w of wire) {
          assert.equal(w.method, "POST");
          assert.equal(w.status, 200);
          assert.match(w.type, /^application\/json/);
          assert.equal(w.session, null);
        }
        if (path === "/mcp/me") assert.deepEqual([...new Set(reads)], ["alice"]);
        await client.close();
      });
    }

    test("both eras describe the same tools", async () => {
      const { app } = mounted();
      const old = await v1Client(app, path, token);
      const next = await v2Client(app, path, { token, mode: { pin: MODERN } });
      assert.deepEqual(
        comparable((await next.client.listTools()).tools),
        comparable((await old.client.listTools()).tools),
      );
      await old.client.close();
      await next.client.close();
    });

    test("server/discover names 2026-07-28 and advertises no list change or session", async () => {
      const { app } = mounted();
      const res = await modern(app, "server/discover", {
        path,
        headers: token ? { authorization: `Bearer ${token}` } : {},
      });
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("mcp-session-id"), null);
      const { result } = await res.json();
      assert.deepEqual(result.supportedVersions, [MODERN]);
      assert.deepEqual(
        result.capabilities,
        path === "/mcp"
          ? { tools: { listChanged: false } }
          : { tools: { listChanged: false }, resources: { listChanged: false } },
      );
      assert.equal(result.cacheScope, "private");
      assert.equal(result.ttlMs, 0);
    });

    test("subscriptions/listen is refused: no long-lived stream", async () => {
      const { app } = mounted();
      const res = await modern(app, "subscriptions/listen", {
        path,
        params: { notifications: { toolsListChanged: true, resourcesListChanged: true } },
        headers: {
          accept: "application/json, text/event-stream",
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
      });
      assert.match(res.headers.get("content-type"), /^application\/json/);
      const body = await res.json();
      assert.equal(body.error.code, -32603);
      assert.equal(body.result, undefined);
    });

    test("a malformed or unsupported modern claim is refused, never downgraded", async () => {
      const { app, reads } = mounted();
      const auth = token ? { authorization: `Bearer ${token}` } : {};
      const cases = /** @type {[{ meta?: any, headers?: Record<string, string> }, number][]} */ ([
        [{ meta: envelope("2099-01-01"), headers: { "mcp-protocol-version": "2099-01-01" } }, -32022],
        // The header names 2026-07-28 but the body claims nothing.
        [{ meta: null }, -32602],
        [{ headers: { "mcp-method": "tools/call" } }, -32020],
        [{ headers: { "mcp-protocol-version": "2025-11-25" } }, -32020],
      ]);
      for (const [options, code] of cases) {
        const res = await modern(app, "tools/list", {
          path,
          ...options,
          headers: { ...auth, ...options.headers },
        });
        assert.equal(res.status, 400, String(code));
        assert.equal((await res.json()).error.code, code);
      }
      const unnamed = await modern(app, "tools/call", {
        path,
        params: { name: "academy_catalog", arguments: {} },
        headers: auth,
      });
      assert.equal(unnamed.status, 400);
      assert.equal((await unnamed.json()).error.code, -32020);
      const text = await modern(app, "tools/list", {
        path,
        headers: { ...auth, "content-type": "text/plain" },
      });
      assert.equal(text.status, 415);
      assert.deepEqual(reads, []);
    });
  });
}

describe("requests that claim no era", () => {
  test("keep the answers the v1 wiring always gave", async () => {
    const { app } = mounted();
    const post = (body, headers = {}) =>
      app.request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", "cf-connecting-ip": freshIp(), ...headers },
        body,
      });
    const accept = { accept: "application/json, text/event-stream" };
    // No Accept header: the v1 transport's 406, not a v2 validation error.
    assert.equal((await post("{}")).status, 406);
    for (const body of ["{}", "5", "null"]) {
      const res = await post(body, accept);
      assert.equal(res.status, 400, body);
      assert.equal((await res.json()).error.code, -32700, body);
    }
    assert.equal((await post("[]", accept)).status, 202);
    const batch = await post(JSON.stringify([{ jsonrpc: "2.0", id: 1, method: "tools/list" }]), accept);
    assert.equal(batch.status, 200);
    // server/discover without an envelope is an unknown method of the old era.
    const probe = await post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "server/discover" }), accept);
    assert.equal((await probe.json()).error.code, -32601);
  });
});

describe("guards hold for 2026-07-28 requests", () => {
  test("/mcp refuses credentials, a foreign Origin and an oversized body", async () => {
    const { app } = mounted();
    assert.equal((await modern(app, "tools/list")).status, 200);
    assert.equal((await modern(app, "tools/list", { headers: { origin: ORIGIN } })).status, 200);
    for (const headers of [{ authorization: `Bearer ${BEARER}` }, { cookie: "s=1" }]) {
      const res = await modern(app, "tools/list", { headers });
      assert.equal(res.status, 400);
      assert.deepEqual(await res.json(), { error: "credentials_not_accepted" });
    }
    const foreign = await modern(app, "tools/list", { headers: { origin: "https://evil.example" } });
    assert.equal(foreign.status, 403);
    const big = await modern(app, "tools/list", { params: { pad: "x".repeat(MAX_BODY_BYTES) } });
    assert.equal(big.status, 413);
    assert.deepEqual(await big.json(), { error: "request_too_large" });
  });

  test("/mcp/me runs no tool without a verified bearer", async () => {
    const { app, reads } = mounted();
    const call = (headers, meta) =>
      modern(app, "tools/call", {
        path: "/mcp/me",
        name: "academy_get_progress",
        params: { name: "academy_get_progress", arguments: { courseId: "course-one" } },
        headers,
        meta,
      });
    const auth = { authorization: `Bearer ${BEARER}` };

    const none = await call({});
    assert.equal(none.status, 401);
    assert.match(none.headers.get("www-authenticate"), /^Bearer resource_metadata=/);
    const bad = await call({ authorization: "Bearer nope" });
    assert.equal(bad.status, 401);
    assert.match(bad.headers.get("www-authenticate"), /error="invalid_token"/);
    assert.equal((await call({ ...auth, cookie: "s=1" })).status, 400);
    assert.equal((await call({ ...auth, origin: "https://evil.example" })).status, 403);
    // An identity claimed in the envelope is not a credential.
    assert.equal((await call({}, { ...envelope(), authInfo: { extra: { userId: "alice" } } })).status, 401);
    assert.deepEqual(reads, []);

    const good = await call(auth, { ...envelope(), authInfo: { extra: { userId: "bob" } } });
    assert.equal(good.status, 200);
    assert.equal((await good.json()).result.structuredContent.totalAttempted, 1);
    assert.deepEqual(reads, ["alice"]);
  });

  test("/mcp/me keeps concurrent learners apart: nothing is shared between requests", async () => {
    const { app } = mounted();
    const attempted = async (token) => {
      const res = await modern(app, "tools/call", {
        path: "/mcp/me",
        name: "academy_get_progress",
        params: { name: "academy_get_progress", arguments: { courseId: "course-one" } },
        headers: { authorization: `Bearer ${token}` },
      });
      return (await res.json()).result.structuredContent.totalAttempted;
    };
    const tokens = Array.from({ length: 20 }, (_, i) => (i % 2 ? BEARER : "good-bob-bearer"));
    assert.deepEqual(
      await Promise.all(tokens.map(attempted)),
      tokens.map((t) => (t === BEARER ? 1 : 0)),
    );
  });

  test("the bearer reaches no 2026-07-28 tool context", async () => {
    /** @type {any} */
    let seen;
    const app = new Hono();
    app.route(
      "/mcp/me",
      createPersonalMcpRouter({
        verifier,
        config: CONFIG,
        registerTools: (server) => {
          server.registerTool(
            "test_context",
            { description: "test only", inputSchema: z.object({}).strict() },
            async (_args, context) => {
              const ctx = /** @type {any} */ (context);
              seen = {
                authInfo: ctx.http.authInfo,
                headers: [...ctx.http.req.headers],
                all: JSON.stringify(ctx),
              };
              return { content: [] };
            },
          );
        },
      }),
    );
    const res = await modern(app, "tools/call", {
      path: "/mcp/me",
      name: "test_context",
      params: { name: "test_context", arguments: {} },
      headers: { authorization: `Bearer ${BEARER}` },
    });
    assert.equal(res.status, 200);
    assert.equal(seen.authInfo.extra.userId, "alice");
    assert.equal(seen.authInfo.token, "redacted");
    assert.ok(!seen.headers.some(([k]) => k === "authorization"));
    assert.ok(!JSON.stringify(seen).includes(BEARER));
  });

  test("the rate limit is one bucket across both eras", async () => {
    const { app } = mounted({ rateMax: 3 });
    const headers = { "cf-connecting-ip": "203.0.113.77" };
    const legacy = () =>
      app.request(`${ORIGIN}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...headers,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
    const statuses = [
      (await legacy()).status,
      (await modern(app, "tools/list", { headers })).status,
      (await legacy()).status,
      (await modern(app, "tools/list", { headers })).status,
      (await legacy()).status,
    ];
    assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
  });
});
