import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

// With ACADEMY_MCP_AUTH off the consent and login pages do not exist.
delete process.env.ACADEMY_MCP_AUTH;
const { app } = await import("../server/app.mjs");

test("flag off: /oauth/consent and /login answer 404 with noindex", async () => {
  for (const path of ["/oauth/consent", "/login", "/oauth/consent?client_id=c&scope=x"]) {
    const res = await app.request(path);
    assert.equal(res.status, 404, path);
    assert.match(res.headers.get("x-robots-tag") ?? "", /^noindex/, path);
    assert.match(await res.text(), /<div id="root"><\/div>/, path);
  }
});

test("flag off: existing pages are unchanged", async () => {
  for (const path of ["/", "/practice", "/dashboard"]) {
    assert.equal((await app.request(path)).status, 200, path);
  }
});
