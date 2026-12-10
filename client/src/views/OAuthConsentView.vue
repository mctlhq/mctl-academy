<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { MButton } from "@mctlhq/ui";
import { authClient } from "../authClient";
import OAuthSignIn from "../components/OAuthSignIn.vue";
import { currentReturnPath } from "../components/returnPath";
import {
  COPY_CANNOT_READ,
  COPY_DISCONNECT,
  COPY_LEAVES_ACADEMY,
  COPY_PRACTICE_KEPT,
  COPY_PRACTICE_READS,
  COPY_PRACTICE_REMAINS,
  COPY_PRACTICE_WRITES,
  COPY_READS,
  COPY_STAYS_CONNECTED,
} from "../content/consentCopy";
import {
  appDisplayName,
  fetchConsentClient,
  isKnownScope,
  isPracticeScope,
  navigateTop,
  parseConsentQuery,
  scopeLabel,
  submitConsent,
  type ConsentClient,
  type ConsentQuery,
} from "../services/oauthConsent";

/**
 * The provider's `consentPage` (server/academy/mcp-auth.mjs). The learner
 * allows or denies one app's request to read their progress. The decision is
 * one POST of the page's own signed query; the request fence is the server's
 * own snapshot (docs/mcp-oauth-request-fence.md), so nothing generation-like
 * is sent. Server- and query-derived strings are rendered as text only.
 */
type Stage = "checking" | "unavailable" | "signed-out" | "invalid" | "ready" | "redirecting" | "server-error";

const stage = ref<Stage>("checking");
const query = ref<ConsentQuery | null>(null);
const client = ref<ConsentClient | null>(null);
const pending = ref(false);
const notice = ref<string | null>(null);
const errorMessage = ref<string | null>(null);
const returnUrl = ref<string | null>(null);

const session = authClient.useSession();
const flagOn = ref<boolean | null>(null);

const appName = computed(() => (client.value ? appDisplayName(client.value) : ""));
const hasUnknownScope = computed(() => (query.value?.scopes ?? []).some((s) => !isKnownScope(s)));
const wantsPractice = computed(() => (query.value?.scopes ?? []).some(isPracticeScope));
const wantsPracticeWrite = computed(() => query.value?.scopes.includes("academy:practice.write") ?? false);
const wantsProgress = computed(() => query.value?.scopes.includes("academy:progress.read") ?? false);
const wantsOffline = computed(() => query.value?.scopes.includes("offline_access") ?? false);

async function loadClient(q: ConsentQuery) {
  const wanted = q.clientId;
  const result = await fetchConsentClient(wanted);
  if (query.value?.clientId === wanted) client.value = result;
}

/** Reads the URL's query as it is now; never the router's re-encoded copy. */
function readQuery(): ConsentQuery | null {
  return parseConsentQuery(window.location.search);
}

function evaluate() {
  if (flagOn.value === null || session.value?.isPending) {
    stage.value = "checking";
    return;
  }
  if (!flagOn.value) {
    stage.value = "unavailable";
    return;
  }
  const q = readQuery();
  query.value = q;
  if (!q) {
    stage.value = "invalid";
    return;
  }
  if (!session.value?.data?.user) {
    stage.value = "signed-out";
    return;
  }
  if (stage.value !== "ready") {
    client.value = { clientId: q.clientId, clientName: null };
    void loadClient(q);
  }
  stage.value = "ready";
}

onMounted(async () => {
  try {
    const res = await fetch("/api/sign-in-options");
    const body = res.ok ? ((await res.json()) as { connectedApps?: unknown }) : null;
    flagOn.value = body?.connectedApps === true;
  } catch {
    flagOn.value = false;
  }
  evaluate();
});

// A session change that arrives while a decision is in flight must not re-evaluate
// the page: it would flip it to checking or signed-out under the pending request
// and let the outcome overwrite it. It is remembered and applied after the outcome.
let sessionChangedWhilePending = false;

watch(
  () => [session.value?.isPending, session.value?.data?.user?.id],
  () => {
    if (pending.value) {
      sessionChangedWhilePending = true;
      return;
    }
    // redirecting, server-error and invalid are terminal: a session revalidation
    // must not offer Allow or Deny again on a used or expired signed query.
    if (
      flagOn.value !== null &&
      stage.value !== "redirecting" &&
      stage.value !== "server-error" &&
      stage.value !== "invalid"
    )
      evaluate();
  },
);

// A page restored from the back/forward cache keeps its JS state; without this
// the actions would stay disabled after the learner came back from the app.
function onPageShow(event: PageTransitionEvent) {
  if (!event.persisted) return;
  pending.value = false;
  // A refused request (server-error) stays refused: no second Allow.
  if (stage.value === "redirecting") evaluate();
}
onMounted(() => window.addEventListener("pageshow", onPageShow));
onUnmounted(() => window.removeEventListener("pageshow", onPageShow));

