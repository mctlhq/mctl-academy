import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { createMcpRouter } from "../server/academy/mcp.mjs";
import { mountPersonalMcp } from "../server/academy/mcp-me.mjs";
import {
  MAX_LINES_PER_REQUEST,
  UI_EXTENSION_ID,
  clientLabel,
  describeMessage,
  withMcpRequestLog,
  uiSupportOf,
} from "../server/academy/mcp-request-log.mjs";
import { PROGRESS_WIDGET_URI } from "../server/academy/progress-widget.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

// The mcp_request line: one per JSON-RPC message that reached an SDK on /mcp or
// /mcp/me. No database: the bearer verifier and the attempt reader are
// doubles, so the identity of each token is under the test's control.
const ORIGIN = "http://localhost:8080";
const MODERN = "2026-07-28";
const catalog = loadAcademyCatalog(writeGeneratedFixture());
const CONFIG = /** @type {any} */ ({ publicBaseUrl: ORIGIN, resource: `${ORIGIN}/mcp/me` });

// What must never reach a line: the learner's id (shaped like an e-mail so
// either leak is caught), the bearer, and an argument value.
const LEARNER = "learner-7f3a@example.com";
const ARG_SENTINEL = "arg-sentinel-c41e";
const CURSOR = "https://cursor.com/oauth/mcp-client.json";
const CHATGPT = "https://chatgpt.com/oauth/client.json";
const TOKENS = {
  "bearer-cursor": CURSOR,
  "bearer-chatgpt": CHATGPT,
  "bearer-registered": "pilot-client",
  "bearer-untrusted-url": "https://evil.example/oauth/client.json",
};

const verifier = {
  verify: async (token) =>
    Object.hasOwn(TOKENS, token)
      ? {
          ok: true,
          rowId: `row-${token}`,
          authInfo: { token: "redacted", clientId: TOKENS[token], scopes: [], extra: { userId: LEARNER } },
        }
      : { ok: false, status: 401, error: "invalid_token" },
};

function app() {
  const a = new Hono();
  mountPersonalMcp(a, {
    config: CONFIG,
    verifier,
    asServerMetadata: async () => ({}),
    catalog,
    getUserLatestAttemptsIn: async () => [],
  });
  a.route("/mcp", createMcpRouter(catalog, { expectedOrigin: () => ORIGIN, apps: true }));
  return a;
}

let ipSeq = 0;
const post = (a, path, body, { token, headers = {} } = /** @type {any} */ ({})) =>
  a.request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": `198.51.100.${(ipSeq++ % 250) + 1}`,
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });

const UI_CAPS = { extensions: { [UI_EXTENSION_ID]: { mimeTypes: ["text/html;profile=mcp-app"] } } };
const initialize = (capabilities = {}, clientInfo = { name: "grok", version: "1.2.3" }) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: { protocolVersion: "2025-06-18", capabilities, clientInfo },
});
const call = (name, args, id = 2) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name, arguments: args },
});
const read = (uri) => ({ jsonrpc: "2.0", id: 3, method: "resources/read", params: { uri } });

/** @type {string[]} */
let written;
let realLog;
beforeEach(() => {
  written = [];
  realLog = console.log;
  console.log = (...args) => written.push(args.map(String).join(" "));
});
afterEach(() => {
  console.log = realLog;
  // Nothing private in anything written by any test of this file.
  for (const line of written) {
    for (const secret of [LEARNER, "learner-7f3a", ARG_SENTINEL, ...Object.keys(TOKENS)]) {
      assert.ok(!line.includes(secret), `${secret} reached a log line: ${line}`);
    }
  }
});

/** The mcp_request lines written so far, parsed. */
const lines = () => written.filter((l) => l.includes('"msg":"mcp_request"')).map((l) => JSON.parse(l));

