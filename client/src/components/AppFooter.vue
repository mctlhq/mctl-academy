<script setup lang="ts">
import { PRIVACY_PATH, SUPPORT_PATH, TERMS_PATH } from "../seo/spaRoutes.mjs";

const links = [
  { label: "GitHub", href: "https://github.com/mctlhq/mctl-academy" },
  { label: "Support", href: SUPPORT_PATH },
  { label: "Privacy", href: PRIVACY_PATH },
  { label: "Terms", href: TERMS_PATH },
];
</script>

<template>
  <div class="app-footer-safe">
    <footer class="mx-foot">
      <nav aria-label="Academy footer">
        <a v-for="link in links" :key="link.href" :href="link.href">{{ link.label }}</a>
      </nav>
      <div class="mx-legal">
        <p data-testid="independence-disclaimer">
          mctl Academy is not affiliated with, endorsed by, or sponsored by Nebius, or by any other
          certification vendor.
        </p>
      </div>
    </footer>
  </div>
</template>

<style scoped>
.app-footer-safe {
  padding-right: env(safe-area-inset-right);
  padding-bottom: env(safe-area-inset-bottom);
  padding-left: env(safe-area-inset-left);
  /* The footer's own surface, so the safe-area inset matches it. */
  background: var(--mx-paper);
}
</style>