async function decide(accept: boolean) {
  const q = query.value;
  // One in-flight decision per page: checked and set before the request.
  if (!q || pending.value || stage.value !== "ready") return;
  if (accept && hasUnknownScope.value) return;
  pending.value = true;
  sessionChangedWhilePending = false;
  notice.value = null;
  errorMessage.value = null;
  const outcome = await submitConsent(q.raw, accept);
  switch (outcome.kind) {
    case "redirect":
      stage.value = "redirecting";
      navigateTop(outcome.url);
      return;
    case "consent-again":
      // The fence refused a stale write: a fresh signed query is on the way.
      // Nothing is submitted; the learner reviews the request again.
      window.history.replaceState(window.history.state, "", outcome.url.pathname + outcome.url.search);
      stage.value = "checking";
      pending.value = false;
      evaluate();
      notice.value = "This request changed while the page was open. Review it again.";
      return;
    case "server-error":
      stage.value = "server-error";
      returnUrl.value = outcome.url;
      errorMessage.value = "Academy could not complete the connection.";
      pending.value = false;
      return;
    case "retry":
      errorMessage.value = "Academy could not be reached or is busy. Please try again.";
      pending.value = false;
      // The page was left as it was: apply what the session did meanwhile.
      if (sessionChangedWhilePending) {
        sessionChangedWhilePending = false;
        evaluate();
      }
      return;
    case "signed-out":
      stage.value = "signed-out";
      pending.value = false;
      return;
    default:
      stage.value = "invalid";
      pending.value = false;
  }
}
</script>

<template>
  <section class="page-shell oauth-page" data-testid="oauth-consent">
    <p v-if="stage === 'checking'" role="status">Checking your request…</p>

    <template v-else-if="stage === 'unavailable'">
      <h1>Connecting apps is not available</h1>
      <p role="status">Academy is not accepting app connections right now.</p>
    </template>

    <template v-else-if="stage === 'invalid'">
      <h1>This request cannot be used</h1>
      <p role="alert">This request is no longer valid. Return to your app and start again.</p>
    </template>

    <template v-else-if="stage === 'signed-out'">
      <h1>Sign in to review this request</h1>
      <p role="status">An app asked to read your progress. Sign in first, then review what it asks for.</p>
      <OAuthSignIn :callback-url="currentReturnPath()" />
    </template>

    <template v-else-if="query">
      <h1>
        Connect {{ appName }} to your Academy {{ wantsPractice ? "progress and practice" : "progress" }}
      </h1>
      <p v-if="notice" role="status">{{ notice }}</p>

      <section aria-labelledby="oauth-who">
        <h2 id="oauth-who">Who is asking</h2>
        <p>
          {{ appName }} (client id <code>{{ query.clientId }}</code
          >) wants to
          {{ wantsPractice ? "read your practice and progress in" : "read your progress in" }} mctl Academy.
        </p>
        <p v-if="query.destination" data-testid="oauth-destination">
          This app chose its own name, and Academy has not checked it. Your answer goes to
          <code>{{ query.destination }}</code
          >. Allow only if you started this connection there.
        </p>
      </section>

      <section aria-labelledby="oauth-read">
        <h2 id="oauth-read">What it can read</h2>
        <ul>
          <li v-for="scope in query.scopes" :key="scope">
            {{ scopeLabel(scope) }} (<code>{{ scope }}</code
            >)
          </li>
        </ul>
        <p v-if="wantsProgress || !wantsPractice">{{ COPY_READS }}</p>
        <template v-if="wantsPractice">
          <p>{{ COPY_PRACTICE_READS }}</p>
          <p v-if="wantsPracticeWrite">{{ COPY_PRACTICE_WRITES }}</p>
          <p>{{ COPY_PRACTICE_REMAINS }}</p>
          <p>{{ COPY_PRACTICE_KEPT }}</p>
        </template>
        <p v-else>{{ COPY_CANNOT_READ }}</p>
        <p>{{ COPY_LEAVES_ACADEMY }}</p>
      </section>

      <section aria-labelledby="oauth-after">
        <h2 id="oauth-after">After you allow</h2>
        <p v-if="wantsOffline">{{ COPY_STAYS_CONNECTED }}</p>
        <p>{{ COPY_DISCONNECT }}</p>
      </section>

      <p v-if="hasUnknownScope" role="alert">
        This app asks for access Academy does not recognise, so it cannot be allowed.
      </p>
      <p v-if="stage === 'ready' && pending" role="status">Sending your decision…</p>
      <p v-if="errorMessage" role="alert">{{ errorMessage }}</p>
      <p v-if="stage === 'server-error' && returnUrl">
        <a :href="returnUrl">Return to {{ appName }}</a>
      </p>

      <div v-if="stage === 'ready' || stage === 'redirecting'" class="oauth-actions">
        <MButton type="button" variant="neutral" :disabled="pending" @click="decide(false)">Deny</MButton>
        <MButton v-if="!hasUnknownScope" type="button" :disabled="pending" @click="decide(true)">
          Allow
        </MButton>
      </div>
    </template>
  </section>
</template>

<style scoped>
.oauth-page {
  max-width: 43rem;
}

.oauth-actions {
  display: flex;
  gap: 0.75rem;
  margin-top: 1.5rem;
}
</style>