describe("mcp_request on /mcp/me", () => {
  test("initialize from a host with MCP Apps logs the handshake and the CIMD client", async () => {
    const res = await post(app(), "/mcp/me", initialize(UI_CAPS), { token: "bearer-cursor" });
    assert.equal(res.status, 200);
    const [line, ...rest] = lines();
    assert.deepEqual(rest, []);
    const { ms, ...fields } = line;
    assert.equal(typeof ms, "number");
    assert.deepEqual(fields, {
      level: "info",
      msg: "mcp_request",
      endpoint: "/mcp/me",
      client: CURSOR,
      method: "initialize",
      protocol_version: "2025-06-18",
      client_name: "grok",
      client_version: "1.2.3",
      ui_extension: true,
      extensions: [UI_EXTENSION_ID],
      status: "ok",
    });
  });

  test("initialize without the extension says so, and keeps only the keys of other extensions", async () => {
    const caps = { extensions: { "x.example/other": { secret: ARG_SENTINEL } } };
    await post(app(), "/mcp/me", initialize(caps), { token: "bearer-chatgpt" });
    const [line] = lines();
    assert.equal(line.client, CHATGPT);
    assert.equal(line.ui_extension, false);
    assert.deepEqual(line.extensions, ["x.example/other"]);
  });

  test("an extension declared without the view MIME type is not MCP Apps support", async () => {
    const caps = { extensions: { [UI_EXTENSION_ID]: { mimeTypes: ["text/plain"] } } };
    await post(app(), "/mcp/me", initialize(caps), { token: "bearer-cursor" });
    assert.equal(lines()[0].ui_extension, false);
    assert.deepEqual(lines()[0].extensions, [UI_EXTENSION_ID]);
  });

  test("tools/call logs the tool name and the outcome, never an argument", async () => {
    const a = app();
    await post(a, "/mcp/me", call("academy_get_progress", { courseId: ARG_SENTINEL }), {
      token: "bearer-cursor",
    });
    await post(a, "/mcp/me", call("academy_catalog", {}), { token: "bearer-cursor" });
    const logged = lines().map(({ method, tool, status }) => ({ method, tool, status }));
    assert.deepEqual(logged, [
      { method: "tools/call", tool: "academy_get_progress", status: logged[0].status },
      { method: "tools/call", tool: "academy_catalog", status: "ok" },
    ]);
    assert.match(logged[0].status, /^(tool_error|rpc_error)$/);
    // afterEach checks that ARG_SENTINEL is in no line.
  });

  test("resources/read logs a ui:// view and no other URI", async () => {
    const a = app();
    await post(a, "/mcp/me", read(PROGRESS_WIDGET_URI), { token: "bearer-cursor" });
    await post(a, "/mcp/me", read(`https://example.com/${ARG_SENTINEL}`), { token: "bearer-cursor" });
    const [view, other] = lines();
    assert.equal(view.resource, PROGRESS_WIDGET_URI);
    assert.equal(view.status, "ok");
    assert.equal(other.method, "resources/read");
    assert.equal("resource" in other, false);
  });

  test("a registered client and an untrusted URL client are both `registered`", async () => {
    const a = app();
    await post(a, "/mcp/me", initialize(), { token: "bearer-registered" });
    await post(a, "/mcp/me", initialize(), { token: "bearer-untrusted-url" });
    assert.deepEqual(
      lines().map((l) => l.client),
      ["registered", "registered"],
    );
    assert.ok(!written.join("\n").includes("pilot-client"));
    assert.ok(!written.join("\n").includes("evil.example"));
  });

  test("a refusal before the SDK writes api_response and no mcp_request", async () => {
    const a = app();
    assert.equal((await post(a, "/mcp/me", initialize())).status, 401);
    assert.equal((await post(a, "/mcp/me", initialize(), { token: "bearer-unknown" })).status, 401);
    assert.deepEqual(lines(), []);
    assert.equal(written.filter((l) => l.includes('"msg":"api_response"')).length, 2);
  });

  test("a notification is logged as accepted", async () => {
    const a = app();
    await post(
      a,
      "/mcp/me",
      { jsonrpc: "2.0", method: "notifications/initialized" },
      { token: "bearer-cursor" },
    );
    assert.deepEqual(
      lines().map(({ method, status }) => ({ method, status })),
      [{ method: "notifications/initialized", status: "accepted" }],
    );
  });

  test("a 2026-07-28 server/discover logs the handshake from its envelope", async () => {
    const res = await post(
      app(),
      "/mcp/me",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientInfo": { name: "modern-host", version: "9" },
            "io.modelcontextprotocol/clientCapabilities": UI_CAPS,
          },
        },
      },
      {
        token: "bearer-chatgpt",
        headers: {
          accept: "application/json",
          "mcp-protocol-version": MODERN,
          "mcp-method": "server/discover",
        },
      },
    );
    assert.equal(res.status, 200);
    const [line] = lines();
    assert.deepEqual(
      [line.method, line.protocol_version, line.client_name, line.ui_extension, line.status],
      ["server/discover", MODERN, "modern-host", true, "ok"],
    );
  });
});

