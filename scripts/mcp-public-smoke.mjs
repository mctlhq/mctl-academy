#!/usr/bin/env node
/**
 * Read-only smoke for the anonymous public MCP (issue #683).
 *
 *   node scripts/mcp-public-smoke.mjs [base-url] [--apps on|off] [--personal on|off]
 *   # default http://localhost:8080 --apps off --personal off
 *
 * --apps says whether ACADEMY_MCP_APPS is expected on (the MCP Apps view of
 * the two tools), --personal whether ACADEMY_MCP_AUTH is.
 *
 * Uses the official SDK client with no credentials, then checks the things
 * that must stay closed. Sends no cookies and no Authorization header, reads
 * no learner data, writes nothing. Exit 0 only when every check passes; an
 * unreachable server is a failure, never a pass.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  Client as ModernClient,
  StreamableHTTPClientTransport as ModernTransport,
} from "@modelcontextprotocol/client";

const args = process.argv.slice(2);
function expectation(flag) {
  const at = args.indexOf(flag);
  if (at === -1) return false;
  const [value] = args.splice(at, 2).slice(1);
  if (value !== "on" && value !== "off") {
    console.error(`${flag} takes "on" or "off"`);
    process.exit(2);
  }
  return value === "on";
}
const apps = expectation("--apps");
const personal = expectation("--personal");
const base = (args[0] ?? "http://localhost:8080").replace(/\/+$/, "");
const APP_URI = /^ui:\/\/academy\/app\/\d+\.\d+\.\d+$/;
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
};

// Exact key allowlists of the published projection (server/academy/catalog.mjs).
// Keys are checked, not text: titles and summaries legitimately contain words
// like "systems" or "token". Any key outside these sets fails the smoke.
const COURSE_KEYS = new Set(["id", "title", "summary", "available", "publishedQuestionCount"]);
// `mockAvailability` is present only while ACADEMY_MCP_MOCK_AVAILABILITY is on (counts only, issue #710).
const DETAIL_KEYS = new Set([...COURSE_KEYS, "domains", "mock", "mockAvailability"]);
const DOMAIN_KEYS = new Set(["id", "title", "weight", "publishedQuestionCount"]);
const MOCK_KEYS = new Set(["questionCount", "timeLimitMinutes"]);
const AVAILABILITY_KEYS = new Set([
  "available",
  "reason",
  "questionCount",
  "timeLimitMinutes",
  "discloseBankSize",
  "bankSize",
  "domains",
  "deficits",
]);
const AVAILABILITY_DOMAIN_KEYS = new Set(["domainId", "title", "need", "eligible"]);
const AVAILABILITY_DEFICIT_KEYS = new Set(["domainId", "need", "eligible"]);
// Absent with the flag off; with it on only the counts of the projection, never a question text or id.
const availabilityOk = (a) =>
  a === undefined ||
  (onlyKeys(a, AVAILABILITY_KEYS) &&
    Array.isArray(a.domains) &&
    a.domains.every((d) => onlyKeys(d, AVAILABILITY_DOMAIN_KEYS)) &&
    Array.isArray(a.deficits) &&
    a.deficits.every((d) => onlyKeys(d, AVAILABILITY_DEFICIT_KEYS)));
const onlyKeys = (obj, allowed) =>
  obj !== null && typeof obj === "object" && Object.keys(obj).every((k) => allowed.has(k));

async function status(path, init) {
  try {
    return (await fetch(`${base}${path}`, init)).status;
  } catch (err) {
    return `unreachable (${err.message})`;
  }
}

const client = new Client({ name: "mctl-academy-public-smoke", version: "1.0.0" });
/** The MCP Apps metadata and view, as one client of either era sees them. */
async function checkView(era, session) {
  const { tools } = await session.listTools();
  const links = tools.map((t) => t._meta?.ui?.resourceUri);
  if (!apps) {
    check(
      `${era}: no view metadata and no resources capability`,
      links.every((l) => l === undefined) && session.getServerCapabilities()?.resources === undefined,
    );
    return;
  }
  const uri = String(links[0]);
  check(
    `${era}: both tools link one versioned view`,
    links.length === 2 && APP_URI.test(uri) && links[1] === uri,
    uri,
  );
  const { resources } = await session.listResources();
  // Earlier versions of the view stay served for hosts that cached an older tool list. Any other view, such as the
  // personal dashboard or the practice session, must never be listed here.
  const uris = resources.map((r) => r.uri);
  check(
    `${era}: the only resources are versions of the linked view`,
    uris.includes(uri) && uris.every((u) => APP_URI.test(u)) && new Set(uris).size === uris.length,
    uris.join(","),
  );
  const { contents } = await session.readResource({ uri });
  const doc = /** @type {any} */ (contents[0]);
  check(
    `${era}: the view is an MCP App with no allowed origin`,
    doc.mimeType === "text/html;profile=mcp-app" &&
      /^<!doctype html>/.test(doc.text) &&
      doc._meta?.ui?.csp?.connectDomains?.length === 0 &&
      doc._meta?.ui?.csp?.resourceDomains?.length === 0,
  );
}

