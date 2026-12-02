#!/usr/bin/env node
/**
 * Read-only smoke for the anonymous public MCP (issue #683).
 *
 *   node scripts/mcp-public-smoke.mjs [base-url]      # default http://localhost:8080
 *
 * Uses the official SDK client with no credentials, then checks the things
 * that must stay closed. Sends no cookies and no Authorization header, reads
 * no learner data, writes nothing. Exit 0 only when every check passes; an
 * unreachable server is a failure, never a pass.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const base = (process.argv[2] ?? "http://localhost:8080").replace(/\/+$/, "");
const results = [];
const check = (name, ok, detail = "") => {
  results.push(ok);
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`);
};

const FORBIDDEN = ["explanation", "correctAnswer", "correct_answer", "stem", "attempt", "email", "token"];

async function status(path, init) {
  try {
    return (await fetch(`${base}${path}`, init)).status;
  } catch (err) {
    return `unreachable (${err.message})`;
  }
}

const client = new Client({ name: "mctl-academy-public-smoke", version: "1.0.0" });
try {
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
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
    const text = JSON.stringify([cat, one]).toLowerCase();
    check("no answer or learner fields in output", !FORBIDDEN.some((f) => text.includes(f.toLowerCase())));
  }
} catch (err) {
  check("SDK client session", false, err.message);
} finally {
  await client.close().catch(() => {});
}

check("GET /mcp is 405 (stateless, POST only)", (await status("/mcp")) === 405);
check("/mcp/me is not served (404)", (await status("/mcp/me", { method: "POST" })) === 404);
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
  check(`${p} is 404`, (await status(p)) === 404);
}

process.exit(results.every(Boolean) ? 0 : 1);
