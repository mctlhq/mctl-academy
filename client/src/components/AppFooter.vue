<script setup lang="ts">
const links = [
  { label: "Docs", href: "https://docs.mctl.ai/" },
  { label: "GitHub", href: "https://github.com/mctlhq" },
  { label: "Contact", href: "https://mctl.ai/contact/" },
  { label: "Privacy", href: "https://mctl.ai/privacy/" },
];
</script>

<template>
  <div class="app-footer-safe">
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
