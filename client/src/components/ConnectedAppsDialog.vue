<script setup lang="ts">
import { ref, watch } from "vue";
import { MButton, MModal } from "@mctlhq/ui";
import { fetchConnections, revokeConnection, type ConnectedApp } from "../services/connectedApps";
import ConfirmDialog from "./ConfirmDialog.vue";

/**
 * The learner's connected MCP apps (GET /api/account/connections) and the
 * revoke action. Client names and scope strings are server data and are only
 * ever rendered through text interpolation.
 */
const props = defineProps<{ open: boolean }>();
const emit = defineEmits<{ close: [] }>();

const SCOPE_LABELS: Record<string, string> = {
  "academy:progress.read": "Read your recorded progress",
  offline_access: "Stay connected after you sign out",
};

const state = ref<"loading" | "error" | "ready">("loading");
const apps = ref<ConnectedApp[]>([]);

async function load() {
  state.value = "loading";
  try {
    apps.value = await fetchConnections();
    state.value = "ready";
  } catch {
    apps.value = [];
    state.value = "error";
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) void load();
  },
  { immediate: true },
);

function displayName(app: ConnectedApp): string {
  return app.clientName ?? `Unnamed app ${app.clientId}`;
}

function scopeLabel(scope: string): string {
  return SCOPE_LABELS[scope] ?? "Other access";
}

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
function formatTime(iso: string): string {
  return dateFormat.format(new Date(iso));
}

const target = ref<ConnectedApp | null>(null);
const pending = ref(false);
const revokeError = ref<string | null>(null);

function askDisconnect(app: ConnectedApp) {
  revokeError.value = null;
  target.value = app;
}

async function confirmDisconnect() {
  const app = target.value;
  if (!app || pending.value) return;
  pending.value = true;
  revokeError.value = null;
  try {
    await revokeConnection(app.clientId);
    target.value = null;
    pending.value = false;
    await load();
  } catch {
    revokeError.value = "Could not disconnect this app. Please try again.";
    pending.value = false;
  }
}

function cancelDisconnect() {
  if (pending.value) return;
  target.value = null;
  revokeError.value = null;
}
</script>

<template>
  <MModal :open="open" title="Connected apps" @update:open="(value: boolean) => !value && emit('close')">
    <p v-if="state === 'loading'" role="status">Loading your connected apps…</p>
    <div v-else-if="state === 'error'" class="apps-error">
      <p role="alert">Could not load your connected apps.</p>
      <MButton type="button" variant="ghost" @click="load">Retry</MButton>
    </div>
    <p v-else-if="apps.length === 0" role="status">No apps are connected.</p>
    <ul v-else class="apps-list" aria-label="Connected apps">
      <li v-for="app in apps" :key="app.clientId" class="apps-item">
        <strong class="apps-name">{{ displayName(app) }}</strong>
        <ul class="apps-scopes" aria-label="Allowed access">
          <li v-for="scope in app.scopes" :key="scope">
            {{ scopeLabel(scope) }} (<code>{{ scope }}</code
            >)
          </li>
        </ul>
        <p class="apps-time">
          Allowed <time :datetime="app.consentedAt">{{ formatTime(app.consentedAt) }}</time>
        </p>
        <MButton type="button" variant="ghost" size="sm" @click="askDisconnect(app)">
          Disconnect<span class="apps-sr"> {{ app.clientName ?? app.clientId }}</span>
        </MButton>
      </li>
    </ul>
  </MModal>
  <ConfirmDialog
    :open="target !== null"
    :title="target ? `Disconnect ${displayName(target)}?` : 'Disconnect app?'"
    confirm-label="Disconnect"
    pending-label="Disconnecting…"
    danger
    :pending="pending"
    :error="revokeError"
    @confirm="confirmDisconnect"
    @cancel="cancelDisconnect"
  >
    <p>
      Disconnect {{ target ? displayName(target) : "" }}? It will stop being able to read your progress. You
      can connect it again later.
    </p>
  </ConfirmDialog>
</template>

<style scoped>
.apps-list,
.apps-scopes {
  margin: 0;
  padding: 0;
  list-style: none;
}

.apps-item {
  display: grid;
  gap: 0.35rem;
  padding: 0.75rem 0;
  border-bottom: 1px solid var(--surface-line);
}

.apps-scopes {
  color: var(--surface-fg-muted);
  font-size: var(--text-caption-size);
}

.apps-time {
  margin: 0;
  color: var(--surface-fg-subtle);
  font-size: var(--text-caption-size);
}

.apps-sr {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
}
</style>
