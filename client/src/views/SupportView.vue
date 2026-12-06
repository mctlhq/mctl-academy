<script setup lang="ts">
import { h, onMounted, onUnmounted, type FunctionalComponent } from "vue";
import {
  SUPPORT_INDEPENDENCE,
  SUPPORT_LEAD,
  SUPPORT_SECTIONS,
  SUPPORT_TITLE,
  supportHeadMeta,
  type SupportPart,
} from "../seo/supportPage.mjs";
import { applyHeadMeta, restoreHeadMeta, type SavedHeadDefaults } from "../seo/headTags";

// All wording comes from supportPage.mjs, the same text the server puts in the
// no-JavaScript block (SupportView.test.ts compares the two). Add nothing here.

// Same head strings server/spa.mjs renders for /support, restored on leaving.
const saved: SavedHeadDefaults = new Map();
onMounted(() => {
  if (typeof document !== "undefined") applyHeadMeta(supportHeadMeta(), saved);
});
onUnmounted(() => {
  if (typeof document !== "undefined") restoreHeadMeta(saved);
});

// Text and links in order, with no space of the template's own between them.
// Plain links, not RouterLinks: /privacy is a lazy route, whose chunk a tab
// opened before a deploy can no longer get, and a page load always works.
const SupportText: FunctionalComponent<{ parts: readonly SupportPart[] }> = (props) =>
  props.parts.map((part) => (typeof part === "string" ? part : h("a", { href: part.href }, part.text)));
SupportText.props = ["parts"];
</script>

<template>
  <article class="support page-shell" data-testid="support-page">
    <h1>{{ SUPPORT_TITLE }}</h1>
    <p>{{ SUPPORT_LEAD }}</p>
    <template v-for="section in SUPPORT_SECTIONS" :key="section.heading">
      <h2>{{ section.heading }}</h2>
      <p><SupportText :parts="section.body" /></p>
    </template>
    <p class="support-independence">{{ SUPPORT_INDEPENDENCE }}</p>
  </article>
</template>

<style scoped>
.support {
  line-height: 1.6;
}
.support h1 {
  margin: 0 0 1rem;
}
.support h2 {
  margin: 2.25rem 0 0.75rem;
}
.support p {
  max-width: 72ch;
  margin: 0 0 1rem;
}
.support a {
  /* The two repository addresses are longer than a narrow screen. */
  overflow-wrap: anywhere;
}
.support-independence {
  padding-top: 1.25rem;
  border-top: 1px solid var(--surface-line);
  color: var(--surface-fg-muted);
}
</style>
