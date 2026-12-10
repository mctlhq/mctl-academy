// Operator script: create, disable and list public OAuth clients for the personal
// MCP endpoint, and remove the practice scopes from consents (revoke-practice).
// Run it inside the application container (DATABASE_URL comes from the
// environment only). It imports neither server/auth.mjs nor server/app.mjs and
// adds no HTTP route. See docs/mcp-oauth-request-fence.md, "OAuth clients".
//
// Exit codes: 0 created/unchanged/disabled/list, revoke-practice dry_run/done;
// 1 usage or validation; 2 not_found/conflict/refused_*; 3 incomplete sweep or
// incomplete revoke-practice; 4 preflight or database error.
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import pg from "pg";
import { dbSslConfig } from "../server/db-ssl.mjs";
import {
  ACTOR_RE,
  CLIENT_ID_RE,
  isUrlClientId,
  dbErrorSummary,
  validateCreateSpec,
} from "../server/academy/oauth-client-policy.mjs";
import { isIssuedDcrClientId } from "../server/academy/dcr.mjs";
import { revokePracticeScopes } from "../server/academy/practice-revoke.mjs";
import {
  SIGNED_QUERY_WINDOW_SECONDS,
  createClient,
  disableClient,
  listClients,
  preflight,
  resolveResource,
  waitForConnection,
} from "../server/academy/oauth-client-store.mjs";

const SCRIPT = `oauth-client@${JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version}`;

const OPTIONS = /** @type {const} */ ({
  "client-id": { type: "string" },
  name: { type: "string" },
  "redirect-uri": { type: "string", multiple: true },
  uri: { type: "string" },
  actor: { type: "string" },
  reason: { type: "string" },
  "dry-run": { type: "boolean" },
  apply: { type: "boolean" },
  json: { type: "boolean" },
});

/**
 * The options each command accepts. An option valid for another command is as
 * wrong as an unknown one: `disable --dry-run` must never run, because disable
 * has no preview and cannot be undone.
 */
const COMMAND_OPTIONS = {
  create: ["client-id", "name", "redirect-uri", "uri", "actor", "dry-run", "json"],
  disable: ["client-id", "actor", "reason", "json"],
  list: ["json"],
  // Dry run by default; only `--apply` writes. `--dry-run` is not an option here, so no run is ever both.
  "revoke-practice": ["actor", "apply", "json"],
};

/** Strict, so an unknown option, or one of another command, is an error. */
function parseCli(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    options: OPTIONS,
    allowPositionals: true,
    strict: true,
  });
  const [command, ...rest] = positionals;
  if (rest.length > 0) throw new Error("unexpected positional argument");
  if (!["create", "disable", "list", "revoke-practice"].includes(command ?? "")) {
    throw new Error("command must be create, disable, list or revoke-practice");
  }
  for (const name of Object.keys(values)) {
    if (!COMMAND_OPTIONS[command ?? ""].includes(name)) {
      throw new Error(`option --${name} is not valid for ${command}`);
    }
  }
  return { command, values };
}

function out(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}
function fail(code, error, extra = {}) {
  process.stderr.write(`${JSON.stringify({ error, ...extra })}\n`);
  process.exit(code);
}

let parsed;
try {
  parsed = parseCli(process.argv.slice(2));
} catch (err) {
  // The parseArgs message names only the offending option; never a value.
  fail(1, "usage", { detail: String(err.message).split("\n")[0].slice(0, 120) });
}
const { command } = parsed;
// parseArgs types every option as a union of all of them; this is the real shape.
const values =
  /** @type {{ "client-id"?: string, name?: string, uri?: string, actor?: string, reason?: string, "redirect-uri"?: string[], "dry-run"?: boolean, apply?: boolean, json?: boolean }} */ (
    /** @type {unknown} */ (parsed.values)
  );

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) fail(4, "database_url_not_set");

