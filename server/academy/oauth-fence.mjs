/**
 * The request stamp the database fence of migration
 * 1755400000000_oauth-request-fence checks (issue #661). Pure: no I/O and no
 * better-auth import. See docs/mcp-oauth-request-fence.md.
 */
/** Revision of the request-fence migration this code carries. */
export const FENCE_REVISION = "1755400000000";

const CODE_IDENTIFIER_RE = /^[A-Za-z0-9_-]{43}$/;
const CODE_PREFIX = '{"type":"authorization_code",';
const STAMP_RE = /^[0-9a-f-]{36}\/\d+:\d+:(\d+(,\d+)*)?$/;

/**
 * Whether a request on this path can write a consent or an authorization code.
 * @param {string} relPath pathname without /api/auth and without trailing
 *   slashes. Percent-encoding is not decoded: such a spelling gets no stamp, and
 *   the database then refuses what it would write.
 */
export function needsFence(relPath) {
  return (
    relPath === "/oauth2/authorize" ||
    relPath === "/oauth2/consent" ||
    relPath === "/oauth2/continue" ||
    relPath.startsWith("/callback/") ||
    relPath.startsWith("/sign-in/")
  );
}

/** The shape of a code row: the WHEN clause of the database trigger. */
export function isAuthorizationCodeRow(data) {
  return (
    typeof data?.identifier === "string" &&
    CODE_IDENTIFIER_RE.test(data.identifier) &&
    typeof data.value === "string" &&
    data.value.startsWith(CODE_PREFIX)
  );
}

/** Appends the stamp as the last member, leaving every earlier byte unchanged. */
export function stampCodeValue(value, stamp) {
  if (!STAMP_RE.test(stamp) || !value.endsWith("}")) throw new Error("cannot stamp authorization code");
  return `${value.slice(0, -1)},"academy_fence":"${stamp}"}`;
}

/**
 * Declares oauthConsent.academyFence, so the provider's own adapter create and
 * update carry the stamp in the same statement as the write they fence.
 * @param {() => string | undefined} currentStamp
 */
export function oauthFencePlugin(currentStamp) {
  const field = () => currentStamp() ?? null;
  return /** @type {const} */ ({
    id: "academy-oauth-fence",
    schema: {
      oauthConsent: {
        fields: {
          academyFence: {
            type: "string",
            required: false,
            input: false,
            returned: false,
            defaultValue: field,
            onUpdate: field,
          },
        },
      },
    },
  });
}
