/**
 * The disclosure sentences of the personal MCP grant. The consent page renders
 * these constants and PRIVACY.md ("Connected MCP apps" section) states the same
 * sentences; client/src/content/__tests__/consentCopy.test.ts fails when they
 * drift apart. Draft text: the owner approves the exact copy.
 */
export const COPY_READS =
  "Of your progress, it can read counts only: how many questions you attempted, got right and have not seen, overall and per domain, for one course at a time. Only attempts saved to your account are counted.";

export const COPY_CANNOT_READ =
  "Except with practice access, it cannot read your answers or the questions. It can never read your e-mail address, your name or any account id.";

export const COPY_LEAVES_ACADEMY =
  "What it reads leaves Academy. The app's own terms then apply, and it may pass the data to its AI model provider.";

/** Shown only when a practice scope is requested (issue #746): the grant reaches questions and answers. */
export const COPY_PRACTICE_READS =
  "It can read your practice sessions: the question you are on and its options, and in the results the text of each question and whether your answer was correct.";

/** What the write scope allows, without the opening words: the one source of the two sentences below. */
const PRACTICE_WRITES_TERMS =
  "can start and end practice sessions and record answers in your name. After each recorded answer it receives the option chosen, the correct option, the explanations and the source titles and links. Academy cannot tell whether you or the app chose an answer, and a recorded answer counts in your progress.";

/** Shown only when the practice write scope is requested. */
export const COPY_PRACTICE_WRITES = `It ${PRACTICE_WRITES_TERMS}`;

/**
 * The same terms as PRIVACY.md states them. The policy covers both kinds of
 * request, so it opens with a condition. On the consent page that condition
 * would be wrong: the sentence appears only when the app did ask for the write
 * scope, and Allow grants the request as a whole.
 */
export const PRIVACY_PRACTICE_WRITES = `If you also allow the write part, it ${PRACTICE_WRITES_TERMS}`;

/** Shown only when a practice scope is requested. */
export const COPY_PRACTICE_REMAINS =
  "Text the app receives stays with the app and its AI model provider, and Academy cannot delete it there, not even when you delete your account.";

/**
 * Shown whenever a practice scope is requested, read-only included: answers
 * recorded under an earlier write grant outlive it (R30).
 */
export const COPY_PRACTICE_KEPT =
  "Answers recorded through an app cannot be removed separately. They stay until you clear your history or delete your account; backups keep them for about 14 days more. Disconnecting the app does not remove them.";

/** Shown only when `offline_access` is requested. */
export const COPY_STAYS_CONNECTED =
  "It stays connected after you sign out of this website, for up to 30 days without use. Signing out does not disconnect it.";

export const COPY_DISCONNECT =
  "You can disconnect it at any time under Connected apps in your account menu. Deleting your account disconnects every app.";

/**
 * Every sentence PRIVACY.md must repeat verbatim. COPY_PRACTICE_WRITES is the one
 * consent sentence held through its policy form, PRIVACY_PRACTICE_WRITES.
 */
export const PRIVACY_PARITY_SENTENCES = [
  COPY_READS,
  COPY_CANNOT_READ,
  COPY_LEAVES_ACADEMY,
  COPY_PRACTICE_READS,
  PRIVACY_PRACTICE_WRITES,
  COPY_PRACTICE_REMAINS,
  COPY_PRACTICE_KEPT,
  COPY_STAYS_CONNECTED,
  COPY_DISCONNECT,
] as const;
