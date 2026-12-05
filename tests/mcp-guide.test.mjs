import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  MCP_HOSTS,
  MCP_ME_URL,
  MCP_PERSONAL_HOSTS,
  MCP_PERSONAL_TOOL,
  MCP_TOOLS,
  MCP_URL,
  MCP_GUIDE_PATH,
} from "../client/src/seo/mcpGuide.mjs";
import { MCP_ME_PATH } from "../server/academy/mcp-auth.mjs";
import { registerProgressTool } from "../server/academy/progress-tool.mjs";
import { createAcademyMcpServer, MCP_PATH } from "../server/academy/mcp.mjs";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

delete process.env.ACADEMY_MCP;
const { app } = await import("../server/app.mjs");

test("the guide's documented tools are exactly the tools the server registers", () => {
  const server = createAcademyMcpServer(loadAcademyCatalog(writeGeneratedFixture()));
  // @ts-ignore: the SDK keeps registrations on a private map; the names are what matters
  const registered = Object.keys(server._registeredTools).sort();
  assert.deepEqual(registered, MCP_TOOLS.map((t) => t.name).sort());
});

test("the guide URL is the endpoint path on the canonical origin", () => {
  assert.equal(MCP_URL, `https://academy.mctl.ai${MCP_PATH}`);
});

test("the personal guide names the real endpoint and tool", () => {
  assert.equal(MCP_ME_URL, `https://academy.mctl.ai${MCP_ME_PATH}`);
  const names = [];
  registerProgressTool(/** @type {any} */ ({ registerTool: (n) => names.push(n) }), /** @type {any} */ ({}));
  assert.deepEqual(names, [MCP_PERSONAL_TOOL.name]);
});

test("no host is marked verified without a recorded observed run", () => {
  const doc = readFileSync(new URL("../docs/mcp-public-launch.md", import.meta.url), "utf8");
  for (const h of MCP_HOSTS.filter((x) => x.status === "verified")) {
    assert.ok(doc.includes(`verified: ${h.id}`), `${h.id} marked verified without evidence in docs`);
  }
  for (const h of MCP_PERSONAL_HOSTS.filter((x) => x.status === "verified")) {
    assert.ok(doc.includes(`verified: personal-${h.id}`), `${h.id} (personal) lacks evidence in docs`);
  }
});

test("/mcp-guide: 200, indexable, own canonical, own title, content without JavaScript", async () => {
  const res = await app.request(MCP_GUIDE_PATH);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("x-robots-tag"), null);
  const html = await res.text();
  assert.match(html, /<link data-default="https:\/\/academy\.mctl\.ai\/" rel="canonical"/);
  assert.match(html, /href="https:\/\/academy\.mctl\.ai\/mcp-guide"/);
  assert.match(html, /<title>Connect via MCP · mctl academy<\/title>/);
  assert.match(html, /<noscript><main><h1>Connect MCTL Academy over MCP<\/h1>/);
  assert.ok(html.includes("academy_catalog") && html.includes("academy_course"));
  assert.ok(html.includes(MCP_URL));
  assert.ok(html.includes(MCP_ME_URL) && html.includes(MCP_PERSONAL_TOOL.name));
});

test("/mcp-guide is in the sitemap and /mcp is not a SPA page", async () => {
  const sitemap = readFileSync(new URL("../client/public/sitemap.xml", import.meta.url), "utf8");
  assert.ok(sitemap.includes("<loc>https://academy.mctl.ai/mcp-guide</loc>"));
  assert.ok(!sitemap.includes("https://academy.mctl.ai/mcp<"));
  assert.equal((await app.request("/mcp")).status, 404);
});
