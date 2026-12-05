import { Hono } from "hono";
import { auth, authPool } from "../auth.mjs";
import { requireSameOrigin } from "../middleware/csrf.mjs";
import { withConflictRetry } from "../academy/conflict-retry.mjs";

/**
 * DELETE /api/account - Self-service account deletion (GDPR Art 17).
 *
 * Deliberately not better-auth's own authClient.deleteUser(): that flow
 * requires email verification by default (sendDeleteAccountVerification),
 * which this app has no infrastructure for. Also not auth.api.removeUser —
 * that is part of the admin plugin, gated on an admin role, and designed for
 * an operator acting on another user's account, not this self-only case.
 *
 * Deleting the "user" row directly is safe and sufficient: session and
 * account both have ON DELETE CASCADE to it (better-auth's own schema), and
 * attempts.user_id / question_reports.reporter_user_id both cascade too, per
 * the FKs added in migrations/1754607600000_better-auth-schema.mjs.
 */
export function createAccountRouter({
  pool = authPool,
  getSession = (headers) => auth.api.getSession({ headers }),
  retries = 1,
} = {}) {
  const accountRouter = new Hono();
  accountRouter.delete("/", requireSameOrigin, async (c) => {
    const session = await getSession(c.req.raw.headers);
    if (!session?.user?.id) {
      return c.json({ error: "Authentication required" }, 401);
    }

    try {
      // A deadlock with a sign-out or a token sweep rolls this statement back;
      // repeating it is safe (#666).
      await withConflictRetry(
        "account-delete",
        () => pool.query('DELETE FROM "user" WHERE id = $1', [session.user.id]),
        retries,
      );
    } catch (err) {
      console.error("[account] deletion failed:", err?.code || err?.message);
      return c.json({ error: "account_deletion_failed" }, 500);
    }

    return c.json({ success: true, message: "Account deleted." });
  });
  return accountRouter;
}

export const accountRouter = createAccountRouter();
