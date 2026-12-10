import { SITE_ORIGIN, pageTitle } from "./courseMeta.mjs";
import { TERMS_PATH } from "./spaRoutes.mjs";

export const TERMS_TITLE = "Terms of Service";
export const TERMS_LEAD =
  "These terms apply to your use of MCTL Academy, including its website and connected apps.";

export const TERMS_SECTIONS = [
  {
    heading: "Using Academy",
    body: "Academy provides self-study materials, practice questions and progress tracking. Use the service lawfully and respect the rights of others. Do not attempt to access another learner's account or data, interfere with the service, or bypass its access controls or rate limits.",
  },
  {
    heading: "Your account and connected apps",
    body: "Keep your sign-in credentials secure. When you connect a third-party app, review the access it requests before approving it. You can revoke access under Connected apps in Academy. Your use of the third-party app is also subject to its own terms.",
  },
  {
    heading: "Study materials",
    body: "Academy retains the rights in its original study materials. You may use them for your own study. The materials may change as the underlying documentation changes. Academy is independent of certification vendors and does not guarantee exam results or certification.",
  },
  {
    heading: "Service availability",
    body: "Academy is provided as available. Features and course content may change, and access may be limited if use violates these terms or interferes with other learners' access.",
  },
];

export function termsHeadMeta() {
  return {
    title: pageTitle(TERMS_TITLE),
    description: TERMS_LEAD,
    canonicalUrl: `${SITE_ORIGIN}${TERMS_PATH}`,
  };
}
