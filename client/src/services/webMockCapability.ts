import { getItem, setItem } from "./storage";
import { peekSignInOptions, readSignInOptions, type SignInOptionsRead } from "./signInOptions";
import { CAPABILITY_READ_TIMEOUT_MS } from "./webPracticeCapability";

/**
 * Whether the server has the web mock sessions on (issue #710, A7, PR2b): the same carrier and the same rules as
 * the web practice sessions (webPracticeCapability.ts, issue #709, A6), for the field `webMockSessions`.
 *
 * The answer is an explicit boolean of GET /api/sign-in-options: `webMockSessions: true` when the server runs
 * ACADEMY_MOCK_SESSIONS, absent when it does not. That body is the one the nav and the practice screen already
 * read in this page load, so the mock screen adds no request: `readSignInOptions({ reuse })` joins a read in
 * flight and reuses a body received earlier.
 *
 * A failed read, a status that is not 200, a body that cannot be read, a value that is not `true` and not
 * absent, and a read that has not answered within CAPABILITY_READ_TIMEOUT_MS are `unknown`, never "off": the
 * screen shows an error with a retry and starts no server mock (A6-D5). The one exception is the one A6 made
 * for practice, so that a deployment with the mock off does not depend on this read: the last answer that was
 * "off" is remembered in this browser, and the caller shows the old client mock only AFTER a read has failed,
 * never before the read has returned. A remembered "on" is never used in place of a read.
 */
export type WebMockCapability = { status: "on" } | { status: "off" } | { status: "unknown" };

const LAST_KNOWN_KEY = "academy.web-mock-capability.v1";

/** The last answer this browser read successfully ("on" or "off"), or null when it never did. */
export function lastKnownWebMockCapability(): "on" | "off" | null {
  const value = getItem(LAST_KNOWN_KEY);
  return value === "on" || value === "off" ? value : null;
}

function interpret(body: Record<string, unknown>): WebMockCapability {
  const flag = body.webMockSessions;
  if (flag === undefined) {
    setItem(LAST_KNOWN_KEY, "off");
    return { status: "off" };
  }
  if (flag !== true) return { status: "unknown" };
  setItem(LAST_KNOWN_KEY, "on");
  return { status: "on" };
}

/** The answer the nav's read of this page load already carries, or null when no read has returned yet. */
export function peekWebMockCapability(): WebMockCapability | null {
  const body = peekSignInOptions();
  return body ? interpret(body) : null;
}

function bounded(read: Promise<SignInOptionsRead>): Promise<SignInOptionsRead> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false }), CAPABILITY_READ_TIMEOUT_MS);
    const done = (result: SignInOptionsRead) => {
      clearTimeout(timer);
      resolve(result);
    };
    read.then(done, () => done({ ok: false }));
  });
}

/** Reads the capability; `force` (a manual retry) asks again, even when an earlier read never answered. */
export async function readWebMockCapability({
  force = false,
}: { force?: boolean } = {}): Promise<WebMockCapability> {
  const read = await bounded(readSignInOptions({ reuse: !force, replace: force }));
  if (!read.ok) return { status: "unknown" };
  return interpret(read.body);
}
