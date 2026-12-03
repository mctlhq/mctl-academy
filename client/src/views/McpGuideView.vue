<script setup lang="ts">
import { onMounted, onUnmounted } from "vue";
import { RouterLink } from "vue-router";
import McpConnect from "../components/McpConnect.vue";
import {
  MCP_HOSTS,
  MCP_NEVER,
  MCP_SAMPLE_CALL,
  MCP_SDK_EVIDENCE,
  MCP_URL,
  mcpGuideHeadMeta,
} from "../seo/mcpGuide.mjs";
import { applyHeadMeta, restoreHeadMeta, type SavedHeadDefaults } from "../seo/headTags";

// Same head strings server/spa.mjs renders for /mcp-guide, restored on leaving.
const saved: SavedHeadDefaults = new Map();
onMounted(() => {
  if (typeof document !== "undefined") applyHeadMeta(mcpGuideHeadMeta(), saved);
});
onUnmounted(() => {
  if (typeof document !== "undefined") restoreHeadMeta(saved);
});

const statusLabel = (s: string) => (s === "verified" ? "Verified" : "Not yet verified");
</script>

<template>
  <section class="mcp-guide page-shell">
    <header>
      <p class="mcp-marker">MCP · read-only · no sign-in</p>
      <h1>Connect MCTL Academy to your AI assistant</h1>
      <p class="mcp-intro">
        MCP is one way to use the Academy. The public endpoint lets an assistant read the free course catalog.
        Practice, mock exams and your progress stay on the website.
      </p>
    </header>

    <section aria-labelledby="mcp-url-title">
      <h2 id="mcp-url-title">Server URL</h2>
      <McpConnect :guide-link="false" />
    </section>

    <section aria-labelledby="mcp-scope-title">
      <h2 id="mcp-scope-title">What it never returns</h2>
      <ul>
        <li v-for="n in MCP_NEVER" :key="n">{{ n }}</li>
      </ul>
      <p>
        Requests that carry an <code>Authorization</code> header or cookies are refused, not ignored, and
        browser requests from other sites are rejected. Requests are rate limited per client. A separate
        personal endpoint for learner progress is not part of this public endpoint.
      </p>
    </section>

    <section aria-labelledby="mcp-hosts-title">
      <h2 id="mcp-hosts-title">Host setup</h2>
      <p>
        {{ MCP_SDK_EVIDENCE }} The steps below follow each host's generic "add a custom MCP server by URL"
        flow; menu names change between versions. A host is marked verified only after an observed run.
      </p>
      <article v-for="h in MCP_HOSTS" :key="h.id" class="mcp-host" :data-host="h.id">
        <h3>
          {{ h.name }} <span class="mcp-chip" :data-status="h.status">{{ statusLabel(h.status) }}</span>
        </h3>
        <ol>
          <li v-for="s in h.steps" :key="s">{{ s }}</li>
        </ol>
        <pre v-if="h.snippet"><code>{{ h.snippet }}</code></pre>
      </article>
    </section>

    <section aria-labelledby="mcp-try-title">
      <h2 id="mcp-try-title">Try it from a terminal</h2>
      <pre><code>{{ MCP_SAMPLE_CALL }}</code></pre>
      <p>
        The result is JSON with a <code>structuredContent</code> object listing the courses. Endpoint:
        <code>{{ MCP_URL }}</code>
      </p>
    </section>

    <p>
      <RouterLink to="/">Back to the courses</RouterLink> ·
      <a href="https://github.com/mctlhq/mctl-academy/blob/main/PRIVACY.md">Privacy</a> ·
      <a href="https://github.com/mctlhq/mctl-academy/blob/main/LEGAL.md">Legal</a> ·
      <a href="https://github.com/mctlhq/mctl-academy/blob/main/SOURCES.md">Source policy</a> ·
      <a href="https://github.com/mctlhq/mctl-academy">Repository</a>
    </p>
  </section>
</template>

<style scoped>
.mcp-guide {
  display: grid;
  /* minmax(0, 1fr): a <pre> must scroll inside its card, not widen the track */
  grid-template-columns: minmax(0, 1fr);
  gap: 2rem;
  max-width: 62rem;
}
.mcp-marker {
  margin: 0 0 0.5rem;
  color: var(--surface-fg-subtle);
  font-family: var(--font-mono);
  font-size: var(--text-caption-size);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
.mcp-intro {
  max-width: 62ch;
  color: var(--surface-fg-muted);
  line-height: 1.55;
}
.mcp-host {
  margin-top: 1.25rem;
  padding-top: 1rem;
  border-top: 1px solid var(--surface-line);
}
.mcp-chip {
  margin-left: 0.5rem;
  padding: 0.1rem 0.5rem;
  border: 1px solid var(--surface-line);
  border-radius: 999px;
  font-family: var(--font-mono);
  font-size: var(--text-caption-size);
  font-weight: 600;
}
.mcp-chip[data-status="verified"] {
  border-color: var(--accent);
}
pre {
  overflow-x: auto;
  padding: 0.75rem 1rem;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
}
</style>
