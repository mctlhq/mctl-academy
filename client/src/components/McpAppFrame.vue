<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import { RouterLink, useRouter } from "vue-router";
import { SITE_ORIGIN } from "../seo/courseMeta.mjs";
import { currentTheme } from "../theme";
import {
  answerFrameRequest,
  callPublicTool,
  isJsonRpc,
  type HostContext,
  type HostDeps,
  type JsonRpcMessage,
} from "../services/mcpAppHost";

// The site as a first-party MCP Apps host (issue #817): this frames the very
// document /mcp serves as ui://academy/app/1.1.0, from APP_FRAME_PATH, and
// answers its requests through services/mcpAppHost.ts. The frame runs in an
// opaque origin (sandbox without allow-same-origin) under its own CSP with no
// network; everything it shows reached it from here, over postMessage.

/** server/academy/app-frame.mjs APP_FRAME_PATH (a server test keeps them equal). */
const FRAME_SRC = "/app-frame/catalog/1.1.0";
const HANDSHAKE_TIMEOUT_MS = 10_000;
const MIN_HEIGHT = 160;
const MAX_HEIGHT = 640;

const props = withDefaults(defineProps<{ callTool?: HostDeps["callTool"]; handshakeTimeoutMs?: number }>(), {
  callTool: undefined,
  handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
});

const router = useRouter();
const frame = ref<HTMLIFrameElement | null>(null);
const height = ref(360);
const state = ref<"connecting" | "ready" | "unconnected">("connecting");

const callTool: HostDeps["callTool"] = props.callTool ?? ((name, args) => callPublicTool(name, args));

/** The page's own tokens, under the names MCP Apps hosts hand a view. */
function context(): HostContext {
  const variables: Record<string, string> = {};
  if (typeof getComputedStyle === "function") {
    const css = getComputedStyle(document.documentElement);
    for (const [name, token] of [
      ["--color-text-primary", "--surface-fg"],
      ["--color-text-secondary", "--surface-fg-muted"],
      ["--color-text-tertiary", "--surface-fg-subtle"],
      ["--color-border-primary", "--surface-line-strong"],
      ["--color-background-primary", "--surface-card"],
      ["--color-background-secondary", "--surface-elevated"],
      ["--border-radius-md", "--mctl-radius-lg"],
      ["--border-radius-lg", "--mctl-radius-xl"],
      // No font: the page's web fonts do not load in the frame (its CSP is
      // default-src 'none'), so a family name would fall back to Courier.
    ] as const) {
      const value = css.getPropertyValue(token).trim();
      if (value) variables[name] = value;
    }
  }
  return { theme: currentTheme(), styles: { variables }, displayMode: "inline" };
}

const deps: HostDeps = {
  callTool,
  openPath(path) {
    // "Open Academy" from the frame on the home page names the page it is on,
    // and a push to the current route does nothing: take the learner to the
    // course list instead, so the click visibly lands somewhere.
    const target = router.resolve(path);
    if (target.fullPath === router.currentRoute.value.fullPath) {
      const list = document.getElementById("home-courses-title") ?? document.getElementById("main");
      if (list) list.scrollIntoView({ behavior: "smooth", block: "start" });
      else window.scrollTo({ top: 0, behavior: "smooth" });
      return true;
    }
    void router.push(path);
    return true;
  },
  context,
  siteOrigins: [SITE_ORIGIN, ...(typeof location === "undefined" ? [] : [location.origin])],
};

function post(message: JsonRpcMessage) {
  // An opaque-origin frame has no origin to name; what is sent is the public catalogue.
  frame.value?.contentWindow?.postMessage(message, "*");
}

// Started with the page, so the first result is not one round trip behind the handshake.
let firstResult: Promise<unknown> | null = null;
let delivered = false;
let nextId = 1;

async function deliverFirstResult() {
  if (delivered) return;
  delivered = true;
  let result: unknown;
  try {
    result = await (firstResult ?? callTool("academy_catalog", {}));
  } catch {
    // Shown by the view as "could not be read", with its own way to try again.
    result = { isError: true, content: [{ type: "text", text: "Courses could not be read." }] };
  }
  post({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: result });
}

