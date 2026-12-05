<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { RouterLink } from "vue-router";
import { MButton } from "@mctlhq/ui";
import { MCP_TOOLS, MCP_URL } from "../seo/mcpGuide.mjs";
import { loadMcpStatus, mcpAvailability } from "../services/mcpStatus";

// Compact "Connect via MCP" block for the home page. The full host-by-host
// guide lives on /mcp-guide; availability is read from the server, not assumed.
withDefaults(defineProps<{ guideLink?: boolean }>(), { guideLink: true });

const copied = ref<"" | "ok" | "fail">("");
onMounted(() => void loadMcpStatus());

const stateText = computed(() => {
  switch (mcpAvailability.value) {
    case "live":
      return "Live: the public catalog endpoint is enabled.";
    case "off":
      return "Not enabled yet on this deployment. The URL below will not respond until it is.";
    case "unknown":
      return "Availability could not be read right now.";
    default:
      return "Checking availability…";
  }
});

async function copyUrl() {
  try {
    await navigator.clipboard.writeText(MCP_URL);
    copied.value = "ok";
  } catch {
    copied.value = "fail";
  }
}
</script>

<template>
  <div class="mcp-connect">
    <p class="mcp-lead">
      Prefer to ask an AI assistant? Add the Academy as an MCP server and it can list the courses and describe
      their domains. No account, sign-in or API key; read-only. To ask about your own progress, use the
      personal endpoint from the setup guide.
    </p>
    <p class="mcp-state" role="status" :data-state="mcpAvailability">{{ stateText }}</p>
    <div class="mcp-url">
      <code data-testid="mcp-url">{{ MCP_URL }}</code>
      <MButton variant="ghost" size="sm" type="button" @click="copyUrl">Copy URL</MButton>
      <span class="mcp-copied" role="status">{{
        copied === "ok" ? "Copied" : copied === "fail" ? "Copy failed, select the URL by hand" : ""
      }}</span>
    </div>
    <ul class="mcp-tools">
      <li v-for="t in MCP_TOOLS" :key="t.name">
        <code>{{ t.name }}</code> {{ t.returns }}
      </li>
    </ul>
    <RouterLink v-if="guideLink" to="/mcp-guide">Setup steps for ChatGPT, Claude and Cursor</RouterLink>
  </div>
</template>

<style scoped>
.mcp-connect {
  display: grid;
  gap: 0.75rem;
  max-width: 62ch;
}
.mcp-lead,
.mcp-state {
  margin: 0;
  color: var(--surface-fg-muted);
  line-height: 1.5;
}
.mcp-state[data-state="live"] {
  color: var(--surface-fg);
  font-weight: 600;
}
.mcp-url {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.5rem;
}
.mcp-url code {
  padding: 0.35rem 0.6rem;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
  overflow-wrap: anywhere;
  user-select: all;
}
.mcp-copied {
  color: var(--surface-fg-subtle);
  font-size: var(--text-caption-size);
}
.mcp-tools {
  margin: 0;
  padding-left: 1.1rem;
  color: var(--surface-fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
}
</style>
