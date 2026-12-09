import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { Hono } from "hono";
import { Client as V1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as V1Transport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  Client as V2Client,
  StreamableHTTPClientTransport as V2Transport,
} from "@modelcontextprotocol/client";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { createMcpRouter, mountAcademyMcp } from "../server/academy/mcp.mjs";
import { mountPersonalMcp } from "../server/academy/mcp-me.mjs";
import { CATALOG_APP_MIME, CATALOG_APP_URI, CATALOG_APP_V1_URI } from "../server/academy/catalog-widget.mjs";
import { PROGRESS_WIDGET_URI } from "../server/academy/progress-widget.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

// The MCP Apps view of the anonymous catalogue (issue #704), in both protocol
// eras, with ACADEMY_MCP_APPS off and on.
const ORIGIN = "http://localhost:8080";
const catalog = loadAcademyCatalog(writeGeneratedFixture());
// One digest per published URI. Changing the view means a new version in
// catalog-widget.mjs and a new line here, never a new digest for an old URI.
const PUBLISHED = {
  "ui://academy/app/1.0.0": "2ecfd83c528da1abbd1dc3fa7a7694b7b44039508a1b90ac9a576523ce6483cc",
  "ui://academy/app/1.1.0": "465fe8873d2f093d1b00aa8e45a1411f408e0e06c2ab70a9bcf51763eac32f97",
};
const readView = (name) => readFileSync(new URL(`../server/academy/${name}`, import.meta.url), "utf8");
// The version the tools link, and the one before it, which stays served.
const VIEW = readView("catalog-branded-widget.html");
const VIEW_V1 = readView("catalog-widget.html");

function mounted(env) {
  const app = new Hono();
  mountAcademyMcp(app, () => catalog, { ACADEMY_MCP: "on", ...env });
  return app;
}

let ipSeq = 0;
function appFetch(app) {
  const ip = `203.0.113.${(ipSeq++ % 250) + 1}`;
  return async (url, init) => {
    const headers = new Headers(init?.headers);
    headers.set("cf-connecting-ip", ip);
    return app.request(String(url), { ...init, headers });
  };
}

