import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

// The OAuth consent and login pages: served only while ACADEMY_MCP_AUTH=on.
process.env.ACADEMY_MCP = "on";
process.env.ACADEMY_MCP_AUTH = "on";
process.env.PUBLIC_BASE_URL = "http://localhost:8080";
process.env.BETTER_AUTH_URL = "http://localhost:8080";
process.env.ACADEMY_MCP_GENERATED_DIR = writeGeneratedFixture();

const { app } = await import("../server/app.mjs");
const { classifySpaPath } = await import("../server/spa.mjs");
const { FLAG_GATED_SPA_PATHS } = await import("../client/src/seo/spaRoutes.mjs");

const robots = (html) => html.match(/<meta\s+name="robots"\s+content="([^"]*)"/)?.[1];
const canonical = (html) => html.match(/<link[^>]*rel="canonical"[^>]*href="([^"]*)"/)?.[1];

test("flag on: /oauth/consent and /login are 200 SPA pages with noindex and their own canonical", async () => {
  for (const path of ["/oauth/consent", "/login"]) {
    const res = await app.request(`${path}?client_id=c&scope=x`);
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("x-robots-tag"), "noindex, follow", path);
    const html = await res.text();
    assert.match(html, /<div id="root"><\/div>/);
    assert.equal(robots(html), "noindex, follow", path);
    assert.equal(canonical(html), `https://academy.mctl.ai${path}`, path);
  }
});

test("flag on: the consent page keeps the CSP and X-Frame-Options unchanged", async () => {
  const consent = await app.request("/oauth/consent");
  const control = await app.request("/practice");
  const csp = consent.headers.get("content-security-policy");
  assert.equal(csp, control.headers.get("content-security-policy"));
  assert.match(csp, /frame-ancestors 'none'/);
  assert.match(csp, /form-action 'self'/);
  assert.equal(consent.headers.get("x-frame-options"), "DENY");
});

test("flag on: only the two gated paths are added; a sub-path is still a 404", async () => {
  assert.deepEqual([...FLAG_GATED_SPA_PATHS], ["/oauth/consent", "/login"]);
  assert.equal((await app.request("/oauth/consent/extra")).status, 404);
  assert.equal((await app.request("/oauth")).status, 404);
});

test("the sitemap lists neither page", () => {
  const sitemap = readFileSync(new URL("../client/public/sitemap.xml", import.meta.url), "utf8");
  assert.doesNotMatch(sitemap, /\/oauth|\/login/);
});

test("classifySpaPath treats extraPaths like static pages only when given", () => {
  assert.equal(classifySpaPath("/oauth/consent", []).kind, "not-found");
  assert.deepEqual(classifySpaPath("/OAuth/Consent/", [], ["/oauth/consent"]), {
    kind: "page",
    path: "/oauth/consent",
  });
});

test("analytics drop the query string, so a signed OAuth query never reaches a page view", () => {
  const html = readFileSync(new URL("../client/index.html", import.meta.url), "utf8");
  assert.match(html, /data-exclude-search="true"/);
});
