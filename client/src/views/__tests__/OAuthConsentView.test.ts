import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import type { ConsentOutcome } from "../../services/oauthConsent";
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
} from "../../content/consentCopy";

const mocks = await vi.hoisted(async () => {
  // A real ref, so a session change reaches the view's watcher.
  const { ref } = await import("vue");
  return {
    session: ref({ isPending: false, data: { user: { id: "u1" } } as { user: { id: string } } | null }),
    submitConsent: vi.fn(),
    fetchConsentClient: vi.fn(),
    navigateTop: vi.fn(),
  };
});

vi.mock("../../authClient", () => ({
  authClient: { useSession: () => mocks.session, signIn: { social: vi.fn() } },
}));
vi.mock("../../services/oauthConsent", async (original) => ({
  ...(await original<typeof import("../../services/oauthConsent")>()),
  submitConsent: mocks.submitConsent,
  fetchConsentClient: mocks.fetchConsentClient,
  navigateTop: mocks.navigateTop,
}));

import OAuthConsentView from "../OAuthConsentView.vue";

const SCOPE = "academy%3Aprogress.read";
const QUERY = `client_id=example-host&scope=${SCOPE}+offline_access&sig=s&exp=9`;
const REDIRECT = "http://127.0.0.1:9/cb";

function visit(query: string | null = QUERY) {
  window.history.replaceState(null, "", query === null ? "/oauth/consent" : `/oauth/consent?${query}`);
}

async function mountView() {
  const wrapper = mount(OAuthConsentView, { attachTo: document.body });
  await flushPromises();
  return wrapper;
}

const buttons = (w: ReturnType<typeof mount>) => w.findAll("button").map((b) => b.text());
const allow = (w: ReturnType<typeof mount>) => w.findAll("button").find((b) => b.text() === "Allow");
const deny = (w: ReturnType<typeof mount>) => w.findAll("button").find((b) => b.text() === "Deny");

/** Resolves the pending decision later, to observe the in-flight state. */
function deferred() {
  let resolve!: (o: ConsentOutcome) => void;
  const promise = new Promise<ConsentOutcome>((r) => (resolve = r));
  return { promise, resolve };
}

