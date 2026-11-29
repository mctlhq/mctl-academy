import { test } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { requireSameOrigin } from "../server/middleware/csrf.mjs";

const app = new Hono();
app.post("/x", requireSameOrigin, (c) => c.json({ ok: true }));
const post = (url, headers) => app.request(url, { method: "POST", headers });

async function withBase(value, fn) {
  const saved = process.env.PUBLIC_BASE_URL;
  if (value === undefined) delete process.env.PUBLIC_BASE_URL;
  else process.env.PUBLIC_BASE_URL = value;
  try {
    await fn();
  } finally {
    if (saved === undefined) delete process.env.PUBLIC_BASE_URL;
    else process.env.PUBLIC_BASE_URL = saved;
  }
}

test("unset base URL: Host-derived origin is never trusted", () =>
  withBase(undefined, async () => {
    const res = await post("http://evil.example/x", { host: "evil.example", origin: "http://evil.example" });
    assert.equal(res.status, 403);
  }));

test("unset base URL: loopback origin is accepted", () =>
  withBase(undefined, async () => {
    const res = await post("http://localhost/x", { origin: "http://localhost:5173" });
    assert.equal(res.status, 200);
  }));

test("configured base URL is normalised", () =>
  withBase("https://Academy.Example/", async () => {
    assert.equal((await post("http://h/x", { origin: "https://academy.example" })).status, 200);
    assert.equal((await post("http://h/x", { origin: "https://other.example" })).status, 403);
  }));

test("unparseable base URL rejects any Origin", () =>
  withBase("not a url", async () => {
    assert.equal((await post("http://h/x", { origin: "http://localhost" })).status, 403);
  }));

test("cross-site Fetch Metadata is rejected; no headers pass", () =>
  withBase(undefined, async () => {
    assert.equal((await post("http://localhost/x", { "sec-fetch-site": "cross-site" })).status, 403);
    assert.equal((await post("http://localhost/x", {})).status, 200);
  }));
