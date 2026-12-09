/**
 * The disclosure sentences of the personal MCP grant. The consent page renders
 * these constants and PRIVACY.md ("Connected MCP apps" section) states the same
 * sentences; client/src/content/__tests__/consentCopy.test.ts fails when they
 * drift apart. Draft text: the owner approves the exact copy.
 */
export const COPY_READS =
  "It can read counts only: how many questions you attempted, got right and have not seen, overall and per domain, for one course at a time. Only attempts saved to your account are counted.";

export const COPY_CANNOT_READ =
  "It cannot read your answers, the questions, your e-mail address, your name or any account id.";

export const COPY_LEAVES_ACADEMY =
  "What it reads leaves Academy. The app's own terms then apply, and it may pass the data to its AI model provider.";

/** Shown only when a practice scope is requested (issue #746): the grant reaches questions and answers. */
export const COPY_PRACTICE_READS =
  "It can read your practice sessions: the question you are on and its options, and after you answer the correct option, the explanations and the source titles and links.";

/** Shown only when the practice write scope is requested. */
export const COPY_PRACTICE_WRITES =
  "It can start and end practice sessions and record answers in your name. Academy cannot tell whether you or the app chose an answer, and a recorded answer counts in your progress.";

/** Shown only when a practice scope is requested. */
export const COPY_PRACTICE_REMAINS =
  "Text the app receives stays with the app and its AI model provider, and Academy cannot delete it there, not even when you delete your account.";

/** Shown only when `offline_access` is requested. */
export const COPY_STAYS_CONNECTED =
  "It stays connected after you sign out of this website, for up to 30 days without use. Signing out does not disconnect it.";

export const COPY_DISCONNECT =
  "You can disconnect it at any time under Connected apps in your account menu. Deleting your account disconnects every app.";

/** Every sentence PRIVACY.md must repeat verbatim. */
export const PRIVACY_PARITY_SENTENCES = [
  COPY_READS,
  COPY_CANNOT_READ,
  COPY_LEAVES_ACADEMY,
  // The three COPY_PRACTICE_* sentences join this list in the same PR that adds
  // the owner-approved practice wording to PRIVACY.md (#746). Until then no
  // practice scope can be granted, so the consent page never shows them.
  COPY_STAYS_CONNECTED,
  COPY_DISCONNECT,
] as const;
