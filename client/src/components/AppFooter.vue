<script setup lang="ts">
import { PRIVACY_PATH, SUPPORT_PATH, TERMS_PATH } from "../seo/spaRoutes.mjs";

// Track E1 (production plan): surface the privacy policy in the UI —
// PRIVACY.md previously had zero references anywhere in client/src. Privacy
// now opens the site's own /privacy page, which shows PRIVACY.md as written.
// Support opens /support, which says where to report a problem.
const links = [
  { label: "Docs", href: "https://docs.mctl.ai" },
  { label: "Contact", href: "https://mctl.ai/contact/" },
  { label: "Privacy", href: PRIVACY_PATH },
  { label: "Terms", href: TERMS_PATH },
  { label: "Support", href: SUPPORT_PATH },
  { label: "Legal", href: "https://github.com/mctlhq/mctl-academy/blob/main/LEGAL.md" },
  { label: "GitHub", href: "https://github.com/mctlhq/mctl-academy" },
];
</script>

<template>
  <!-- The disclaimer closes the footer, under the copyright line and on the
       same surface, instead of floating above the footer's top border. -->
  <div class="app-footer-safe">
    <footer class="mx-foot">
      <small>© 2026 MCTL</small>
      <nav aria-label="MCTL footer">
        <a v-for="link in links" :key="link.href" :href="link.href">{{ link.label }}</a>
      </nav>
    </footer>
    <p class="app-footer-disclaimer" data-testid="independence-disclaimer">
      mctl Academy is not affiliated with, endorsed by, or sponsored by Nebius, or by any other certification
      vendor.
    </p>
  </div>
</template>

<style scoped>
.app-footer-safe {
  padding-right: env(safe-area-inset-right);
  padding-bottom: env(safe-area-inset-bottom);
  padding-left: env(safe-area-inset-left);
  /* The footer's own surface, so the disclaimer below it reads as part of it. */
  background: var(--mx-paper);
}

/* The disclaimer takes over the footer's bottom spacing. */
.app-footer-safe .mx-foot {
  padding-block-end: 20px;
}

.app-footer-disclaimer {
  max-width: 100ch;
  margin: 0 auto;
  padding: 0 1rem 48px;
  color: var(--surface-fg-muted);
  font-size: 0.8125rem;
  line-height: 1.5;
  text-align: center;
  text-wrap: balance;
}
</style>
