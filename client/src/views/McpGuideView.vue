<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { MButton } from "@mctlhq/ui";
import { loadMcpStatus, mcpAvailability, mcpPersonalAvailability } from "../services/mcpStatus";
import { RouterLink } from "vue-router";
import {
  MCP_GLAMA_URL,
  MCP_HOSTS,
  MCP_ME_URL,
  MCP_NEVER,
  MCP_PERSONAL_FACTS,
  MCP_PERSONAL_HOSTS,
  MCP_PERSONAL_TOOL,
  MCP_SAMPLE_CALL,
  MCP_SDK_EVIDENCE,
  MCP_TOOLS,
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

const STATE_TEXT = {
  live: "Live",
  off: "Not enabled on this deployment",
  unknown: "Availability could not be read right now",
  loading: "Checking availability…",
} as const;

const personalState = computed(
  () =>
    ({
      live: "Live: the personal endpoint is enabled.",
      off: "Not enabled on this deployment. The URL below will not respond until it is.",
      unknown: "Availability could not be read right now.",
      loading: "Checking availability…",
    })[mcpPersonalAvailability.value],
);

onMounted(() => void loadMcpStatus());

// Personal is the primary connection; while the learner has not chosen, a
// deployment without it opens on the public one instead of on a dead URL.
type Mode = "personal" | "public";
const mode = ref<Mode>("personal");
const chosen = ref(false);
watch(
  mcpPersonalAvailability,
  (state) => {
    if (!chosen.value && state === "off") mode.value = "public";
  },
  { immediate: true },
);
function chooseMode(next: Mode) {
  chosen.value = true;
  mode.value = next;
}

/** The three hosts, in the order of the public guide; personal steps exist only for some. */
const setupHosts = computed(() =>
  publicHosts.map((pub) => {
    const personal = personalHosts.find((h) => h.id === pub.id);
    const entry = mode.value === "personal" ? personal : pub;
    const extras = pub as { snippet?: string; installLink?: { href: string; text: string; note: string } };
    return {
      id: pub.id,
      name: pub.name,
      entry,
      snippet: mode.value === "public" ? extras.snippet : undefined,
      installLink: mode.value === "public" ? extras.installLink : undefined,
      label: entry ? entry.report.label : "No personal setup yet",
      state: entry ? entry.report.state : "not_run",
    };
  }),
);
const hostId = ref<string>(MCP_HOSTS[0].id);
const selected = computed(() => setupHosts.value.find((h) => h.id === hostId.value) ?? setupHosts.value[0]);

/** The question a host's last step tells the learner to ask, shown on its own. */
const tryPrompt = computed(() => {
  const steps = selected.value.entry?.steps ?? [];
  const last = steps[steps.length - 1] ?? "";
  return /"([^"]+)"\.?$/.exec(last)?.[1] ?? "";
});

const copied = ref<Record<string, string>>({});
async function copyUrl(key: string, url: string) {
  try {
    await navigator.clipboard.writeText(url);
    copied.value = { [key]: "Copied." };
  } catch {
    copied.value = { [key]: "Copy failed, select the URL by hand." };
  }
}
</script>

