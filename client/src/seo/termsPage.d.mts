export const TERMS_TITLE: string;
export const TERMS_LEAD: string;
export const TERMS_SECTIONS: ReadonlyArray<{ heading: string; body: string }>;
export function termsHeadMeta(): { title: string; description: string; canonicalUrl: string };
