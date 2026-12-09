/**
 * Who a practice pilot switch is on for (issue #746). One list per switch, as the privileged-role allowlists of
 * server/allowlist.mjs: comma-separated GitHub logins, compared case-insensitively with the signed-in user's
 * `githubLogin`. `*` means every account, which is the same as the global switch and is a separate owner decision.
 * An entry with a `:` (a provider prefix, or anything this parser does not know) is ignored and so fails shut; no
 * entry, an unset or an empty variable is nobody. Pure: no I/O.
 *
 * Superseded: only the web switch (server/app.mjs) still reads this, until it moves to
 * ACADEMY_WEB_PRACTICE_SESSIONS_USERS and parseWebPracticeUsers in ./pilot-config.mjs. The MCP pilot never uses it.
 *
 * @param {string | undefined} raw
 * @returns {{ everyone: boolean, logins: Set<string>, ignored: number }}
 */
export function parsePilotAccounts(raw) {
  const logins = new Set();
  let everyone = false;
  let ignored = 0;
  for (const entry of (raw || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean)) {
    if (entry === "*") everyone = true;
    else if (entry.includes(":") || /\s/.test(entry)) ignored += 1;
    else logins.add(entry.toLowerCase());
  }
  return { everyone, logins, ignored };
}

/** Whether any account can be on the list: a switch that is configured at all. */
export const pilotConfigured = (/** @type {ReturnType<typeof parsePilotAccounts>} */ list) =>
  list.everyone || list.logins.size > 0;

/**
 * @param {ReturnType<typeof parsePilotAccounts>} list
 * @param {{ id?: string, githubLogin?: string | null } | null | undefined} user the session user
 */
export function isPilotAccount(list, user) {
  if (!user?.id) return false;
  if (list.everyone) return true;
  return typeof user.githubLogin === "string" && list.logins.has(user.githubLogin.toLowerCase());
}
