import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Hono } from "hono";
import { loadAcademyCatalog } from "../server/academy/catalog.mjs";
import { createMcpRouter, mountAcademyMcp } from "../server/academy/mcp.mjs";
import { mountPersonalMcp } from "../server/academy/mcp-me.mjs";
import {
  MAX_LINES_PER_REQUEST,
  UI_EXTENSION_ID,
  clientLabel,
  describeMessage,
  isRequestLogEnabled,
  withMcpRequestLog,
  uiSupportOf,
} from "../server/academy/mcp-request-log.mjs";
import { PROGRESS_WIDGET_URI } from "../server/academy/progress-widget.mjs";
import { writeGeneratedFixture } from "./helpers/academy-generated-fixture.mjs";

// The mcp_request line: one per JSON-RPC message that reached an SDK on /mcp or
// /mcp/me, only with ACADEMY_MCP_REQUEST_LOG=on. No database for the routers: the bearer verifier and the attempt reader are
// doubles, so the identity of each token is under the test's control.
const ORIGIN = "http://localhost:8080";
const MODERN = "2026-07-28";
const generatedDir = writeGeneratedFixture();
const catalog = loadAcademyCatalog(generatedDir);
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

/**
 * Both endpoints. The request log is on unless `requestLog` is given; given as
 * undefined, the option is left out, which is the routers' default.
 * @param {{ requestLog?: boolean }} [options]
 */
function app(options = {}) {
  const requestLog = "requestLog" in options ? options.requestLog : true;
  const a = new Hono();
  mountPersonalMcp(a, {
    config: CONFIG,
    verifier,
    asServerMetadata: async () => ({}),
    catalog,
    getUserLatestAttemptsIn: async () => [],
    ...(requestLog === undefined ? {} : { requestLog }),
  });
  a.route(
    "/mcp",
    createMcpRouter(catalog, {
      expectedOrigin: () => ORIGIN,
      apps: true,
      ...(requestLog === undefined ? {} : { requestLog }),
    }),
  );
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

/** The same traffic as the tests below: every kind of message on both endpoints. */
async function traffic(a) {
  await post(a, "/mcp/me", initialize(UI_CAPS), { token: "bearer-cursor" });
  await post(a, "/mcp/me", call("academy_get_progress", { courseId: ARG_SENTINEL }), {
    token: "bearer-chatgpt",
  });
  await post(a, "/mcp/me", read(PROGRESS_WIDGET_URI), { token: "bearer-registered" });
  await post(
    a,
    "/mcp/me",
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { token: "bearer-cursor" },
  );
  await post(a, "/mcp", call("academy_catalog", {}));
}

describe("ACADEMY_MCP_REQUEST_LOG", () => {
  test("off, the default of both routers, writes no mcp_request line for any message", async () => {
    await traffic(app({ requestLog: undefined }));
    await traffic(app({ requestLog: false }));
    assert.deepEqual(lines(), []);
    assert.deepEqual(written, []);
  });

  test("on, the same traffic writes one line per message", async () => {
    await traffic(app());
    assert.equal(lines().length, 5);
  });

  test("only the exact value on enables it, on the anonymous mount too", async () => {
    for (const value of [undefined, "", "off", "ON", "true", "1", " on"]) {
      assert.equal(isRequestLogEnabled({ ACADEMY_MCP_REQUEST_LOG: value }), false, String(value));
    }
    assert.equal(isRequestLogEnabled({ ACADEMY_MCP_REQUEST_LOG: "on" }), true);
    const mounted = (env) => {
      const a = new Hono();
      mountAcademyMcp(a, () => catalog, { ACADEMY_MCP: "on", ...env });
      return a;
    };
    const anonymous = async (env) => {
      const from = written.length;
      await mounted(env).request("/mcp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          host: "localhost",
        },
        body: JSON.stringify(call("academy_catalog", {})),
      });
      return written.slice(from).filter((l) => l.includes('"msg":"mcp_request"')).length;
    };
    assert.equal(await anonymous({}), 0);
    assert.equal(await anonymous({ ACADEMY_MCP_REQUEST_LOG: "ON" }), 0);
    assert.equal(await anonymous({ ACADEMY_MCP_REQUEST_LOG: "on" }), 1);
  });
});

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

  test("a refusal answered as a result without isError is tool_error, a success is ok", async () => {
    // Control: drop the structuredContent.error check in outcomeOf (mcp-request-log.mjs).
    const out = [];
    const answer = (id, result) =>
      withMcpRequestLog(
        {
          endpoint: "/mcp/me",
          client: "registered",
          body: { jsonrpc: "2.0", id, method: "tools/call", params: { name: "academy_submit_answer" } },
          write: (l) => out.push(JSON.parse(l)),
        },
        async () => Response.json({ jsonrpc: "2.0", id, result }),
      );
    await answer(1, {
      content: [{ type: "text", text: '{"error":{"code":"stale_item"}}' }],
      structuredContent: { error: { code: "stale_item" }, snapshot: {} },
    });
    await answer(2, { content: [{ type: "text", text: "ok" }], structuredContent: { snapshot: {} } });
    assert.deepEqual(
      out.map((l) => l.status),
      ["tool_error", "ok"],
    );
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

// ---------------------------------------------------------------------------
// Boot, in processes of their own: server/app.mjs reads the flags at import.

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const PROBE = `
const { app } = await import("./server/app.mjs");
const res = await app.request("/mcp", {
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json, text/event-stream", host: "localhost" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
});
console.log("PROBE " + res.status);
process.exit(0);
`;

function boot(env) {
  const base = { ...process.env, NODE_ENV: "test" };
  for (const k of ["ACADEMY_MCP", "ACADEMY_MCP_AUTH", "ACADEMY_MCP_REQUEST_LOG", "PUBLIC_BASE_URL"])
    delete base[k];
  const r = spawnSync(
    process.execPath,
    ["--import", "./tests/helpers/client-dist-fixture.mjs", "--input-type=module", "-e", PROBE],
    {
      cwd: repoRoot,
      env: { ...base, ACADEMY_MCP_GENERATED_DIR: generatedDir, ...env },
      timeout: 30_000,
      encoding: "utf8",
    },
  );
  const out = (r.stdout + r.stderr).split("\n");
  assert.equal(r.status, 0, out.join("\n"));
  return {
    probe: out.find((l) => l.startsWith("PROBE ")),
    on: out.filter((l) => l === "[mcp] request log: on").length,
    ignored: out.filter((l) => l === "[boot] ACADEMY_MCP_REQUEST_LOG=on ignored: no MCP endpoint is mounted")
      .length,
    requests: out.filter((l) => l.includes('"msg":"mcp_request"')).length,
  };
}

const opt = { skip: !process.env.DATABASE_URL && "DATABASE_URL not set" };

describe("boot", () => {
  test("unset: boots, no boot line and no mcp_request line", opt, () => {
    assert.deepEqual(boot({ ACADEMY_MCP: "on" }), { probe: "PROBE 200", on: 0, ignored: 0, requests: 0 });
  });

  test("on: boots, one boot line and one mcp_request line", opt, () => {
    assert.deepEqual(boot({ ACADEMY_MCP: "on", ACADEMY_MCP_REQUEST_LOG: "on" }), {
      probe: "PROBE 200",
      on: 1,
      ignored: 0,
      requests: 1,
    });
  });

  test("on without any MCP endpoint: boots and warns once", opt, () => {
    assert.deepEqual(boot({ ACADEMY_MCP_REQUEST_LOG: "on" }), {
      probe: "PROBE 404",
      on: 0,
      ignored: 1,
      requests: 0,
    });
  });
});
