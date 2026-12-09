<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { RouterLink } from "vue-router";
import { MButton } from "@mctlhq/ui";
import { MCP_ME_URL, MCP_PERSONAL_TOOL, MCP_TOOLS, MCP_URL } from "../seo/mcpGuide.mjs";
import {
  loadMcpStatus,
  mcpAvailability,
  mcpPersonalAvailability,
  type McpAvailability,
} from "../services/mcpStatus";

// Compact "connect your assistant" card for the home page. The host-by-host
// guide lives on /mcp-guide; availability is read from the server, not assumed.
withDefaults(defineProps<{ guideLink?: boolean }>(), { guideLink: true });

onMounted(() => void loadMcpStatus());

const STATE_TEXT: Record<McpAvailability, string> = {
  live: "Live",
  off: "Not enabled yet on this deployment",
  unknown: "Availability could not be read right now",
  loading: "Checking availability…",
};

const endpoints = computed(() => [
  {
    key: "personal",
    label: "Personal · sign in with OAuth",
    hint: "Courses plus your own saved progress.",
    url: MCP_ME_URL,
    testid: "mcp-me-url",
    state: mcpPersonalAvailability.value,
  },
  {
    key: "public",
    label: "Public · no sign-in",
    hint: "Courses and their domains, anonymously.",
    url: MCP_URL,
    testid: "mcp-url",
    state: mcpAvailability.value,
  },
]);

const copied = ref<Record<string, "" | "ok" | "fail">>({});
async function copy(key: string, url: string) {
  try {
    await navigator.clipboard.writeText(url);
    copied.value = { [key]: "ok" };
  } catch {
    copied.value = { [key]: "fail" };
  }
}

const toolNames = [...MCP_TOOLS.map((t) => t.name), MCP_PERSONAL_TOOL.name];
</script>

<template>
  <div class="mcp-connect">
    <p class="mcp-marker">MCP · AI assistants</p>
    <h2 class="mcp-title">Connect your AI assistant</h2>
    <p class="mcp-lead">
      Ask ChatGPT, Claude or Cursor about the courses, or about your own progress. Read-only; practice and
      mock exams stay on this site.
    </p>
    <div v-for="e in endpoints" :key="e.key" class="mcp-endpoint" :data-endpoint="e.key">
      <div class="mcp-endpoint-head">
        <span class="mcp-endpoint-label">{{ e.label }}</span>
        <span class="mcp-state" :data-testid="`mcp-state-${e.key}`" :data-state="e.state">{{
          STATE_TEXT[e.state]
        }}</span>
      </div>
      <div class="mcp-url">
        <code :data-testid="e.testid">{{ e.url }}</code>
        <MButton variant="ghost" size="sm" type="button" @click="copy(e.key, e.url)">Copy URL</MButton>
      </div>
      <p class="mcp-hint">
        {{ e.hint }}
        <span class="mcp-copied" role="status">{{
          copied[e.key] === "ok"
            ? "Copied."
            : copied[e.key] === "fail"
              ? "Copy failed, select the URL by hand."
              : ""
        }}</span>
      </p>
    </div>
    <p class="mcp-tools">
      Tools:
      <template v-for="(name, i) in toolNames" :key="name"
        ><code>{{ name }}</code
        >{{ i < toolNames.length - 1 ? ", " : "" }}</template
      >
    </p>
    <MButton
      v-if="guideLink"
      :as="RouterLink"
      to="/mcp-guide"
      variant="ghost"
      size="sm"
      class="mcp-guide-link"
      >Setup guide&nbsp;<span aria-hidden="true">→</span></MButton
    >
  </div>
</template>

<style scoped>
.mcp-connect {
  display: grid;
  gap: 0.75rem;
  min-width: 0;
  padding: 1.25rem;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
  background: var(--surface-card);
}
.mcp-marker {
  margin: 0;
  color: var(--accent-text);
  font-family: var(--font-mono);
  font-size: var(--text-caption-size);
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.mcp-title {
  margin: 0;
  font-size: 1.2rem;
}
.mcp-lead,
.mcp-hint,
.mcp-tools {
  margin: 0;
  color: var(--surface-fg-muted);
  line-height: 1.5;
}
.mcp-hint,
.mcp-tools {
  font-size: var(--text-caption-size);
}
.mcp-endpoint {
  display: grid;
  gap: 0.35rem;
  min-width: 0;
}
.mcp-endpoint-head {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.25rem 0.75rem;
  font-size: var(--text-caption-size);
}
.mcp-endpoint-label {
  color: var(--surface-fg-subtle);
}
.mcp-state {
  color: var(--surface-fg-subtle);
  font-family: var(--font-mono);
}
.mcp-state[data-state="live"] {
  color: var(--accent-text);
  font-weight: 600;
}
.mcp-url {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-width: 0;
  padding: 0.25rem 0.25rem 0.25rem 0.6rem;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
}
.mcp-url code {
  flex: 1;
  min-width: 0;
  overflow-wrap: anywhere;
  font-size: 0.85rem;
  user-select: all;
}
.mcp-copied {
  color: var(--surface-fg-subtle);
}
.mcp-guide-link {
  justify-self: start;
}
</style>