async function onMessage(event: MessageEvent) {
  // Only our own frame, which (sandboxed, without allow-same-origin) always has the opaque origin.
  if (!frame.value || event.source !== frame.value.contentWindow || event.origin !== "null") return;
  const message = event.data;
  if (!isJsonRpc(message)) return;
  if (message.method === "ui/notifications/initialized") {
    state.value = "ready";
    void deliverFirstResult();
    return;
  }
  if (message.method === "ui/notifications/size-changed") {
    const h = (message.params as { height?: unknown } | undefined)?.height;
    if (typeof h === "number" && Number.isFinite(h))
      height.value = Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, Math.ceil(h)));
    return;
  }
  const answer = await answerFrameRequest(message, deps);
  if (answer) post(answer);
}

let themeObserver: MutationObserver | null = null;
let handshakeTimer: ReturnType<typeof setTimeout> | undefined;

onMounted(() => {
  window.addEventListener("message", onMessage);
  firstResult = callTool("academy_catalog", {});
  firstResult.catch(() => undefined);
  handshakeTimer = setTimeout(() => {
    if (state.value === "connecting") state.value = "unconnected";
  }, props.handshakeTimeoutMs);
  if (typeof MutationObserver === "function") {
    themeObserver = new MutationObserver(() => {
      if (state.value === "ready") {
        post({ jsonrpc: "2.0", method: "ui/notifications/host-context-changed", params: context() });
      }
    });
    themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  }
});

onUnmounted(() => {
  clearTimeout(handshakeTimer);
  themeObserver?.disconnect();
  window.removeEventListener("message", onMessage);
  if (state.value === "ready")
    post({ jsonrpc: "2.0", id: `teardown-${nextId++}`, method: "ui/resource-teardown", params: {} });
});
</script>

<template>
  <div class="app-frame" :data-state="state">
    <iframe
      ref="frame"
      :src="FRAME_SRC"
      sandbox="allow-scripts"
      referrerpolicy="no-referrer"
      title="MCTL Academy app: practice courses"
      :style="{ height: `${height}px` }"
      :hidden="state === 'unconnected'"
      data-testid="mcp-app-frame"
    />
    <!-- An empty frame is never left on the page: a browser that blocks embedded
         frames (some privacy extensions and in-app browsers do) gets this instead.
         The frame stays mounted and loads eagerly: a lazy frame hidden by this
         fallback would never come into view, so never load, and a late
         handshake could not bring it back. -->
    <div
      v-if="state === 'unconnected'"
      class="app-frame-fallback"
      role="status"
      data-testid="mcp-app-fallback"
    >
      <p class="app-frame-fallback-title">The app could not load in this browser.</p>
      <p>
        Your browser or an extension may block embedded frames. The same courses are listed on this page, and
        ChatGPT or Claude show this app when you ask them about the courses.
      </p>
      <RouterLink to="/mcp-guide">Connect your assistant&nbsp;<span aria-hidden="true">→</span></RouterLink>
    </div>
  </div>
</template>

<style scoped>
.app-frame {
  display: grid;
  gap: 0.5rem;
  min-width: 0;
}
.app-frame iframe {
  display: block;
  width: 100%;
  border: 1px solid var(--surface-line);
  border-radius: var(--mctl-radius-lg);
  background: transparent;
  color-scheme: normal;
  transition: height 0.15s ease;
}
.app-frame iframe[hidden] {
  display: none;
}
.app-frame-fallback {
  display: grid;
  gap: 0.5rem;
  justify-items: start;
  padding: 1.1rem 1.2rem;
  border: 1px dashed var(--surface-line-strong);
  border-radius: var(--mctl-radius-lg);
}
.app-frame-fallback p {
  margin: 0;
  color: var(--surface-fg-muted);
  font-size: 0.9rem;
  line-height: 1.5;
}
.app-frame-fallback .app-frame-fallback-title {
  color: var(--surface-fg);
  font-weight: 600;
}
.app-frame-fallback a {
  color: var(--accent-text);
}
</style>