<template>
  <section class="mcp-guide page-shell">
    <header>
      <p class="mcp-marker">MCP · read-only access</p>
      <h1>Connect MCTL Academy to your AI assistant</h1>
      <p class="mcp-intro">
        Explore the courses, or check your own learning progress, in ChatGPT, Claude or Cursor.
      </p>
    </header>

    <div class="mcp-cards">
      <article
        class="mcp-card"
        data-card="personal"
        :data-selected="mode === 'personal' ? '' : null"
        @click="chooseMode('personal')"
      >
        <p class="mcp-eyebrow">01 · Personal · OAuth</p>
        <h2>Your learning progress</h2>
        <p>Courses, domains and your saved progress, in one connection.</p>
        <div class="mcp-url">
          <code data-testid="mcp-me-url">{{ MCP_ME_URL }}</code>
          <MButton variant="ghost" size="sm" type="button" @click="copyUrl('personal', MCP_ME_URL)"
            >Copy URL</MButton
          >
        </div>
        <p class="mcp-personal-state mcp-hint" role="status" :data-state="mcpPersonalAvailability">
          {{ personalState }} {{ copied.personal }}
        </p>
        <MButton
          class="mcp-card-action"
          :variant="mode === 'personal' ? 'primary' : 'neutral'"
          size="sm"
          type="button"
          :aria-pressed="mode === 'personal'"
          aria-controls="mcp-setup-panel"
          @click.stop="chooseMode('personal')"
          ><span class="mcp-radio" aria-hidden="true"></span
          >{{ mode === "personal" ? "Selected: steps below" : "Use personal connection" }}</MButton
        >
      </article>
      <article
        class="mcp-card"
        data-card="public"
        :data-selected="mode === 'public' ? '' : null"
        @click="chooseMode('public')"
      >
        <p class="mcp-eyebrow">02 · Public · no sign-in</p>
        <h2>Explore the catalog</h2>
        <p>Courses and their domains, with no account or API key.</p>
        <div class="mcp-url">
          <code data-testid="mcp-url">{{ MCP_URL }}</code>
          <MButton variant="ghost" size="sm" type="button" @click="copyUrl('public', MCP_URL)"
            >Copy URL</MButton
          >
        </div>
        <p class="mcp-hint" data-testid="mcp-public-state" :data-state="mcpAvailability">
          {{ STATE_TEXT[mcpAvailability] }}. {{ copied.public }}
        </p>
        <MButton
          class="mcp-card-action"
          :variant="mode === 'public' ? 'primary' : 'neutral'"
          size="sm"
          type="button"
          :aria-pressed="mode === 'public'"
          aria-controls="mcp-setup-panel"
          @click.stop="chooseMode('public')"
          ><span class="mcp-radio" aria-hidden="true"></span
          >{{ mode === "public" ? "Selected: steps below" : "Use public connection" }}</MButton
        >
      </article>
    </div>

    <section class="mcp-setup" aria-labelledby="mcp-setup-title">
      <div class="mcp-setup-head">
        <h2 id="mcp-setup-title">Set up your assistant</h2>
        <span class="mcp-mode-pill" data-testid="mcp-mode">
          Steps for: <strong>{{ mode === "personal" ? "Personal · OAuth" : "Public · no sign-in" }}</strong>
        </span>
      </div>
      <div class="mcp-tabs" role="tablist" aria-label="Assistant">
        <button
          v-for="h in setupHosts"
          :key="h.id"
          type="button"
          role="tab"
          class="mcp-tab"
          :data-setup-host="h.id"
          :aria-selected="h.id === selected.id"
          :aria-controls="'mcp-setup-panel'"
          @click="hostId = h.id"
        >
          <strong>{{ h.name }}</strong>
          <small :data-state="h.state">{{ h.label }}</small>
        </button>
      </div>
      <div id="mcp-setup-panel" class="mcp-panel" role="tabpanel" :data-setup-panel="selected.id">
        <template v-if="selected.entry">
          <div>
            <h3>{{ selected.name }} · {{ mode === "personal" ? "Personal" : "Public" }}</h3>
            <ol class="mcp-steps">
              <li v-for="step in selected.entry.steps" :key="step">{{ step }}</li>
            </ol>
            <pre v-if="selected.snippet" class="setup-snippet"><code>{{ selected.snippet }}</code></pre>
            <p v-if="selected.installLink" class="setup-install">
              <a :href="selected.installLink.href">{{ selected.installLink.text }}</a>
              {{ selected.installLink.note }}
            </p>
          </div>
          <div v-if="tryPrompt">
            <h3>Try it in chat</h3>
            <p class="mcp-prompt">“{{ tryPrompt }}”</p>
            <p class="mcp-hint">
              {{
                mode === "personal"
                  ? "Shows counts from attempts saved to your Academy account."
                  : "Returns the courses and their domains."
              }}
            </p>
          </div>
        </template>
        <div v-else>
          <h3>{{ selected.name }} · Personal</h3>
          <p>
            There are no personal setup steps for {{ selected.name }} yet. Use the public connection there, or
            ChatGPT or Claude for your progress.
          </p>
          <MButton variant="ghost" size="sm" type="button" @click="chooseMode('public')"
            >Use the public connection</MButton
          >
        </div>
      </div>
    </section>

    <p class="mcp-hint">
      Read-only. No question bank or answers are shared. Practice and mock exams stay on the website.
    </p>

    <div class="mcp-more">
      <details>
        <summary>Permissions and privacy</summary>
        <h3>Personal connection</h3>
        <ul>
          <li v-for="f in MCP_PERSONAL_FACTS" :key="f">{{ f }}</li>
        </ul>
        <h3 id="mcp-scope-title">What the public endpoint never returns</h3>
        <ul>
          <li v-for="n in MCP_NEVER" :key="n">{{ n }}</li>
        </ul>
        <p>
          Requests that carry an <code>Authorization</code> header or cookies are refused, not ignored, and
          browser requests from other sites are rejected. Requests are rate limited per client.
        </p>
      </details>

      <details>
        <summary>Compatibility and evidence</summary>
        <section id="mcp-personal" aria-labelledby="mcp-personal-title">
          <h3 id="mcp-personal-title">Personal endpoint</h3>
          <p>{{ MCP_VERIFIED_RULE }}</p>
          <article v-for="h in personalHosts" :key="h.id" class="mcp-host" :data-personal-host="h.id">
            <h3>
              {{ h.name }} <span class="mcp-chip" :data-status="h.report.state">{{ h.report.label }}</span>
            </h3>
            <ul class="mcp-observed">
              <li
                v-for="(l, i) in h.report.lines"
                :key="i"
                :data-capability="l.capability"
                :data-state="l.state"
              >
                {{ l.text }}
              </li>
            </ul>
          </article>
        </section>
        <section aria-labelledby="mcp-hosts-title">
          <h3 id="mcp-hosts-title">Public endpoint</h3>
          <p>
            {{ MCP_SDK_EVIDENCE }} Setup steps follow each host's generic "add a custom MCP server by URL"
            flow; menu names change between versions. {{ MCP_VERIFIED_RULE }}
          </p>
          <article v-for="h in publicHosts" :key="h.id" class="mcp-host" :data-host="h.id">
            <h3>
              {{ h.name }} <span class="mcp-chip" :data-status="h.report.state">{{ h.report.label }}</span>
            </h3>
            <ul class="mcp-observed">
              <li
                v-for="(l, i) in h.report.lines"
                :key="i"
                :data-capability="l.capability"
                :data-state="l.state"
              >
                {{ l.text }}
              </li>
            </ul>
            <pre v-if="h.snippet"><code>{{ h.snippet }}</code></pre>
            <p v-if="h.installLink" class="mcp-install">
              <a :href="h.installLink.href">{{ h.installLink.text }}</a> {{ h.installLink.note }}
            </p>
          </article>
        </section>
      </details>

      <details>
        <summary>Developer tools</summary>
        <ul>
          <li v-for="t in MCP_TOOLS" :key="t.name">
            <code>{{ t.name }}</code> {{ t.returns }}
          </li>
          <li>
            <code>{{ MCP_PERSONAL_TOOL.name }}</code> (personal endpoint only) {{ MCP_PERSONAL_TOOL.returns }}
          </li>
        </ul>
        <h3 id="mcp-try-title">Try it from a terminal</h3>
        <pre><code>{{ MCP_SAMPLE_CALL }}</code></pre>
        <p>
          The result is JSON with a <code>structuredContent</code> object listing the courses. Endpoint:
          <code>{{ MCP_URL }}</code>
        </p>
      </details>
    </div>

    <p class="mcp-links">
      <RouterLink to="/">Back to the courses</RouterLink> · <a :href="PRIVACY_PATH">Privacy</a> ·
      <a href="https://github.com/mctlhq/mctl-academy/blob/main/LEGAL.md">Legal</a> ·
      <a href="https://github.com/mctlhq/mctl-academy/blob/main/SOURCES.md">Source policy</a> ·
      <a href="https://github.com/mctlhq/mctl-academy">Repository</a> ·
      <a :href="MCP_GLAMA_URL">Glama directory</a>
    </p>
  </section>
