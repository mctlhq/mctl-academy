/**
 * Raw wire capture of /mcp/me and /mcp for the flag-off pin of
 * ACADEMY_MCP_DASHBOARD (#706). The bearer verifier, the attempt reader and
 * the index state are doubles and the catalogue is the generated test fixture,
 * so the bytes depend only on the server code and the SDKs. JSON-RPC ids and
 * attempt timestamps are fixed.
 *
 * tests/fixtures/mcp-dashboard-flag-off.json was generated from main at
 * 814771c, before the dashboard code existed. Regenerate it only when a change
 * is meant to alter what a server without the dashboard flag answers (an SDK
 * bump, a catalogue view or tool change), and say so in that PR. It was
 * regenerated when the tools gained `annotations.title`; only that field moved.
 * It was regenerated again when the catalogue tools started linking
 * ui://academy/app/1.1.0: only that link and the extra resource moved.
 * To regenerate:
 *
 *   node tests/helpers/mcp-dashboard-wire.mjs --write
 */
import { writeFileSync } from "node:fs";
import { Hono } from "hono";
import { loadAcademyCatalog } from "../../server/academy/catalog.mjs";
import { mountAcademyMcp } from "../../server/academy/mcp.mjs";
import { mountPersonalMcp } from "../../server/academy/mcp-me.mjs";
import { writeGeneratedFixture } from "./academy-generated-fixture.mjs";
import { isMainModule } from "../../scripts/lib/entry-point.mjs";

export const FLAG_OFF_FIXTURE = new URL("../fixtures/mcp-dashboard-flag-off.json", import.meta.url);

const ORIGIN = "http://localhost:8080";
const MODERN = "2026-07-28";
const catalog = loadAcademyCatalog(writeGeneratedFixture());

/** Bearer to identity. "anonymous" verifies but carries no learner. */
const USERS = { alice: "alice", broken: "broken", anonymous: undefined };

const verifier = {
  verify: async (token) =>
    Object.hasOwn(USERS, token)
      ? {
          ok: /** @type {const} */ (true),
          rowId: `row-${token}`,
          authInfo: { token: "redacted", clientId: "c", scopes: [], extra: { userId: USERS[token] } },
        }
      : { ok: /** @type {const} */ (false), status: 401, error: "invalid_token" },
};

/** The learner's latest attempts: what the reader double returns for "alice". */
export const ATTEMPTS = Object.freeze([
  Object.freeze({ questionId: "q-fixture0000001", correct: true, attemptedAt: "2026-01-01T00:00:00Z" }),
  Object.freeze({ questionId: "q-fixture0000002", correct: false, attemptedAt: "2026-01-02T00:00:00Z" }),
]);

const reader = async (userId) => {
  if (userId === "broken") throw new Error("synthetic read failure");
  return ATTEMPTS.map((attempt) => ({ ...attempt }));
};

/**
 * @param {{ apps?: string, indexState?: string, personal?: object }} options
 *   `personal` is spread into mountPersonalMcp's dependencies
 */
function mounted({ apps, indexState = "valid", personal = {} }) {
  const app = new Hono();
  mountPersonalMcp(app, {
    config: /** @type {any} */ ({ publicBaseUrl: ORIGIN, resource: `${ORIGIN}/mcp/me` }),
    verifier,
    asServerMetadata: async () => ({}),
    catalog,
    getUserLatestAttemptsIn: reader,
    attemptsIndexState: async () => indexState,
    ...personal,
  });
  mountAcademyMcp(app, () => catalog, { ACADEMY_MCP: "on", ACADEMY_MCP_APPS: apps });
  return app;
}

const tool = (name, args) => ["tools/call", { name, arguments: args }, name];
const read = (uri) => ["resources/read", { uri }, uri];

const COMMON = [
  [
    "initialize",
    { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "wire", version: "0" } },
  ],
  ["server/discover", {}],
  ["tools/list", {}],
  ["resources/list", {}],
  read("ui://mctl-academy/progress"),
  read("ui://academy/app/1.0.0"),
  read("ui://academy/dashboard/1.0.0"),
  tool("academy_catalog", {}),
  tool("academy_course", { courseId: "course-one" }),
  tool("academy_course", { courseId: "course-zzz" }),
  tool("academy_course", { courseId: "course-one", userId: "bob" }),
];