describe("OAuthConsentView", () => {
  beforeEach(() => {
    mocks.session.value = { isPending: false, data: { user: { id: "u1" } } };
    mocks.submitConsent.mockReset();
    mocks.navigateTop.mockReset();
    mocks.fetchConsentClient.mockReset();
    mocks.fetchConsentClient.mockResolvedValue({ clientId: "example-host", clientName: "Example Host" });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ zitadel: null, connectedApps: true }) })),
    );
    visit();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("renders the app, its id, the scopes and every copy sentence under one h1", async () => {
    const w = await mountView();
    expect(w.findAll("h1")).toHaveLength(1);
    expect(w.get("h1").text()).toBe("Connect Example Host to your Academy progress");
    const text = w.text();
    expect(text).toContain("example-host");
    expect(text).toContain("Read your recorded progress");
    expect(text).toContain("academy:progress.read");
    expect(text).toContain("offline_access");
    for (const sentence of [
      COPY_READS,
      COPY_CANNOT_READ,
      COPY_LEAVES_ACADEMY,
      COPY_STAYS_CONNECTED,
      COPY_DISCONNECT,
    ]) {
      expect(text).toContain(sentence);
    }
  });

  it("a practice request says what it reaches, drops the cannot-read sentence, and still offers Deny first", async () => {
    visit(
      "client_id=example-host&scope=academy%3Apractice.read+academy%3Apractice.write+academy%3Aprogress.read&sig=s",
    );
    const w = await mountView();
    expect(w.get("h1").text()).toBe("Connect Example Host to your Academy progress and practice");
    const text = w.text();
    expect(text).toContain(COPY_PRACTICE_READS);
    expect(text).toContain(COPY_PRACTICE_WRITES);
    expect(text).toContain(COPY_PRACTICE_REMAINS);
    expect(text).toContain(COPY_PRACTICE_KEPT);
    expect(text).not.toContain(COPY_CANNOT_READ);
    expect(buttons(w)).toEqual(["Deny", "Allow"]);
  });

  it("a read-only practice request omits the write sentence and keeps the other terms", async () => {
    visit("client_id=example-host&scope=academy%3Apractice.read&sig=s");
    const text = (await mountView()).text();
    expect(text).toContain(COPY_PRACTICE_READS);
    expect(text).toContain(COPY_PRACTICE_REMAINS);
    expect(text).toContain(COPY_PRACTICE_KEPT);
    expect(text).not.toContain(COPY_PRACTICE_WRITES);
    expect(text).not.toContain(COPY_READS);
  });

  it("a progress-only request says nothing about practice terms", async () => {
    const text = (await mountView()).text();
    expect(text).toContain(COPY_CANNOT_READ);
    for (const sentence of [
      COPY_PRACTICE_READS,
      COPY_PRACTICE_WRITES,
      COPY_PRACTICE_REMAINS,
      COPY_PRACTICE_KEPT,
    ])
      expect(text).not.toContain(sentence);
  });

  it("states the stays-connected sentence only when offline_access is requested", async () => {
    visit(`client_id=example-host&scope=${SCOPE}&sig=s`);
    const w = await mountView();
    expect(w.text()).not.toContain(COPY_STAYS_CONNECTED);
  });

  it("places Deny before Allow as native buttons, neither autofocused", async () => {
    const w = await mountView();
    expect(buttons(w)).toEqual(["Deny", "Allow"]);
    for (const b of w.findAll("button")) {
      expect(b.element.tagName).toBe("BUTTON");
      expect(b.attributes("autofocus")).toBeUndefined();
    }
  });

  it("shows an unnamed client by id and renders a hostile name as text", async () => {
    mocks.fetchConsentClient.mockResolvedValue({ clientId: "example-host", clientName: null });
    let w = await mountView();
    expect(w.get("h1").text()).toContain("Unnamed app example-host");
    w.unmount();
    mocks.fetchConsentClient.mockResolvedValue({
      clientId: "example-host",
      clientName: "<img src=x onerror=alert(1)>",
    });
    w = await mountView();
    expect(w.find("img").exists()).toBe(false);
    expect(w.get("h1").text()).toContain("<img src=x onerror=alert(1)>");
  });

  it("tells the learner where the answer goes when the app registered itself, and only then", async () => {
    let w = await mountView();
    expect(w.find('[data-testid="oauth-destination"]').exists()).toBe(false);
    w.unmount();
    const redirect = encodeURIComponent("https://mcp.mctl.ai/servers-callback");
    visit(`client_id=dcr_abc&redirect_uri=${redirect}&scope=${SCOPE}&sig=s`);
    mocks.fetchConsentClient.mockResolvedValue({ clientId: "dcr_abc", clientName: "Claude" });
    w = await mountView();
    const text = w.get('[data-testid="oauth-destination"]').text();
    expect(text).toContain("Academy has not checked it");
    expect(text).toContain("Your answer goes to mcp.mctl.ai.");
  });

  it("offers no Allow for an unknown scope and labels it Other access", async () => {
    visit(`client_id=example-host&scope=${SCOPE}+constructor&sig=s`);
    const w = await mountView();
    expect(allow(w)).toBeUndefined();
    expect(deny(w)).toBeDefined();
    expect(w.text()).toContain("Other access");
  });

  it("sends exactly one decision on a double click and disables both buttons", async () => {
    const d = deferred();
    mocks.submitConsent.mockReturnValue(d.promise);
    const w = await mountView();
    await allow(w)!.trigger("click");
    await allow(w)!.trigger("click");
    await deny(w)!.trigger("click");
    expect(mocks.submitConsent).toHaveBeenCalledTimes(1);
    expect(mocks.submitConsent).toHaveBeenCalledWith(QUERY, true);
    expect(allow(w)!.attributes("disabled")).toBeDefined();
    expect(deny(w)!.attributes("disabled")).toBeDefined();
    d.resolve({ kind: "redirect", url: `${REDIRECT}?code=abc` });
    await flushPromises();
    expect(mocks.navigateTop).toHaveBeenCalledWith(`${REDIRECT}?code=abc`);
    expect(allow(w)!.attributes("disabled")).toBeDefined();
  });

  it("Deny sends accept:false", async () => {
    mocks.submitConsent.mockResolvedValue({ kind: "redirect", url: `${REDIRECT}?error=access_denied` });
    const w = await mountView();
    await deny(w)!.trigger("click");
    expect(mocks.submitConsent).toHaveBeenCalledWith(QUERY, false);
  });

  // Fence refusal classes (docs/mcp-oauth-request-fence.md; tests/oauth-fence.test.mjs).
  describe("fence refusals", () => {
    it("stale decision after revoke and re-consent: reviews again with the new query, submits nothing", async () => {
      const fresh = `client_id=example-host&scope=${SCOPE}&sig=new&exp=10`;
      mocks.submitConsent.mockResolvedValueOnce({
        kind: "consent-again",
        url: new URL(`${window.location.origin}/oauth/consent?${fresh}`),
      });
      const w = await mountView();
      await allow(w)!.trigger("click");
      await flushPromises();
      expect(mocks.submitConsent).toHaveBeenCalledTimes(1);
      expect(window.location.search).toBe(`?${fresh}`);
      expect(w.text()).toContain("This request changed while the page was open. Review it again.");
      expect(mocks.navigateTop).not.toHaveBeenCalled();
      // The next decision uses the fresh authorization, not the stale query.
      mocks.submitConsent.mockResolvedValueOnce({ kind: "redirect", url: `${REDIRECT}?code=abc` });
      await allow(w)!.trigger("click");
      expect(mocks.submitConsent).toHaveBeenLastCalledWith(fresh, true);
    });

    it("lost race (server_error): return link, no navigation, no Allow offered again", async () => {
      mocks.submitConsent.mockResolvedValue({ kind: "server-error", url: `${REDIRECT}?error=server_error` });
      const w = await mountView();
      await allow(w)!.trigger("click");
      await flushPromises();
      expect(mocks.navigateTop).not.toHaveBeenCalled();
      expect(w.get('[role="alert"]').text()).toContain("Academy could not complete the connection");
      expect(w.get("a").attributes("href")).toBe(`${REDIRECT}?error=server_error`);
      expect(w.get("a").text()).toBe("Return to Example Host");
      expect(allow(w)).toBeUndefined();
      expect(deny(w)).toBeUndefined();
    });

    it("expired signed query (4xx): no longer valid, no actions", async () => {
      mocks.submitConsent.mockResolvedValue({ kind: "invalid" });
      const w = await mountView();
      await allow(w)!.trigger("click");
      await flushPromises();
      expect(w.text()).toContain("This request is no longer valid. Return to your app and start again.");
      expect(w.findAll("button")).toHaveLength(0);
    });

    it("a session revalidation after a 4xx decision keeps the page terminal: no second Allow or Deny", async () => {
      mocks.submitConsent.mockResolvedValue({ kind: "invalid" });
      const w = await mountView();
      await allow(w)!.trigger("click");
      await flushPromises();
      expect(w.findAll("button")).toHaveLength(0);
      mocks.session.value = { isPending: false, data: { user: { id: "u2" } } };
      await flushPromises();
      expect(w.text()).toContain("This request is no longer valid.");
      expect(w.findAll("button")).toHaveLength(0);
      expect(mocks.submitConsent).toHaveBeenCalledTimes(1);
    });
  });

  describe("a session change while a decision is in flight", () => {
    it("does not flip the page under the pending request; the outcome is applied once", async () => {
      const d = deferred();
      mocks.submitConsent.mockReturnValueOnce(d.promise);
      const w = await mountView();
      await allow(w)!.trigger("click");
      // The session revalidates (a tab refocus): pending, then the same user again.
      mocks.session.value = { isPending: true, data: { user: { id: "u1" } } };
      await flushPromises();
      // Mid-revalidation, not only after it: no flicker to a checking page.
      expect(w.text()).not.toContain("Checking your request");
      expect(w.text()).toContain("Connect Example Host to your Academy progress");
      mocks.session.value = { isPending: false, data: { user: { id: "u1" } } };
      await flushPromises();
      expect(w.text()).toContain("Connect Example Host to your Academy progress");
      d.resolve({ kind: "redirect", url: `${REDIRECT}?code=abc` });
      await flushPromises();
      expect(mocks.submitConsent).toHaveBeenCalledTimes(1);
      expect(mocks.navigateTop).toHaveBeenCalledTimes(1);
      expect(mocks.navigateTop).toHaveBeenCalledWith(`${REDIRECT}?code=abc`);
    });

    it("a session lost mid-flight does not show the sign-in page until a retry outcome lands", async () => {
      const d = deferred();
      mocks.submitConsent.mockReturnValueOnce(d.promise);
      const w = await mountView();
      await allow(w)!.trigger("click");
      mocks.session.value = { isPending: false, data: null };
      await flushPromises();
      expect(w.text()).not.toContain("Sign in to review this request");
      d.resolve({ kind: "retry" });
      await flushPromises();
      // The retry left the page as it was; the lost session is applied now.
      expect(w.text()).toContain("Sign in to review this request");
      expect(mocks.submitConsent).toHaveBeenCalledTimes(1);
    });

    it("a redirect outcome wins over a session change that arrived meanwhile", async () => {
      const d = deferred();
      mocks.submitConsent.mockReturnValueOnce(d.promise);
      const w = await mountView();
      await allow(w)!.trigger("click");
      mocks.session.value = { isPending: false, data: null };
      await flushPromises();
      d.resolve({ kind: "redirect", url: `${REDIRECT}?code=abc` });
      await flushPromises();
      expect(mocks.navigateTop).toHaveBeenCalledTimes(1);
      expect(w.text()).not.toContain("Sign in to review this request");
    });
  });

  it("a retryable failure shows an alert and re-enables the actions with the same query", async () => {
    mocks.submitConsent.mockResolvedValueOnce({ kind: "retry" });
    const w = await mountView();
    await allow(w)!.trigger("click");
    await flushPromises();
    expect(w.find('[role="alert"]').exists()).toBe(true);
    expect(allow(w)!.attributes("disabled")).toBeUndefined();
    mocks.submitConsent.mockResolvedValueOnce({ kind: "redirect", url: `${REDIRECT}?code=abc` });
    await allow(w)!.trigger("click");
    expect(mocks.submitConsent).toHaveBeenLastCalledWith(QUERY, true);
  });

  it("a 401 answer shows sign-in with the consent URL as return path and offers no decision", async () => {
    mocks.submitConsent.mockResolvedValue({ kind: "signed-out" });
    const w = await mountView();
    await allow(w)!.trigger("click");
    await flushPromises();
    expect(w.text()).toContain("Continue with GitHub");
    expect(allow(w)).toBeUndefined();
  });

  it("signed out from the start shows sign-in, not the decision", async () => {
    mocks.session.value = { isPending: false, data: null };
    const w = await mountView();
    expect(w.text()).toContain("Continue with GitHub");
    expect(allow(w)).toBeUndefined();
    expect(mocks.submitConsent).not.toHaveBeenCalled();
  });

  it("a request without client_id or scope is invalid with no actions", async () => {
    visit("foo=bar");
    const w = await mountView();
    expect(w.text()).toContain("This request is no longer valid");
    expect(w.findAll("button")).toHaveLength(0);
  });

  it("reports when connecting apps is not available", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ zitadel: null }) })),
    );
    const w = await mountView();
    expect(w.text()).toContain("not available");
    expect(w.findAll("button")).toHaveLength(0);
  });

  it("a page restored from the back/forward cache is not stuck disabled", async () => {
    mocks.submitConsent.mockReturnValue(new Promise(() => {}));
    const w = await mountView();
    await allow(w)!.trigger("click");
    expect(allow(w)!.attributes("disabled")).toBeDefined();
    const event = new Event("pageshow") as PageTransitionEvent;
    Object.defineProperty(event, "persisted", { value: true });
    window.dispatchEvent(event);
    await flushPromises();
    expect(allow(w)!.attributes("disabled")).toBeUndefined();
  });
});
