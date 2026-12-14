<script setup lang="ts">
import { PRIVACY_PATH, SUPPORT_PATH, TERMS_PATH } from "../seo/spaRoutes.mjs";

const legal = [
  { label: "Privacy", to: PRIVACY_PATH },
  { label: "Terms", to: TERMS_PATH },
  { label: "Support", to: SUPPORT_PATH },
];
const links = [
  { label: "Docs", href: "https://docs.mctl.ai/" },
  { label: "GitHub", href: "https://github.com/mctlhq" },
  { label: "Contact", href: "https://mctl.ai/contact/" },
  { label: "Privacy", href: "https://mctl.ai/privacy/" },
];
</script>

<template>
  <div class="app-footer-safe">
    <nav class="app-footer-legal" aria-label="Academy legal">
      <a v-for="item in legal" :key="item.to" :href="item.to">{{ item.label }}</a>
    </nav>
    <p class="app-footer-disclaimer" data-testid="independence-disclaimer">
      mctl Academy is not affiliated with, endorsed by, or sponsored by Nebius, or by any other certification
      vendor.
    </p>
    <footer class="mx-foot">
      <small>© 2026 MCTL</small>
      <nav aria-label="MCTL footer">
        <a v-for="link in links" :key="link.href" :href="link.href">{{ link.label }}</a>
      </nav>
    </footer>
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

.app-footer-legal {
  display: flex;
  justify-content: center;
  flex-wrap: wrap;
  gap: 0.75rem 1.25rem;
  width: var(--mx-width, min(1160px, 89%));
  margin: 0 auto;
  padding: 1.25rem 0 0;
  font-weight: 600;
  font-size: 0.9rem;
}
.app-footer-legal a {
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  color: var(--surface-fg-muted);
  text-decoration: none;
}
.app-footer-legal a:hover {
  color: var(--surface-fg);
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