const PERSONAL = [
  tool("academy_get_progress", { courseId: "course-one" }),
  tool("academy_get_progress", { courseId: "course-two" }),
  tool("academy_get_progress", { courseId: "course-zzz" }),
  tool("academy_get_progress", { courseId: "course-one", userId: "bob" }),
  tool("academy_get_progress", {}),
];

let ipSeq = 0;

async function send(app, era, path, bearer, id, [method, params, name]) {
  const modern = era === "modern";
  const envelope = {
    "io.modelcontextprotocol/protocolVersion": MODERN,
    "io.modelcontextprotocol/clientInfo": { name: "wire", version: "0" },
    "io.modelcontextprotocol/clientCapabilities": {},
  };
  const res = await app.request(`${ORIGIN}${path}`, {
    method: "POST",
    headers: {
      host: "localhost:8080",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "cf-connecting-ip": `198.51.100.${(ipSeq++ % 250) + 1}`,
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(modern
        ? {
            "mcp-protocol-version": MODERN,
            "mcp-method": method,
            ...(name ? { "mcp-name": name } : {}),
          }
        : {}),
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method,
      params: modern ? { ...params, _meta: envelope } : params,
    }),
  });
  return { status: res.status, contentType: res.headers.get("content-type"), body: await res.text() };
}

/**
 * @param {{ personal?: object, apps?: Array<string | undefined>, appended?: Array<[string, object, string?]>, mount?: typeof mounted }} [options]
 *   `personal` goes to every mountPersonalMcp call; `appended` requests are
 *   sent to both endpoints after every request above, so no earlier key moves;
 *   `mount` gives the application of one configuration, by default the two
 *   routers over the doubles above
 * @returns {Promise<Record<string, { status: number, contentType: string | null, body: string }>>}
 */
export async function captureWire({
  personal,
  apps = [undefined, "on"],
  appended = [],
  mount = mounted,
} = {}) {
  /** @type {Record<string, { status: number, contentType: string | null, body: string }>} */
  const out = {};
  // The unavailable results below write the tool's fixed error line.
  const error = console.error;
  console.error = () => {};
  try {
    for (const era of ["legacy", "modern"]) {
      let id = 0;
      const record = async (label, app, path, bearer, request) => {
        id += 1;
        const key = `${era} ${label} #${id} ${request[0]} ${request[2] ?? ""}`.trim();
        out[key] = await send(app, era, path, bearer, id, request);
      };
      for (const value of apps) {
        const app = mount({ apps: value, personal });
        for (const request of COMMON) {
          await record(`/mcp apps=${value ?? "unset"}`, app, "/mcp", undefined, request);
        }
      }
      const app = mount({ personal });
      for (const request of [...COMMON, ...PERSONAL]) {
        await record("/mcp/me", app, "/mcp/me", "alice", request);
      }
      const progress = tool("academy_get_progress", { courseId: "course-one" });
      await record("/mcp/me failed read", app, "/mcp/me", "broken", progress);
      await record("/mcp/me no learner", app, "/mcp/me", "anonymous", progress);
      await record("/mcp/me no bearer", app, "/mcp/me", undefined, progress);
      await record("/mcp/me bad bearer", app, "/mcp/me", "nobody", progress);
      const invalid = mount({ indexState: "invalid", personal });
      await record("/mcp/me invalid index", invalid, "/mcp/me", "alice", progress);
      for (const request of appended) {
        for (const value of apps) {
          const anonymous = mount({ apps: value, personal });
          await record(`/mcp apps=${value ?? "unset"}`, anonymous, "/mcp", undefined, request);
        }
        await record("/mcp/me", app, "/mcp/me", "alice", request);
      }
    }
  } finally {
    console.error = error;
  }
  return out;
}

if (isMainModule(import.meta.url)) {
  if (process.argv[2] !== "--write") {
    console.error("usage: node tests/helpers/mcp-dashboard-wire.mjs --write");
    process.exit(2);
  }
  writeFileSync(FLAG_OFF_FIXTURE, JSON.stringify(await captureWire(), null, 2) + "\n");
}