const ERAS = {
  legacy: async (app) => {
    const client = new V1Client({ name: "v1-synthetic", version: "0.0.0" });
    await client.connect(
      /** @type {any} */ (new V1Transport(new URL(`${ORIGIN}/mcp`), { fetch: appFetch(app) })),
    );
    return client;
  },
  modern: async (app) => {
    const client = new V2Client(
      { name: "v2-synthetic", version: "0.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(new V2Transport(new URL(`${ORIGIN}/mcp`), { fetch: appFetch(app) }));
    return client;
  },
};

/** @type {Array<[string, Record<string, string>]>} */
const CALLS = [
  ["academy_catalog", {}],
  ["academy_course", { courseId: "course-one" }],
  ["academy_course", { courseId: "ghost" }],
];

for (const [era, connect] of Object.entries(ERAS)) {
  describe(`catalogue view, ${era} era`, () => {
    test("flag off: no resource and no UI metadata", async () => {
      for (const value of [undefined, "off", "true", "ON", "1"]) {
        const env = { ACADEMY_MCP_APPS: value };
        const client = await connect(mounted(env));
        assert.equal(client.getServerCapabilities()?.resources, undefined);
        const { tools } = await client.listTools();
        assert.deepEqual(
          tools.map((t) => t._meta),
          [undefined, undefined],
        );
        await client.close();
      }
    });

    test("flag on: both tools link the one view and nothing else changes", async () => {
      const off = await connect(mounted({}));
      const on = await connect(mounted({ ACADEMY_MCP_APPS: "on" }));
      const before = (await off.listTools()).tools;
      const after = (await on.listTools()).tools;
      assert.deepEqual(after.map((t) => t.name).sort(), ["academy_catalog", "academy_course"]);
      for (const tool of after) {
        assert.equal(/** @type {any} */ (tool._meta)?.ui?.resourceUri, CATALOG_APP_URI);
        const { _meta, ...rest } = tool;
        assert.deepEqual(
          rest,
          before.find((t) => t.name === tool.name),
        );
      }
      assert.equal(on.getServerCapabilities()?.resources?.listChanged ?? false, era === "legacy");

      const { resources } = await on.listResources();
      assert.deepEqual(
        resources.map((r) => [r.uri, r.mimeType]),
        [
          [CATALOG_APP_V1_URI, CATALOG_APP_MIME],
          [CATALOG_APP_URI, CATALOG_APP_MIME],
        ],
      );
      const v1 = /** @type {any[]} */ ((await on.readResource({ uri: CATALOG_APP_V1_URI })).contents);
      assert.equal(v1.length, 1);
      assert.equal(v1[0].text, VIEW_V1);
      const contents = /** @type {any[]} */ ((await on.readResource({ uri: CATALOG_APP_URI })).contents);
      assert.equal(contents.length, 1);
      assert.equal(contents[0].mimeType, CATALOG_APP_MIME);
      assert.equal(contents[0].text, VIEW);
      const meta = {
        prefersBorder: true,
        csp: { connectDomains: [], resourceDomains: [], frameDomains: [], baseUriDomains: [] },
      };
      assert.deepEqual(contents[0]._meta?.ui, meta);
      for (const resource of resources) assert.deepEqual(/** @type {any} */ (resource)._meta?.ui, meta);
      for (const uri of [PROGRESS_WIDGET_URI, "ui://academy/app/9.9.9", "file:///etc/passwd"]) {
        await assert.rejects(on.readResource({ uri }), uri);
      }

      for (const [name, args] of CALLS) {
        const a = await off.callTool({ name, arguments: args });
        const b = await on.callTool({ name, arguments: args });
        assert.deepEqual(b.content, a.content, name);
        assert.deepEqual(b.structuredContent, a.structuredContent, name);
        assert.equal(b.isError, a.isError, name);
      }
      await off.close();
      await on.close();
    });
  });
}

describe("catalogue view, boundaries", () => {
  test("the view bytes are pinned to their URI", () => {
    assert.equal(createHash("sha256").update(VIEW).digest("hex"), PUBLISHED[CATALOG_APP_URI]);
    assert.equal(createHash("sha256").update(VIEW_V1).digest("hex"), PUBLISHED[CATALOG_APP_V1_URI]);
  });

  for (const [label, VIEW] of [
    ["1.1.0", readView("catalog-branded-widget.html")],
    ["1.0.0", readView("catalog-widget.html")],
  ])
    test(`the view ${label} is one self-contained document within budget`, () => {
      assert.match(VIEW, /^<!doctype html>/);
      assert.doesNotMatch(
        VIEW,
        /<script[^>]+src=|<link\b|<img\b|<iframe\b|@import|url\(|fetch\(|XMLHttpRequest|WebSocket|sendBeacon|EventSource|Worker\(|import\(|window\.open|innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|\s(src|href)=/,
      );
      // The only absolute URL is the site the "open" request names.
      assert.deepEqual(VIEW.match(/https?:\/\/[^"'\s)]+/g), ["https://academy.mctl.ai/"]);
      assert.ok(Buffer.byteLength(VIEW) <= 32 * 1024, `raw ${Buffer.byteLength(VIEW)}`);
      assert.ok(gzipSync(VIEW).length <= 10 * 1024, `gzip ${gzipSync(VIEW).length}`);
    });

  test("the request guards are the same with the view on", async () => {
    const app = new Hono();
    app.route("/mcp", createMcpRouter(catalog, { apps: true, rateMax: 3, expectedOrigin: () => ORIGIN }));
    const read = (headers = {}, method = "POST") =>
      app.request(`${ORIGIN}/mcp`, {
        method,
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "cf-connecting-ip": "198.51.100.200",
          ...headers,
        },
        ...(method === "POST"
          ? {
              body: JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                method: "resources/read",
                params: { uri: CATALOG_APP_URI },
              }),
            }
          : {}),
      });
    assert.equal((await read({}, "GET")).status, 405);
    assert.equal((await read({ authorization: "Bearer x" })).status, 400);
    assert.equal((await read({ cookie: "a=b" })).status, 400);
    assert.equal((await read({ origin: "https://evil.example" })).status, 403);
    assert.equal((await app.request(`${ORIGIN}/mcp/x`, { method: "POST" })).status, 404);
    const big = await app.request(`${ORIGIN}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": "198.51.100.201" },
      body: JSON.stringify({ pad: "x".repeat(9000) }),
    });
    assert.equal(big.status, 413);
    for (let i = 0; i < 3; i++) assert.equal((await read()).status, 200);
    assert.equal((await read()).status, 429);
  });

  test("the personal endpoint keeps its own view only", async () => {
    const previous = process.env.ACADEMY_MCP_APPS;
    process.env.ACADEMY_MCP_APPS = "on";
    try {
      const app = new Hono();
      mountPersonalMcp(app, {
        config: /** @type {any} */ ({ publicBaseUrl: ORIGIN, resource: `${ORIGIN}/mcp/me` }),
        verifier: {
          verify: async () => ({
            ok: true,
            rowId: "r1",
            authInfo: { token: "x", clientId: "c", scopes: [], extra: { userId: "u" } },
          }),
        },
        asServerMetadata: async () => ({}),
        catalog,
        getUserLatestAttemptsIn: async () => [],
      });
      const rpc = async (method) =>
        (
          await app.request(`${ORIGIN}/mcp/me`, {
            method: "POST",
            headers: {
              authorization: "Bearer good",
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {} }),
          })
        ).json();
      const { tools } = (await rpc("tools/list")).result;
      assert.deepEqual(
        tools.filter((t) => t._meta?.ui).map((t) => t.name),
        ["academy_get_progress"],
      );
      const { resources } = (await rpc("resources/list")).result;
      assert.deepEqual(
        resources.map((r) => r.uri),
        [PROGRESS_WIDGET_URI],
      );
    } finally {
      if (previous === undefined) delete process.env.ACADEMY_MCP_APPS;
      else process.env.ACADEMY_MCP_APPS = previous;
    }
  });

  test("the view flag without the endpoint refuses to boot", () => {
    for (const env of [{ ACADEMY_MCP_APPS: "on" }, { ACADEMY_MCP: "off", ACADEMY_MCP_APPS: "on" }]) {
      assert.throws(() => mountAcademyMcp(new Hono(), () => catalog, env), /requires ACADEMY_MCP=on/);
    }
    assert.equal(
      mountAcademyMcp(new Hono(), () => catalog, {}),
      false,
    );
  });
});