try {
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  await checkView("2025-11-25", client);
  check("initialize without credentials", true, JSON.stringify(client.getServerVersion()));
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  check(
    "tools/list is exactly academy_catalog + academy_course",
    names.join() === "academy_catalog,academy_course",
    names.join(),
  );
  check(
    "both tools are read-only",
    tools.every((t) => t.annotations?.readOnlyHint === true && t.annotations?.destructiveHint === false),
  );
  const cat = await client.callTool({ name: "academy_catalog", arguments: {} });
  const courses = /** @type {any} */ (cat.structuredContent)?.courses;
  check("academy_catalog returns courses", !cat.isError && Array.isArray(courses) && courses.length > 0);
  const id = Array.isArray(courses) ? courses.find((c) => c.available !== false)?.id : undefined;
  check("a course id is discoverable", typeof id === "string", String(id));
  if (typeof id === "string") {
    const one = await client.callTool({ name: "academy_course", arguments: { courseId: id } });
    check("academy_course returns the course", !one.isError);
    const detail = /** @type {any} */ (one.structuredContent);
    check(
      "output carries only allowlisted keys (no answer or learner fields)",
      courses.every((c) => onlyKeys(c, COURSE_KEYS)) &&
        onlyKeys(detail, DETAIL_KEYS) &&
        detail.domains.every((d) => onlyKeys(d, DOMAIN_KEYS)) &&
        onlyKeys(detail.mock, MOCK_KEYS) &&
        availabilityOk(detail.mockAvailability),
    );
  }
} catch (err) {
  check("SDK client session", false, err.message);
} finally {
  await client.close().catch(() => {});
}

const modern = new ModernClient(
  { name: "mctl-academy-public-smoke", version: "1.0.0" },
  { versionNegotiation: { mode: { pin: "2026-07-28" } } },
);
try {
  await modern.connect(new ModernTransport(new URL(`${base}/mcp`)));
  await checkView("2026-07-28", modern);
} catch (err) {
  check("2026-07-28 session", false, err.message);
} finally {
  await modern.close().catch(() => {});
}

check("GET /mcp is 405 (stateless, POST only)", (await status("/mcp")) === 405);
for (const p of personal ? ["/mcp/x"] : ["/mcp/me", "/mcp/me/", "/mcp//me", "/mcp/x"]) {
  for (const method of ["GET", "POST"]) {
    check(`${method} ${p} is not served (404)`, (await status(p, { method })) === 404);
  }
}
if (personal) {
  // The app answers 404 here, but the production edge merges the double slash,
  // so the request arrives as /mcp/me. Nothing else may come back.
  const merged = [await status("/mcp//me"), await status("/mcp//me", { method: "POST" })].join("/");
  check(
    "/mcp//me is not served, or is /mcp/me behind its token",
    ["404/404", "405/401"].includes(merged),
    merged,
  );
  for (const p of ["/mcp/me", "/mcp/me/"]) {
    check(`GET ${p} is 405`, (await status(p)) === 405);
    check(`POST ${p} without a token is 401`, (await status(p, { method: "POST" })) === 401);
  }
}
check(
  "Cookie header is refused (400)",
  (await status("/mcp", {
    method: "POST",
    headers: {
      cookie: "a=b",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: "{}",
  })) === 400,
);
try {
  const st = await (await fetch(`${base}/api/mcp-status`)).json();
  check(
    `/api/mcp-status is catalog:true, personal:${personal}`,
    st.catalog === true && st.personal === personal,
    JSON.stringify(st),
  );
} catch (err) {
  check("/api/mcp-status readable", false, err.message);
}
check(
  "Authorization header is refused (400)",
  (await status("/mcp", {
    method: "POST",
    headers: {
      authorization: "Bearer x",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: "{}",
  })) === 400,
);
check(
  "foreign Origin is refused (403)",
  (await status("/mcp", {
    method: "POST",
    headers: {
      origin: "https://evil.example",
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: "{}",
  })) === 403,
);
for (const p of [
  "/.well-known/oauth-protected-resource/mcp/me",
  "/.well-known/oauth-authorization-server/api/auth",
  "/oauth/consent",
]) {
  const expected = personal ? 200 : 404;
  check(`${p} is ${expected}`, (await status(p)) === expected);
}

process.exit(results.every(Boolean) ? 0 : 1);
