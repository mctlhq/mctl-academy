import "./helpers/client-dist-fixture.mjs";
import { test } from "node:test";
import assert from "node:assert/strict";

// R16: with ACADEMY_MCP_AUTH off (the production state of 0.1.106) the
// connections surface does not exist and /api/sign-in-options is unchanged.
delete process.env.ACADEMY_MCP_AUTH;
delete process.env.ZITADEL_ISSUER;
const { app } = await import("../server/app.mjs");

test("R16 flag off: every method on /api/account/connections and below is the catch-all 404", async () => {
  for (const path of [
    "/api/account/connections",
    "/api/account/connections/x",
    "/api/account/connections/x/y",
  ]) {
    for (const method of ["GET", "DELETE", "POST", "PUT", "PATCH"]) {
      const res = await app.request(path, {
        method,
        headers: { Origin: "http://localhost:8080", "content-type": "text/plain" },
        body: method === "GET" || method === "DELETE" ? undefined : "x",
      });
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.deepEqual(await res.json(), { error: "not_found" }, `${method} ${path}`);
    }
  }
});

test("R16 flag off: /api/sign-in-options is exactly { zitadel }", async () => {
  const res = await app.request("/api/sign-in-options");
  assert.equal(res.status, 200);
  assert.equal(await res.text(), JSON.stringify({ zitadel: null }));
});

test("R16 flag off: the catch-all answers carry the same security headers as another unknown /api path", async () => {
  const control = await app.request("/api/__control__");
  const res = await app.request("/api/account/connections");
  for (const [k, v] of control.headers) {
    if (/^(content-security-policy|x-frame-options|x-content-type-options|referrer-policy)$/i.test(k)) {
      assert.equal(res.headers.get(k), v, k);
    }
  }
});
