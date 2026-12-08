<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { MButton } from "@mctlhq/ui";
import { mcpPersonalAvailability } from "../services/mcpStatus";
import { RouterLink } from "vue-router";
import McpConnect from "../components/McpConnect.vue";
import {
  MCP_HOSTS,
  MCP_ME_URL,
  MCP_NEVER,
  MCP_PERSONAL_FACTS,
  MCP_PERSONAL_HOSTS,
  MCP_PERSONAL_TOOL,
  MCP_SAMPLE_CALL,
  MCP_SDK_EVIDENCE,
  MCP_URL,
  MCP_VERIFIED_RULE,
  mcpGuideHeadMeta,
  mcpHostReport,
} from "../seo/mcpGuide.mjs";
import { applyHeadMeta, restoreHeadMeta, type SavedHeadDefaults } from "../seo/headTags";
// The Privacy link is a plain link, not a RouterLink. /privacy is a lazy route:
// in a tab opened before a deploy the router would ask the new image for a
// chunk it no longer has, and the click would go nowhere. A page load always
// works, as it does from the footer.
import { PRIVACY_PATH } from "../seo/spaRoutes.mjs";

// The age of every observed run is decided here, each time the page is
// mounted: not when the module is loaded and not when the client is built. The
// clock is a prop so that a test can hand in its own; the router passes none.
const props = withDefaults(defineProps<{ clock?: () => number | Date }>(), { clock: () => Date.now() });
const now = props.clock();
const publicHosts = MCP_HOSTS.map((h) => ({ ...h, report: mcpHostReport(h.id, "/mcp", now) }));
const personalHosts = MCP_PERSONAL_HOSTS.map((h) => ({ ...h, report: mcpHostReport(h.id, "/mcp/me", now) }));

// Same head strings server/spa.mjs renders for /mcp-guide, restored on leaving.
const saved: SavedHeadDefaults = new Map();
onMounted(() => {
  if (typeof document !== "undefined") applyHeadMeta(mcpGuideHeadMeta(), saved);
});
onUnmounted(() => {
  if (typeof document !== "undefined") restoreHeadMeta(saved);
});

const personalState = computed(
  () =>
    ({
      live: "Live: the personal endpoint is enabled.",
      off: "Not enabled on this deployment. The URL below will not respond until it is.",
      unknown: "Availability could not be read right now.",
      loading: "Checking availability…",
    })[mcpPersonalAvailability.value],
);

const copied = ref("");
async function copyPersonalUrl() {
  try {
    await navigator.clipboard.writeText(MCP_ME_URL);
    copied.value = "Copied";
  } catch {
    copied.value = "Copy failed, select the URL by hand";
  }
}
</script>

<template>
  <section class="mcp-guide page-shell">
    <header>
      <p class="mcp-marker">MCP · read-only</p>
      <h1>Connect MCTL Academy to your AI assistant</h1>
      <p class="mcp-intro">
        MCP is one way to use the Academy. The public endpoint lets an assistant read the free course catalog
        with no sign-in. The <a href="#mcp-personal">personal endpoint</a> also reads your own progress, after
        you sign in and approve the app. Practice and mock exams stay on the website.
      </p>
    </header>

    <section aria-labelledby="mcp-url-title">
      <h2 id="mcp-url-title">Public server URL</h2>
      <McpConnect :guide-link="false" />
    </section>

    <section aria-labelledby="mcp-scope-title">
      <h2 id="mcp-scope-title">What the public endpoint never returns</h2>
      <ul>
        <li v-for="n in MCP_NEVER" :key="n">{{ n }}</li>
      </ul>
      <p>
        Requests that carry an <code>Authorization</code> header or cookies are refused, not ignored, and
        browser requests from other sites are rejected. Requests are rate limited per client.
      </p>
    </section>

    <section id="mcp-personal" aria-labelledby="mcp-personal-title">
      <h2 id="mcp-personal-title">Your progress in the assistant</h2>
      <p class="mcp-personal-state" role="status" :data-state="mcpPersonalAvailability">
        {{ personalState }}
      </p>
      <div class="mcp-me-url">
        <code data-testid="mcp-me-url">{{ MCP_ME_URL }}</code>
        <MButton variant="ghost" size="sm" type="button" @click="copyPersonalUrl">Copy URL</MButton>
        <span role="status">{{ copied }}</span>
      </div>
      <p>
        It offers the two public tools plus <code>{{ MCP_PERSONAL_TOOL.name }}</code
        >. {{ MCP_PERSONAL_TOOL.returns }}
      </p>
      <ul>
        <li v-for="f in MCP_PERSONAL_FACTS" :key="f">{{ f }}</li>
      </ul>
      <p>{{ MCP_VERIFIED_RULE }}</p>
      <article v-for="h in personalHosts" :key="h.id" class="mcp-host" :data-personal-host="h.id">
        <h3>
          {{ h.name }} <span class="mcp-chip" :data-status="h.report.state">{{ h.report.label }}</span>
        </h3>
        <ul class="mcp-observed">
          <li v-for="(l, i) in h.report.lines" :key="i" :data-capability="l.capability" :data-state="l.state">
            {{ l.text }}
          </li>
        </ul>
        <ol>
          <li v-for="s in h.steps" :key="s">{{ s }}</li>
        </ol>
      </article>
    </section>

    <section aria-labelledby="mcp-hosts-title">
      <h2 id="mcp-hosts-title">Public endpoint: host setup</h2>
      <p>
        {{ MCP_SDK_EVIDENCE }} The steps below follow each host's generic "add a custom MCP server by URL"
        flow; menu names change between versions. {{ MCP_VERIFIED_RULE }}
      </p>
      <article v-for="h in publicHosts" :key="h.id" class="mcp-host" :data-host="h.id">
        <h3>
          {{ h.name }} <span class="mcp-chip" :data-status="h.report.state">{{ h.report.label }}</span>
        </h3>
        <ul class="mcp-observed">
          <li v-for="(l, i) in h.report.lines" :key="i" :data-capability="l.capability" :data-state="l.state">
            {{ l.text }}
          </li>
        </ul>
        <ol>
          <li v-for="s in h.steps" :key="s">{{ s }}</li>
        </ol>
        <pre v-if="h.snippet"><code>{{ h.snippet }}</code></pre>
        <p v-if="h.installLink" class="mcp-install">
          <a :href="h.installLink.href">{{ h.installLink.text }}</a> {{ h.installLink.note }}
        </p>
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
      <RouterLink to="/">Back to the courses</RouterLink> · <a :href="PRIVACY_PATH">Privacy</a> ·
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
.mcp-me-url {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}
.mcp-me-url code {
  padding: 0.35rem 0.6rem;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
  overflow-wrap: anywhere;
  user-select: all;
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
.mcp-observed {
  margin: 0.5rem 0;
  padding-left: 1.1rem;
  color: var(--surface-fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
  overflow-wrap: anywhere;
}
pre {
  overflow-x: auto;
  padding: 0.75rem 1rem;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
}
</style>
