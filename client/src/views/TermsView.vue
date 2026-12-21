<script setup lang="ts">
import { onMounted, onUnmounted } from "vue";
import { applyHeadMeta, restoreHeadMeta, type SavedHeadDefaults } from "../seo/headTags";
import { TERMS_LEAD, TERMS_SECTIONS, TERMS_TITLE, termsHeadMeta } from "../seo/termsPage.mjs";

const saved: SavedHeadDefaults = new Map();
onMounted(() => applyHeadMeta(termsHeadMeta(), saved));
onUnmounted(() => restoreHeadMeta(saved));
</script>

<template>
  <article class="mx-doc page-shell">
    <h1>{{ TERMS_TITLE }}</h1>
    <p class="mx-hero-lead">{{ TERMS_LEAD }}</p>
    <section v-for="section in TERMS_SECTIONS" :key="section.heading">
      <h2>{{ section.heading }}</h2>
      <p>{{ section.body }}</p>
    </section>
    <p>
      <a href="/privacy">Privacy</a> · <a href="/support">Support</a> ·
      <a href="https://github.com/mctlhq/mctl-academy/blob/main/LEGAL.md">Legal</a>
    </p>
  </article>
</template>
