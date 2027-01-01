<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { MButton } from "@mctlhq/ui";
import { authClient } from "../authClient";
import OAuthSignIn from "../components/OAuthSignIn.vue";
import ReviewerSignIn from "../components/ReviewerSignIn.vue";
import { authorizeContinueUrl } from "../services/oauthConsent";

/**
 * The provider's `loginPage` (server/academy/mcp-auth.mjs): where a signed-out
 * learner lands when an app asks to connect. Sign-in forwards the page's
 * signed query to the provider, which resumes the authorization and sends the
 * learner to /oauth/consent. The page reads no return URL from its query.
 */
const search = typeof window === "undefined" ? "" : window.location.search;
const raw = search.startsWith("?") ? search.slice(1) : search;
const continueUrl = authorizeContinueUrl(search);
const session = authClient.useSession();
const signedIn = computed(() => Boolean(session.value?.data?.user));
const checking = computed(() => session.value?.isPending ?? true);

// With ACADEMY_MCP_AUTH off the server answers /login with the SPA shell (404),
// which boots this view: offer no sign-in then, like /oauth/consent. A failed
// read of the flag is "unavailable", never "on".
const flagOn = ref<boolean | null>(null);
const reviewerLogin = ref(false);
onMounted(async () => {
  try {
    const res = await fetch("/api/sign-in-options");
    const body = res.ok ? ((await res.json()) as { connectedApps?: unknown; reviewerLogin?: unknown }) : null;
    flagOn.value = body?.connectedApps === true;
    reviewerLogin.value = body?.reviewerLogin === true;
  } catch {
    flagOn.value = false;
  }
});

function continueToApp() {
  if (continueUrl) window.location.assign(continueUrl);
}
</script>

<template>
  <section class="page-shell oauth-page" data-testid="oauth-login">
    <h1>Sign in to connect an app</h1>
    <p v-if="flagOn === null" role="status">Checking your request…</p>
    <p v-else-if="!flagOn" role="status">Academy is not accepting app connections right now.</p>
    <p v-else-if="!continueUrl" role="alert">
      This request is no longer valid. Return to your app and start again.
    </p>
    <p v-else-if="checking" role="status">Checking your session…</p>
    <template v-else-if="signedIn">
      <p>You are signed in. Continue to review what the app asks for.</p>
      <MButton type="button" @click="continueToApp">Continue</MButton>
    </template>
    <template v-else>
      <p>An app asked to read your progress in mctl Academy. Sign in to review the request.</p>
      <!-- Above GitHub and open: a directory reviewer typed the demo login into GitHub's form. -->
      <template v-if="reviewerLogin">
        <ReviewerSignIn @signed-in="continueToApp" />
        <h2>Learner sign-in</h2>
      </template>
      <OAuthSignIn callback-url="/" :oauth-query="raw" />
    </template>
  </section>
</template>

<style scoped>
.oauth-page {
  max-width: 43rem;
}
</style>
