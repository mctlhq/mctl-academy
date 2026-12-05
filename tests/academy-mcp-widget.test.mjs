import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { mountPersonalMcp } from "../server/academy/mcp-me.mjs";
import { createAcademyMcpServer } from "../server/academy/mcp.mjs";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { PROGRESS_WIDGET_MIME, PROGRESS_WIDGET_URI } from "../server/academy/progress-widget.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

const catalog = loadAcademyCatalog(writeGeneratedFixture());
const ORIGIN = "https://x.test";

function mounted() {
  const app = new Hono();
  mountPersonalMcp(app, {
    config: /** @type {any} */ ({ publicBaseUrl: ORIGIN, resource: `${ORIGIN}/mcp/me` }),
    verifier: {
      verify: async (token) =>
        token === "good"
          ? {
              ok: true,
              rowId: "r1",
              authInfo: { token: "x", clientId: "c", scopes: [], extra: { userId: "u" } },
            }
          : { ok: false, status: 401, error: "invalid_token" },
    },
    asServerMetadata: async () => ({}),
    catalog,
    getUserLatestAttemptsIn: async () => [],
  });
  return app;
}

async function rpc(app, method, params = {}, token = "good") {
  const res = await app.request(`${ORIGIN}/mcp/me`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

test("only the progress tool links the view", async () => {
  const { body } = await rpc(mounted(), "tools/list");
  const linked = body.result.tools.filter((t) => t._meta?.ui);
  assert.deepEqual(
    linked.map((t) => [t.name, t._meta.ui.resourceUri]),
    [["academy_get_progress", PROGRESS_WIDGET_URI]],
  );
  assert.equal(body.result.tools.length, 3);
});

test("the view resource is a self-contained MCP App with no allowed origin", async () => {
  const app = mounted();
  const listed = (await rpc(app, "resources/list")).body.result.resources;
  assert.deepEqual(
    listed.map((r) => [r.uri, r.mimeType]),
    [[PROGRESS_WIDGET_URI, PROGRESS_WIDGET_MIME]],
  );
  const [doc] = (await rpc(app, "resources/read", { uri: PROGRESS_WIDGET_URI })).body.result.contents;
  assert.equal(doc.mimeType, PROGRESS_WIDGET_MIME);
  assert.deepEqual(doc._meta.ui.csp, { connectDomains: [], resourceDomains: [] });
  assert.match(doc.text, /^<!doctype html>/);
  assert.doesNotMatch(doc.text, /<script[^>]+src=|<link\b|@import|url\(|fetch\(|XMLHttpRequest|innerHTML/);
});

test("the view needs the bearer like everything else on /mcp/me", async () => {
  const { status, body } = await rpc(mounted(), "resources/read", { uri: PROGRESS_WIDGET_URI }, "bad");
  assert.equal(status, 401);
  assert.equal(body.result, undefined);
});

test("the course name travels beside the payload, not inside it", async () => {
  const { body } = await rpc(mounted(), "tools/call", {
    name: "academy_get_progress",
    arguments: { courseId: "course-one" },
  });
  const meta = body.result._meta["ai.mctl.academy/course"];
  assert.equal(meta.id, "course-one");
  assert.equal(meta.title, catalog.getCourse("course-one")?.title);
  assert.equal(body.result.structuredContent.courseId, undefined);
});

test("the anonymous /mcp server registers no resource", () => {
  const server = createAcademyMcpServer(catalog);
  // @ts-ignore: private registry; emptiness is what matters
  assert.deepEqual(Object.keys(server._registeredResources), []);
});
