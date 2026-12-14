<script setup lang="ts">
import { PRIVACY_PATH, SUPPORT_PATH, TERMS_PATH } from "../seo/spaRoutes.mjs";

const legal = [
  { label: "Privacy", to: PRIVACY_PATH },
  { label: "Terms", to: TERMS_PATH },
  { label: "Support", to: SUPPORT_PATH },
];
const links = [
  { label: "GitHub", href: "https://github.com/mctlhq" },
  { label: "Contact", href: "https://mctl.ai/contact/" },
  { label: "Privacy", href: "https://mctl.ai/privacy/" },
];
</script>

<template>
  <div class="app-footer-safe">
    <div class="app-footer-note">
      <p data-testid="independence-disclaimer">
        mctl Academy is not affiliated with, endorsed by, or sponsored by Nebius, or by any other
        certification vendor.
      </p>
      <nav aria-label="Academy legal">
        <a v-for="item in legal" :key="item.to" :href="item.to">{{ item.label }}</a>
      </nav>
    </div>
    <footer class="mx-foot">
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
  /* The footer's own surface, so the note above it reads as part of it. */
  background: var(--mx-paper);
}

/* Same compact, left-aligned note as the other MCTL sites, in the footer's width. */
.app-footer-note {
  width: var(--mx-width, min(1160px, 89%));
  margin: 0 auto;
  padding: 1.5rem 0 0.75rem;
  color: var(--surface-fg-muted);
  font-size: 0.8125rem;
  line-height: 1.5;
}
.app-footer-note p {
  max-width: 70ch;
  margin: 0;
}
.app-footer-note nav {
  display: flex;
  flex-wrap: wrap;
  column-gap: 1.25rem;
}
.app-footer-note a {
  min-width: 44px;
  min-height: 44px;
  display: inline-flex;
  align-items: center;
  color: inherit;
}
.app-footer-note a:hover {
  color: var(--surface-fg);
}

/* One group of footer links on the content's left edge. */
.mx-foot nav[aria-label] {
  margin-inline: 0;
  column-gap: 1.75rem;
}
.mx-foot nav[aria-label] a {
  min-width: 48px;
  min-height: 48px;
}
</style>
