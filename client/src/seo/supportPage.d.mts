// Types for supportPage.mjs (plain JavaScript so the server can import it).
export type SupportPart = string | { readonly text: string; readonly href: string };
export interface SupportSection {
  readonly heading: string;
  readonly body: readonly SupportPart[];
}

export const SUPPORT_ISSUES_URL: string;
export const SUPPORT_ADVISORY_URL: string;
export const SUPPORT_TITLE: string;
export const SUPPORT_LEAD: string;
export const SUPPORT_SECTIONS: readonly SupportSection[];
export const SUPPORT_INDEPENDENCE: string;
export function supportHeadMeta(): { title: string; description: string; canonicalUrl: string };