describe("mcp_request on /mcp", () => {
  test("the anonymous endpoint logs the client as anonymous", async () => {
    await post(app(), "/mcp", call("academy_catalog", {}));
    const [line] = lines();
    assert.deepEqual(
      [line.endpoint, line.client, line.tool, line.status],
      ["/mcp", "anonymous", "academy_catalog", "ok"],
    );
  });

  test("a refused request writes no mcp_request", async () => {
    await post(app(), "/mcp", initialize(), { headers: { cookie: "a=b" } });
    assert.deepEqual(lines(), []);
  });
});

describe("the fields, from a request a client controls", () => {
  test("free text loses control characters and is cut to 64; other strings must be code-shaped", () => {
    const fields = describeMessage(
      initialize(
        {},
        { name: `evil\n{"msg":"forged"}\t${"x".repeat(100)}`, version: /** @type {any} */ (42) },
      ),
    );
    assert.equal(fields.client_name.length, 64);
    assert.doesNotMatch(fields.client_name, /[\n\t]/);
    assert.equal(fields.client_version, "none");
    assert.deepEqual(describeMessage(call("a b\nc", {})), { method: "tools/call", tool: "unprintable" });
    assert.deepEqual(describeMessage({ jsonrpc: "2.0", id: 1, method: "x".repeat(65) }), {
      method: "unprintable",
    });
    assert.deepEqual(describeMessage(read("ui://x/\n")), {
      method: "resources/read",
      resource: "ui:unprintable",
    });
    assert.deepEqual(describeMessage({ jsonrpc: "2.0", id: 1, result: {} }), { method: "(response)" });
    assert.deepEqual(describeMessage("junk"), { method: "(invalid)" });
  });

  test("extension keys are capped and unprintable keys are replaced", () => {
    const extensions = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`k${i}`, {}]));
    extensions["bad key"] = {};
    const ui = uiSupportOf({ extensions });
    assert.equal(ui.extensions.length, 8);
    assert.equal(uiSupportOf({ extensions: { "bad key": {} } }).extensions[0], "unprintable");
    assert.deepEqual(uiSupportOf(undefined), { uiExtension: false, extensions: [] });
  });

  test("only a trusted CIMD URL is logged as the client", () => {
    assert.equal(clientLabel(CURSOR), CURSOR);
    assert.equal(clientLabel(CHATGPT), CHATGPT);
    assert.equal(clientLabel("pilot-client"), "registered");
    assert.equal(clientLabel(`${CURSOR}?u=${LEARNER}`), "registered");
    assert.equal(clientLabel(undefined), "registered");
  });

  test("a batch longer than the cap writes the cap and one line counting the rest", async () => {
    const batch = Array.from({ length: MAX_LINES_PER_REQUEST + 3 }, () => ({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    }));
    const out = [];
    await withMcpRequestLog(
      { endpoint: "/mcp", client: "anonymous", body: batch, write: (l) => out.push(JSON.parse(l)) },
      async () => new Response(null, { status: 202 }),
    );
    assert.equal(out.length, MAX_LINES_PER_REQUEST + 1);
    assert.ok(out.slice(0, -1).every((l) => l.status === "accepted"));
    assert.deepEqual([out.at(-1).status, out.at(-1).skipped], ["not_logged", 3]);
  });
});
