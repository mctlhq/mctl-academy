<script setup lang="ts">
import { onMounted, onUnmounted, ref } from "vue";
import { MButton } from "@mctlhq/ui";
import { authClient } from "../authClient";

/**
 * The existing sign-in methods (GitHub, and ZITADEL when the server reports
 * it) for the OAuth pages. `oauthQuery`, when given, is the signed query of a
 * pending authorization, forwarded unchanged as `oauth_query` so the provider
 * resumes it after sign-in. It is never a return URL: the provider decides
 * where the learner goes next.
 */
const props = defineProps<{ callbackUrl: string; oauthQuery?: string }>();

const zitadel = ref<{ providerId: string; label: string } | null>(null);
const pending = ref(false);
const error = ref<string | null>(null);

onMounted(async () => {
  try {
    const res = await fetch("/api/sign-in-options");
    if (!res.ok) return;
    const body = (await res.json()) as { zitadel?: { providerId: string; label: string } | null };
    zitadel.value = body.zitadel ?? null;
  } catch {
    zitadel.value = null;
  }
});

async function start(label: string, provider: string) {
  if (pending.value) return;
  pending.value = true;
  error.value = null;
  try {
    // The oauth_query field is read by the provider plugin's request hook; the
    // client's typed body does not list it.
    const body = {
      provider,
      callbackURL: props.callbackUrl,
      ...(props.oauthQuery ? { oauth_query: props.oauthQuery } : {}),
    } as Parameters<typeof authClient.signIn.social>[0];
    const res = (await authClient.signIn.social(body)) as { error?: unknown } | undefined;
    if (res?.error) {
      error.value = `Could not open ${label} sign-in. Please try again.`;
      pending.value = false;
    }
  } catch {
    error.value = `Could not open ${label} sign-in. Check your connection and try again.`;
    pending.value = false;
  }
}

// Back from the provider usually restores this page from the back/forward
// cache with its state intact; the buttons must not stay disabled.
function onPageShow(event: PageTransitionEvent) {
  if (event.persisted) {
    pending.value = false;
    error.value = null;
  }
}
onMounted(() => window.addEventListener("pageshow", onPageShow));
onUnmounted(() => window.removeEventListener("pageshow", onPageShow));
</script>

<template>
  <div class="oauth-signin">
    <MButton type="button" :disabled="pending" @click="start('GitHub', 'github')">
      Continue with GitHub
    </MButton>
    <MButton
      v-if="zitadel"
      type="button"
      variant="outline"
      :disabled="pending"
      @click="start(zitadel.label, zitadel.providerId)"
    >
      Continue with {{ zitadel.label }}
    </MButton>
    <p v-if="pending" role="status">Opening sign-in…</p>
    <p v-if="error" role="alert">{{ error }}</p>
  </div>
</template>

<style scoped>
.oauth-signin {
  display: flex;
  flex-wrap: wrap;
  gap: 0.75rem;
  align-items: center;
}
</style>