</template>

<style scoped>
.mcp-guide {
  display: grid;
  /* minmax(0, 1fr): a <pre> must scroll inside its card, not widen the track */
  grid-template-columns: minmax(0, 1fr);
  gap: 1.5rem;
  max-width: 66rem;
}
.mcp-guide h1 {
  margin: 0 0 0.5rem;
  font-size: clamp(1.8rem, 4vw, 2.6rem);
  line-height: 1.1;
  letter-spacing: -0.02em;
}
.mcp-marker,
.mcp-eyebrow {
  margin: 0 0 0.5rem;
  font-family: var(--font-mono);
  font-size: var(--text-caption-size);
  text-transform: uppercase;
  letter-spacing: 0.06em;
}
.mcp-marker {
  color: var(--accent-text);
}
.mcp-eyebrow {
  margin: 0;
  color: var(--surface-fg-subtle);
}
.mcp-intro {
  margin: 0;
  max-width: 62ch;
  color: var(--surface-fg-muted);
  line-height: 1.55;
}
.mcp-cards {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1rem;
}
/* A column whose last item, the choice button, sits on the bottom edge: the
   two cards share a row height, so their buttons line up whatever the status
   text above them wraps to. */
.mcp-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 0.6rem;
  min-width: 0;
  padding: 1.1rem 1.2rem;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
  background: var(--surface-card);
}
.mcp-card .mcp-url {
  align-self: stretch;
}
.mcp-card-action {
  margin-top: auto;
}
/* The whole card picks the connection whose steps are shown below; the
   button is the keyboard control for the same choice. */