const pool = new pg.Pool({ connectionString: databaseUrl, ssl: dbSslConfig(), max: 2 });
pool.on("error", () => {});
let code = 0;
try {
  await waitForConnection(pool);
  const pre = await preflight(pool);
  if (!pre.ok) {
    process.stderr.write(`${JSON.stringify({ error: "preflight_failed", missing: pre.missing })}\n`);
    code = 4;
  } else if (command === "list") {
    const clients = await listClients(pool);
    out({ action: "list", script: SCRIPT, clients });
  } else if (command === "revoke-practice") {
    // The scope floor of issue #746: run before any rollback below the release that accepts the practice scopes.
    // It removes both practice scopes from every consent that holds one, and the narrowing trigger revokes that
    // pair's tokens; baseline scopes stay. Dry run unless --apply; repeat the applied run until `remaining` is 0.
    // Counts only.
    if (typeof values.actor !== "string" || !ACTOR_RE.test(values.actor)) {
      process.stderr.write(
        `${JSON.stringify({ error: "invalid_spec", detail: "actor is required and must be well-formed" })}\n`,
      );
      code = 1;
    } else {
      const apply = values.apply === true;
      const at = new Date();
      const r = await revokePracticeScopes(pool, { apply });
      const complete = r.remaining === 0 && r.failed === 0;
      out({
        action: "revoke-practice",
        result: apply ? (complete ? "done" : "incomplete") : "dry_run",
        actor: values.actor,
        at: at.toISOString(),
        script: SCRIPT,
        matched: r.matched,
        narrowed: r.narrowed,
        failed: r.failed,
        failedCodes: r.failedCodes,
        remaining: r.remaining,
      });
      code = !apply || complete ? 0 : 3;
    }
  } else if (command === "create") {
    const res = await resolveResource(pool, { publicBaseUrl: process.env.PUBLIC_BASE_URL });
    if ("problem" in res) {
      process.stderr.write(`${JSON.stringify({ error: "resource_refused", detail: res.problem })}\n`);
      code = 2;
    } else {
      const spec = validateCreateSpec(
        {
          clientId: values["client-id"],
          name: values.name,
          uri: values.uri,
          redirectUris: values["redirect-uri"],
          actor: values.actor,
        },
        { resource: res.resource },
      );
      if ("problem" in spec) {
        process.stderr.write(`${JSON.stringify({ error: "invalid_spec", detail: spec.problem })}\n`);
        code = 1;
      } else if (values["dry-run"]) {
        out({
          action: "create",
          clientId: spec.row.clientId,
          result: "dry_run",
          actor: spec.actor,
          script: SCRIPT,
          row: spec.row,
          link: spec.link,
        });
      } else {
        const at = new Date();
        const r = await createClient(pool, { ...spec, script: SCRIPT, now: at });
        out({
          action: "create",
          clientId: spec.row.clientId,
          result: r.result,
          actor: spec.actor,
          at: at.toISOString(),
          script: SCRIPT,
        });
        code = r.result === "created" || r.result === "unchanged" ? 0 : 2;
      }
    }
  } else if (command === "disable") {
    const clientId = values["client-id"];
    const reason = values.reason;
    if (
      typeof clientId !== "string" ||
      !(CLIENT_ID_RE.test(clientId) || isUrlClientId(clientId) || isIssuedDcrClientId(clientId)) ||
      typeof values.actor !== "string" ||
      !ACTOR_RE.test(values.actor)
    ) {
      process.stderr.write(
        `${JSON.stringify({ error: "invalid_spec", detail: "client id and actor are required and must be well-formed" })}\n`,
      );
      code = 1;
    } else if (
      typeof reason !== "string" ||
      reason.length < 1 ||
      reason.length > 200 ||
      [...reason].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)
    ) {
      process.stderr.write(
        `${JSON.stringify({ error: "invalid_spec", detail: "reason is required: one line, at most 200 characters" })}\n`,
      );
      code = 1;
    } else {
      const at = new Date();
      const r = await disableClient(pool, { clientId, actor: values.actor, reason, now: at });
      if (r.status === "not_found") {
        out({
          action: "disable",
          clientId,
          result: "not_found",
          actor: values.actor,
          at: at.toISOString(),
          script: SCRIPT,
        });
        code = 2;
      } else {
        out({
          action: "disable",
          clientId,
          result: r.status,
          actor: values.actor,
          at: at.toISOString(),
          script: SCRIPT,
          pairs: r.pairs,
          counts: r.counts,
          rerun_after: new Date(at.getTime() + SIGNED_QUERY_WINDOW_SECONDS * 1000).toISOString(),
        });
        code = r.status === "disabled" ? 0 : 3;
      }
    }
  }
} catch (err) {
  process.stderr.write(`${JSON.stringify({ error: "database_error", ...dbErrorSummary(err) })}\n`);
  code = 4;
} finally {
  await pool.end().catch(() => {});
}
process.exit(code);
