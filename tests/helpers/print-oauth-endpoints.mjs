// Prints the paths of the endpoints the registered oauthProvider plugin adds,
// sorted, as JSON. Run with the flag on (see scripts/gen-auth-fixtures.mjs).
import { auth } from "../../server/auth.mjs";

/** @type {any} */
const plugin = auth.options.plugins.find((p) => p.id === "oauth-provider");
if (!plugin) throw new Error("oauth-provider plugin is not registered");
const rows = Object.values(plugin.endpoints).map(
  (e) => `${[].concat(e.options?.method ?? "*").join(",")} ${e.path}`,
);
process.stdout.write(JSON.stringify(rows.sort(), null, 2) + "\n");
process.exit(0);
