import { getItem, setItem } from "./storage";
import { peekSignInOptions, readSignInOptions, type SignInOptionsRead } from "./signInOptions";

/**
 * Whether the server has the web practice sessions on (issue #709, A6, design.md "Rollout and rollback").
 *
 * The answer is an explicit boolean from GET /api/sign-in-options: `webPracticeSessions: true` when the flag
 * is on, absent when it is off. A failed read, a status that is not 200 and a body that cannot be read are
 * `unknown`, never "off": the caller shows an error with a retry and starts no local queue, because falling
 * back silently could post a practice answer to /api/attempts that the session path owns.
 *
 * One exception keeps a flag-off deployment working when that read fails (the screen made no such read
 * before): the last answer that was "off" is remembered in this browser (`lastKnownWebPracticeCapability`),
 * and the caller shows the flag-off screen only AFTER a read has failed, never before the read has returned:
 * until then nothing interactive is rendered, so no practice answer can be posted to /api/attempts while the
 * server may already have the flag on. A remembered "on" is never used in place of a read.
 *
 * The read is bounded: a request that has not answered within CAPABILITY_READ_TIMEOUT_MS is a failed read
 * (`unknown`), so a stalled connection ends in the same two outcomes as any other failure - the flag-off screen
 * for a browser that remembers "off", an error with a retry otherwise - and never in an endless loading frame.
 */
export type WebPracticeCapability = { status: "on" } | { status: "off" } | { status: "unknown" };

/** How long the screen waits for the options before it treats the read as failed. */
export const CAPABILITY_READ_TIMEOUT_MS = 8000;

const LAST_KNOWN_KEY = "academy.web-practice-capability.v1";

/** The last answer this browser read successfully ("on" or "off"), or null when it never did or the value is not one of them. */
export function lastKnownWebPracticeCapability(): "on" | "off" | null {
  const value = getItem(LAST_KNOWN_KEY);
  return value === "on" || value === "off" ? value : null;
}

function interpret(body: Record<string, unknown>): WebPracticeCapability {
  const flag = body.webPracticeSessions;
  if (flag === undefined) {
    setItem(LAST_KNOWN_KEY, "off");
    return { status: "off" };
  }
  if (flag !== true) return { status: "unknown" };
  setItem(LAST_KNOWN_KEY, "on");
  return { status: "on" };
}

/**
 * The answer the nav's read of this page load already carries, or null when no read has returned yet. It
 * starts no request.
 */
export function peekWebPracticeCapability(): WebPracticeCapability | null {
  const body = peekSignInOptions();
  return body ? interpret(body) : null;
}

/** The read, or a failed read once the time is up. The request itself is left alone: it keeps its own outcome. */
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

/**
 * Reads the capability. The options of this page load are reused when the nav already read them, so the
 * practice screen adds no request; `force` (a manual retry) asks again, even when an earlier read never answered.
 */
export async function readWebPracticeCapability({
  force = false,
}: { force?: boolean } = {}): Promise<WebPracticeCapability> {
  const read = await bounded(readSignInOptions({ reuse: !force, replace: force }));
  if (!read.ok) return { status: "unknown" };
  return interpret(read.body);
}