.mcp-card {
  cursor: pointer;
  transition:
    border-color 0.15s ease,
    background 0.15s ease;
}
.mcp-card:not([data-selected]):hover {
  border-color: var(--surface-line-strong);
}
.mcp-card[data-selected] {
  border-color: var(--accent);
  box-shadow: inset 0 0 0 1px var(--accent);
  background: color-mix(in srgb, var(--accent) 6%, var(--surface-card));
}
.mcp-card code,
.mcp-card .mcp-url :deep(button) {
  cursor: auto;
}
.mcp-radio {
  display: inline-block;
  flex: none;
  width: 0.8rem;
  height: 0.8rem;
  margin-right: 0.5rem;
  border: 2px solid currentColor;
  border-radius: 50%;
  vertical-align: -0.1rem;
}
.mcp-card:not([data-selected]) .mcp-card-action {
  border: 1px solid var(--accent);
  background: transparent;
  color: var(--accent-text);
}
.mcp-card:not([data-selected]):hover .mcp-card-action {
  background: color-mix(in srgb, var(--accent) 10%, transparent);
}
.mcp-card[data-selected] .mcp-radio {
  background: radial-gradient(circle, currentColor 0 40%, transparent 45%);
}
.mcp-mode-pill {
  padding: 0.2rem 0.65rem;
  border: 1px solid var(--accent);
  border-radius: 999px;
  color: var(--surface-fg-muted);
  font-size: var(--text-caption-size);
}
.mcp-mode-pill strong {
  color: var(--accent-text);
}
.mcp-card h2 {
  margin: 0;
  font-size: 1.15rem;
}
.mcp-card > p {
  margin: 0;
  color: var(--surface-fg-muted);
}
.mcp-url {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  width: 100%;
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
.mcp-hint,
.mcp-card > .mcp-hint {
  margin: 0;
  color: var(--surface-fg-subtle);
  font-size: var(--text-caption-size);
}
.mcp-setup {
  display: grid;
  gap: 0.75rem;
}
.mcp-setup-head {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 0.5rem;
}
.mcp-setup-head h2 {
  margin: 0;
  font-size: 1.2rem;
}
.mcp-tabs {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0.6rem;
}
.mcp-tab {
  display: grid;
  gap: 0.15rem;
  min-width: 0;
  padding: 0.6rem 0.8rem;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
  background: var(--surface-card);
  color: var(--surface-fg);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.mcp-tab[aria-selected="true"] {
  border-color: var(--accent);
}
.mcp-tab[aria-selected="true"] strong {
  color: var(--accent-text);
}
.mcp-tab small {
  color: var(--surface-fg-subtle);
  font-size: var(--text-caption-size);
}
.mcp-tab small[data-state="verified"] {
  color: var(--surface-fg);
}
.mcp-panel {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 1.5rem;
  padding: 1rem 1.2rem;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
  background: var(--surface-card);
}
.mcp-panel > div {
  min-width: 0;
}
.mcp-panel h3 {
  margin: 0 0 0.5rem;
  font-size: 1rem;
}
.mcp-panel p {
  margin: 0 0 0.5rem;
  color: var(--surface-fg-muted);
}
.mcp-steps {
  margin: 0;
  padding-left: 1.2rem;
  color: var(--surface-fg-muted);
  line-height: 1.55;
}
.mcp-prompt {
  padding: 0.6rem 0.8rem;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
  color: var(--surface-fg) !important;
}
.mcp-more {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 0 1.5rem;
}
.mcp-more details {
  min-width: 0;
  padding: 0.75rem 0;
  border-top: 1px solid var(--surface-line);
  color: var(--surface-fg-muted);
  line-height: 1.5;
}
.mcp-more details[open] {
  grid-column: 1 / -1;
}
.mcp-more summary {
  color: var(--surface-fg);
  font-weight: 600;
  cursor: pointer;
}
.mcp-more h3 {
  margin: 1rem 0 0.35rem;
  color: var(--surface-fg);
  font-size: 1rem;
}
.mcp-host {
  margin-top: 1rem;
  padding-top: 0.75rem;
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
.mcp-observed {
  margin: 0.5rem 0;
  padding-left: 1.1rem;
  font-size: 0.9rem;
  overflow-wrap: anywhere;
}
.mcp-links {
  margin: 0;
  color: var(--surface-fg-subtle);
  font-size: var(--text-caption-size);
}
pre {
  overflow-x: auto;
  padding: 0.75rem 1rem;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
}
@media (max-width: 760px) {
  .mcp-cards,
  .mcp-panel,
  .mcp-more {
    grid-template-columns: minmax(0, 1fr);
  }
  .mcp-tabs {
    gap: 0.4rem;
  }
  .mcp-tab {
    padding: 0.5rem 0.6rem;
  }
}
</style>
