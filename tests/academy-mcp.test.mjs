import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { createMcpRouter, mountAcademyMcp, MAX_BODY_BYTES } from "../server/academy/mcp.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

const ORIGIN = "http://localhost:8080";
const catalog = () => loadAcademyCatalog(writeGeneratedFixture());

function appWith(options) {
  const app = new Hono();
  app.route("/mcp", createMcpRouter(catalog(), options));
  return app;
}

const rpc = (body, headers = {}) => ({
  method: "POST",
  headers: {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...headers,
  },
  body: typeof body === "string" ? body : JSON.stringify(body),
});
const INIT = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } },
};

async function connectedClient(app) {
  /** @type {any} */
  const client = new Client({ name: "synthetic", version: "0.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(`${ORIGIN}/mcp`), {
    fetch: (url, init) => app.request(String(url), init),
  });
  await client.connect(transport);
  return client;
}

const FORBIDDEN = [
  "q-fixture",
  "Secret",
  "Right",
  "excerpt",
  "example.test",
  "explanation",
  "correct",
  "stem",
  "ui://",
  "_meta",
];
function assertNoLeak(value) {
  const text = JSON.stringify(value);
  for (const needle of FORBIDDEN) assert.ok(!text.includes(needle), `leaked ${needle}`);
}

describe("synthetic SDK client", () => {
  test("initialize, list and call expose exactly the two read-only tools", async () => {
    const client = await connectedClient(appWith());
    const caps = client.getServerCapabilities();
    assert.ok(caps?.tools);
    assert.equal(caps.resources, undefined);
    assert.equal(caps.prompts, undefined);

    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name).sort(), ["academy_catalog", "academy_course"]);
    for (const t of tools) {
      assert.equal(t.annotations.readOnlyHint, true);
      assert.equal(t.annotations.destructiveHint, false);
      // Directories read the name from the annotations; it must be the tool's own title.
      assert.ok(t.title, t.name);
      assert.equal(t.annotations.title, t.title, t.name);
      assert.equal(t.inputSchema.additionalProperties, false);
      assert.equal(t._meta, undefined);
    }
    assertNoLeak(tools);

    const list = await client.callTool({ name: "academy_catalog", arguments: {} });
    assert.equal(list.isError, undefined);
    assert.equal(list.structuredContent.courses.length, 2);
    assert.deepEqual(JSON.parse(list.content[0].text), list.structuredContent);
    assertNoLeak(list);

    const course = await client.callTool({ name: "academy_course", arguments: { courseId: "course-one" } });
    assert.equal(course.structuredContent.publishedQuestionCount, 3);
    assert.equal(course.structuredContent.domains.length, 2);
    assert.deepEqual(JSON.parse(course.content[0].text), course.structuredContent);
    assertNoLeak(course);

    await client.close();
  });

  test("unknown course is a typed not_found, unknown tool and bad input are errors", async () => {
    const client = await connectedClient(appWith());
    const missing = await client.callTool({ name: "academy_course", arguments: { courseId: "ghost" } });
    assert.equal(missing.isError, true);
    assert.deepEqual(missing.structuredContent, { error: { code: "not_found" } });

    for (const args of [
      {},
      { courseId: "" },
      { courseId: "A/../b" },
      { courseId: "x".repeat(65) },
      { courseId: "course-one", extra: 1 },
      { courseId: 5 },
    ]) {
      const res = await client
        .callTool({ name: "academy_course", arguments: args })
        .catch((e) => ({ thrown: e }));
      assert.ok(res.thrown || res.isError, JSON.stringify(args));
    }
    const extra = await client
      .callTool({ name: "academy_catalog", arguments: { x: 1 } })
      .catch((e) => ({ thrown: e }));
    assert.ok(extra.thrown || extra.isError);

    const unknown = await client
      .callTool({ name: "academy_get_progress", arguments: {} })
      .catch((e) => ({ thrown: e }));
    assert.ok(unknown.thrown || unknown.isError);

    await assert.rejects(client.listResources());
    await client.close();
  });
});

