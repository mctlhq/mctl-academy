<script setup lang="ts">
import { h, onMounted, onUnmounted, type FunctionalComponent } from "vue";
import { PRIVACY_POLICY, privacyHeadMeta, type PrivacyText } from "../seo/privacyPage.mjs";
import { applyHeadMeta, restoreHeadMeta, type SavedHeadDefaults } from "../seo/headTags";

// The page is PRIVACY.md as written, block for block, and nothing else: no
// intro, note or link of its own (PrivacyView.test.ts compares the rendered
// text with the file). PRIVACY_POLICY is generated from PRIVACY.md by
// scripts/build-privacy-page.mjs.

// Same head strings server/spa.mjs renders for /privacy, restored on leaving.
const saved: SavedHeadDefaults = new Map();
onMounted(() => {
  if (typeof document !== "undefined") applyHeadMeta(privacyHeadMeta(), saved);
});
onUnmounted(() => {
  if (typeof document !== "undefined") restoreHeadMeta(saved);
});

// Inline text as the policy has it: plain, **bold** and `code`.
const PolicyText: FunctionalComponent<{ spans: PrivacyText }> = (props) =>
  props.spans.map((span) => (span.kind === "text" ? span.text : h(span.kind, span.text)));
PolicyText.props = ["spans"];

// The table scrolls sideways inside its own box on a narrow screen. A box that
// scrolls must be reachable from the keyboard, and it is named by the heading
// of the section it sits in rather than by a label written for this page.
const headingId = (index: number) => `privacy-section-${index}`;
function sectionHeadingId(index: number): string | undefined {
  for (let i = index; i >= 0; i--) {
    if (PRIVACY_POLICY[i].type === "heading") return headingId(i);
  }
  return undefined;
}
</script>

<template>
  <article class="privacy page-shell" data-testid="privacy-policy">
    <template v-for="(block, index) in PRIVACY_POLICY" :key="index">
      <component :is="`h${block.level}`" v-if="block.type === 'heading'" :id="headingId(index)">
        <PolicyText :spans="block.content" />
      </component>
      <p v-else-if="block.type === 'paragraph'"><PolicyText :spans="block.content" /></p>
      <ul v-else-if="block.type === 'list'">
        <li v-for="(item, i) in block.items" :key="i"><PolicyText :spans="item" /></li>
      </ul>
      <div
        v-else-if="block.type === 'table'"
        class="privacy-table"
        role="region"
        tabindex="0"
        :aria-labelledby="sectionHeadingId(index)"
      >
        <table>
          <thead>
            <tr>
              <th v-for="(cell, i) in block.header" :key="i" scope="col"><PolicyText :spans="cell" /></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(row, r) in block.rows" :key="r">
              <td v-for="(cell, i) in row" :key="i"><PolicyText :spans="cell" /></td>
            </tr>
          </tbody>
        </table>
      </div>
    </template>
  </article>
</template>

<style scoped>
.privacy {
  line-height: 1.6;
}
.privacy h1 {
  margin: 0 0 1rem;
}
.privacy h2 {
  margin: 2.25rem 0 0.75rem;
}
.privacy p,
.privacy ul {
  max-width: 72ch;
  margin: 0 0 1rem;
}
.privacy ul {
  padding-left: 1.25rem;
}
.privacy li + li {
  margin-top: 0.5rem;
}
.privacy-table {
  margin: 0 0 1rem;
  /* The table keeps a readable column width and scrolls here, so the page
     itself never scrolls sideways. */
  overflow-x: auto;
}
.privacy-table:focus-visible {
  outline: 2px solid var(--accent);
  outline-offset: 3px;
}
.privacy-table table {
  width: 100%;
  min-width: 46rem;
  border-collapse: collapse;
  font-size: 0.9375rem;
  line-height: 1.5;
}
.privacy-table th,
.privacy-table td {
  /* Keeps a short column (Source) from being squeezed to a word per line. */
  min-width: 10rem;
  padding: 0.6rem 0.75rem;
  border: 1px solid var(--surface-line);
  text-align: left;
  vertical-align: top;
}
.privacy-table th {
  color: var(--surface-fg-muted);
}
</style>
