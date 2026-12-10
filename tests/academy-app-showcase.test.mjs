// First, before server/app.mjs: it decides which dist the app serves.
import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { Hono } from "hono";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

// Own file (own process): server/app.mjs reads the flags once, at import.
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_APPS = "on";
process.env.ACADEMY_WEB_APP_SHOWCASE = "on";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();
delete process.env.PUBLIC_BASE_URL;
const { app } = await import("../server/app.mjs");
const { CATALOG_APP_URI } = await import("../server/academy/catalog-widget.mjs");
const { CATALOG_APP_HTML } = await import("../server/academy/catalog-branded-widget.mjs");
const { APP_FRAME_PATH, inlineScripts, isShowcaseEnabled, mountAppFrame } =
  await import("../server/academy/app-frame.mjs");

test("showcase on: /api/mcp-status reports it with the endpoint it frames", async () => {
  assert.deepEqual(await (await app.request("/api/mcp-status")).json(), {
    catalog: true,
    personal: false,
    showcase: true,
  });
});

test("the frame serves the exact bytes of the MCP App resource, at its version", async () => {
  assert.equal(APP_FRAME_PATH, `/app-frame/catalog/${CATALOG_APP_URI.split("/").pop()}`);
  const res = await app.request(APP_FRAME_PATH);
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /^text\/html/);
  assert.equal(await res.text(), CATALOG_APP_HTML);
});

test("the client frames the same path the server serves", () => {
  const vue = readFileSync(new URL("../client/src/components/McpAppFrame.vue", import.meta.url), "utf8");
  assert.ok(vue.includes(`const FRAME_SRC = "${APP_FRAME_PATH}";`));
});

test("the frame has its own policy: sandboxed, no network, only the view's script, framable by this site only", async () => {
  const res = await app.request(APP_FRAME_PATH);
  const csp = res.headers.get("content-security-policy") ?? "";
  const directives = Object.fromEntries(
    csp.split(";").map((d) => {
      const [name, ...values] = d.trim().split(/\s+/);
      return [name, values.join(" ")];
    }),
  );
  assert.equal(directives["default-src"], "'none'");
  assert.equal(directives["frame-ancestors"], "'self'");
  assert.equal(directives.sandbox, "allow-scripts");
  assert.equal(directives["connect-src"], undefined, "connect-src must fall back to default-src 'none'");
  const scripts = inlineScripts(CATALOG_APP_HTML);
  assert.equal(scripts.length, 1, "the view has exactly one script element");
  const script = scripts[0];
  const hash = createHash("sha256").update(script, "utf8").digest("base64");
  assert.equal(directives["script-src"], `'sha256-${hash}'`);
  assert.equal(res.headers.get("x-frame-options"), "SAMEORIGIN");
  assert.match(res.headers.get("x-robots-tag") ?? "", /noindex/);
});

test("every other page keeps the site's policy: not framable at all", async () => {
  for (const path of ["/", "/mcp-guide", `${APP_FRAME_PATH}/x`, "/app-frame/catalog/0.9.0"]) {
    const res = await app.request(path);
    assert.match(res.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/, path);
    assert.equal(res.headers.get("x-frame-options"), "DENY", path);
  }
});

test("the flag gates the route, and requires the endpoint's view", () => {
  const bare = new Hono();
  assert.equal(mountAppFrame(bare, { ACADEMY_MCP_APPS: "on" }), false);
  assert.equal(isShowcaseEnabled({}), false);
  assert.equal(isShowcaseEnabled({ ACADEMY_WEB_APP_SHOWCASE: "true", ACADEMY_MCP_APPS: "on" }), false);
  assert.throws(() => isShowcaseEnabled({ ACADEMY_WEB_APP_SHOWCASE: "on" }), /requires ACADEMY_MCP_APPS=on/);
});

test("a same-origin page call of a frame tool is accepted by /mcp, as the home page makes it", async () => {
  const res = await app.request("/mcp", {
    method: "POST",
    headers: {
      origin: "http://localhost",
      host: "localhost",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "academy_catalog", arguments: {} },
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.ok(Array.isArray(body.result.structuredContent.courses));
});

test("every script element is found, however its tags are written", () => {
  assert.deepEqual(inlineScripts("<script>a</script>"), ["a"]);
  assert.deepEqual(inlineScripts('<SCRIPT type="module">b</SCRIPT >'), ["b"]);
  assert.deepEqual(inlineScripts("<script\n>c</script\t\n bar>"), ["c"]);
  assert.deepEqual(inlineScripts("<script>d</scriptx></script/>"), ["d</scriptx>"]);
  assert.deepEqual(inlineScripts("<scripts>no</scripts><script>e</script>"), ["e"]);
  assert.throws(() => inlineScripts("<script>open"), /not closed/);
});
