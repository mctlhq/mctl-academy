// Types for privacyPage.mjs and the generated privacyPolicy.mjs it re-exports
// (plain JavaScript so the server can import them). The shapes are what
// scripts/build-privacy-page.mjs emits.
export interface PrivacySpan {
  kind: "text" | "strong" | "code";
  text: string;
}
export type PrivacyText = readonly PrivacySpan[];
export type PrivacyBlock =
  | { type: "heading"; level: number; content: PrivacyText }
  | { type: "paragraph"; content: PrivacyText }
  | { type: "list"; items: readonly PrivacyText[] }
  | { type: "table"; header: readonly PrivacyText[]; rows: readonly (readonly PrivacyText[])[] };

export const PRIVACY_POLICY: readonly PrivacyBlock[];
export function policyLead(blocks: readonly unknown[]): { title: string; description: string };
export const PRIVACY_TITLE: string;
export const PRIVACY_DESCRIPTION: string;
export function privacyHeadMeta(): { title: string; description: string; canonicalUrl: string };