describe("request guards", () => {
  test("only POST is accepted", async () => {
    const app = appWith();
    for (const method of ["GET", "DELETE", "PUT"]) {
      const res = await app.request("/mcp", { method });
      assert.equal(res.status, 405, method);
      assert.equal(res.headers.get("allow"), "POST");
    }
  });

  test("a foreign Origin is refused; the site's own and none are accepted", async () => {
    const app = appWith({ expectedOrigin: () => ORIGIN });
    assert.equal((await app.request("/mcp", rpc(INIT, { origin: "https://evil.example" }))).status, 403);
    assert.equal((await app.request("/mcp", rpc(INIT, { origin: "null" }))).status, 403);
    assert.equal((await app.request("/mcp", rpc(INIT, { origin: ORIGIN }))).status, 200);
    assert.equal((await app.request("/mcp", rpc(INIT))).status, 200);
  });

  test("without a configured base URL the Host header is not trusted (DNS rebinding)", async () => {
    const saved = process.env.PUBLIC_BASE_URL;
    delete process.env.PUBLIC_BASE_URL;
    try {
      const app = appWith({});
      const rebound = await app.request(
        "http://rebind.example:8080/mcp",
        rpc(INIT, { origin: "http://rebind.example:8080", host: "rebind.example:8080" }),
      );
      assert.equal(rebound.status, 403);
      assert.equal(
        (await app.request("http://localhost:8080/mcp", rpc(INIT, { origin: ORIGIN }))).status,
        200,
      );
      assert.equal(
        (await app.request("http://127.0.0.1:8080/mcp", rpc(INIT, { origin: "http://127.0.0.1:8080" })))
          .status,
        200,
      );
    } finally {
      if (saved !== undefined) process.env.PUBLIC_BASE_URL = saved;
    }
  });

  test("a configured base URL with a trailing slash still accepts its own origin", async () => {
    const saved = process.env.PUBLIC_BASE_URL;
    process.env.PUBLIC_BASE_URL = "https://academy.example/";
    try {
      const app = appWith({});
      assert.equal((await app.request("/mcp", rpc(INIT, { origin: "https://academy.example" }))).status, 200);
      assert.equal((await app.request("/mcp", rpc(INIT, { origin: "http://localhost:8080" }))).status, 403);
    } finally {
      if (saved === undefined) delete process.env.PUBLIC_BASE_URL;
      else process.env.PUBLIC_BASE_URL = saved;
    }
  });

  test("Authorization and Cookie headers are refused, never consumed", async () => {
    const app = appWith();
    for (const headers of [{ authorization: "Bearer abc" }, { cookie: "session=1" }, { authorization: "" }]) {
      const res = await app.request("/mcp", rpc(INIT, headers));
      assert.equal(res.status, 400, JSON.stringify(headers));
      assert.deepEqual(await res.json(), { error: "credentials_not_accepted" });
    }
  });

  test("an oversized body is refused by declared length and by actual length", async () => {
    const app = appWith();
    const big = JSON.stringify({ ...INIT, pad: "x".repeat(MAX_BODY_BYTES) });
    assert.equal((await app.request("/mcp", rpc(big))).status, 413);
    const chunked = new Request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(big));
          controller.close();
        },
      }),
      // @ts-expect-error duplex is required for a streamed body in Node
      duplex: "half",
    });
    assert.equal((await app.request(chunked)).status, 413);
  });

  test("malformed JSON is a 400", async () => {
    const res = await appWith().request("/mcp", rpc("{nope"));
    assert.equal(res.status, 400);
  });

  test("rate abuse is limited", async () => {
    const app = appWith({ rateMax: 3, rateWindowMs: 60000 });
    const statuses = [];
    for (let i = 0; i < 5; i++)
      statuses.push((await app.request("/mcp", rpc(INIT, { "cf-connecting-ip": "203.0.113.9" }))).status);
    assert.deepEqual(statuses, [200, 200, 200, 429, 429]);
  });

  test("failures log path and status only, never params or credentials", async () => {
    const lines = [];
    const orig = console.log;
    console.log = (l) => lines.push(String(l));
    try {
      await appWith().request(
        "/mcp?token=qs-secret",
        rpc({ ...INIT, params: { secret: "param-secret" } }, { authorization: "Bearer bearer-secret" }),
      );
    } finally {
      console.log = orig;
    }
    assert.equal(lines.length, 1);
    const entry = JSON.parse(lines[0]);
    assert.equal(entry.path, "/mcp");
    assert.equal(entry.status, 400);
    for (const s of ["qs-secret", "param-secret", "bearer-secret"]) assert.ok(!lines[0].includes(s));
  });
});

describe("feature flag", () => {
  test("off or anything but exactly on mounts nothing and never loads the artefacts", async () => {
    for (const env of [{}, { ACADEMY_MCP: "off" }, { ACADEMY_MCP: "1" }, { ACADEMY_MCP: "ON" }]) {
      const app = new Hono();
      let loaded = false;
      const mounted = mountAcademyMcp(app, () => ((loaded = true), catalog()), env);
      assert.equal(mounted, false);
      assert.equal(loaded, false);
      assert.equal((await app.request("/mcp", rpc(INIT))).status, 404);
      assert.equal((await app.request("/mcp")).status, 404);
    }
  });

  test("on mounts /mcp, and a loader that throws propagates (fail closed)", async () => {
    const app = new Hono();
    assert.equal(mountAcademyMcp(app, catalog, { ACADEMY_MCP: "on" }), true);
    assert.equal((await app.request("/mcp", rpc(INIT))).status, 200);
    assert.throws(
      () => mountAcademyMcp(new Hono(), () => loadAcademyCatalog("/nonexistent-dir"), { ACADEMY_MCP: "on" }),
      /academy catalog/,
    );
  });
});

describe("Host hardening without a configured base URL", () => {
  test("a non-loopback Host is refused even with a loopback Origin; loopback Host passes", async () => {
    const saved = process.env.PUBLIC_BASE_URL;
    delete process.env.PUBLIC_BASE_URL;
    try {
      const app = appWith();
      const body = { jsonrpc: "2.0", id: 1, method: "tools/list" };
      const bad = await app.request(
        "http://evil.example/mcp",
        rpc(body, { origin: "http://localhost:8080", host: "evil.example" }),
      );
      assert.equal(bad.status, 403);
      assert.ok((await bad.text()).includes("origin_not_allowed"));
      for (const host of [
        "[::1].evil.example",
        "localhost:80@evil.example",
        "localhost.evil.example",
        "localhost:x",
      ]) {
        const res = await app.request("http://localhost/mcp", rpc(body, { host }));
        assert.equal(res.status, 403, host);
      }
      for (const host of ["LOCALHOST", "127.0.0.1:3000", "[::1]:8080"]) {
        const res = await app.request("http://localhost/mcp", rpc(body, { host }));
        assert.equal(res.status, 200, host);
      }
      const good = await app.request(
        "http://localhost:8080/mcp",
        rpc(body, { origin: "http://localhost:8080", host: "localhost:8080" }),
      );
      assert.equal(good.status, 200);
    } finally {
      if (saved !== undefined) process.env.PUBLIC_BASE_URL = saved;
    }
  });
});
