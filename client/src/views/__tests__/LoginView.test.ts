import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";

const mocks = vi.hoisted(() => ({
  session: { value: { isPending: false, data: null as { user: { id: string } } | null } },
  social: vi.fn(async () => ({})),
}));

vi.mock("../../authClient", () => ({
  authClient: { useSession: () => mocks.session, signIn: { social: mocks.social } },
}));

import LoginView from "../LoginView.vue";

const QUERY = "client_id=example-host&scope=academy%3Aprogress.read&sig=s&exp=9";

describe("LoginView", () => {
  beforeEach(() => {
    mocks.session.value = { isPending: false, data: null };
    mocks.social.mockClear();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ zitadel: null, connectedApps: true }) })),
    );
    window.history.replaceState(null, "", `/login?${QUERY}`);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("forwards the signed query as oauth_query and takes no return URL from it", async () => {
    window.history.replaceState(null, "", `/login?${QUERY}&return=https%3A%2F%2Fevil.example`);
    const w = mount(LoginView, { attachTo: document.body });
    await flushPromises();
    await w.findAll("button")[0].trigger("click");
    expect(mocks.social).toHaveBeenCalledTimes(1);
    const body = (mocks.social.mock.calls as unknown[][])[0][0] as Record<string, unknown>;
    expect(body.provider).toBe("github");
    expect(body.callbackURL).toBe("/");
    expect(body.oauth_query).toBe(`${QUERY}&return=https%3A%2F%2Fevil.example`);
  });

  it("with reviewer sign-in on, its open form comes before GitHub", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ zitadel: null, connectedApps: true, reviewerLogin: true }),
      })),
    );
    const w = mount(LoginView, { attachTo: document.body });
    await flushPromises();
    expect(w.find("details").exists()).toBe(false);
    expect(w.find('input[type="email"]').exists()).toBe(true);
    expect(w.find('input[type="password"]').exists()).toBe(true);
    expect(w.text()).toContain("They do not work on GitHub");
    expect(w.findAll("button").map((b) => b.text())).toEqual(["Sign in", "Continue with GitHub"]);
  });

  it("with reviewer sign-in off it offers GitHub only", async () => {
    const w = mount(LoginView, { attachTo: document.body });
    await flushPromises();
    expect(w.find("form").exists()).toBe(false);
    expect(w.findAll("button").map((b) => b.text())).toEqual(["Continue with GitHub"]);
  });

  it("with connected apps off it offers no sign-in and no continue", async () => {
    mocks.session.value = { isPending: false, data: { user: { id: "u1" } } };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ zitadel: null, connectedApps: false }) })),
    );
    const w = mount(LoginView, { attachTo: document.body });
    await flushPromises();
    expect(w.text()).toContain("not accepting app connections");
    expect(w.findAll("button")).toHaveLength(0);
  });

  it("an unreadable flag is unavailable, not on", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("network");
      }),
    );
    const w = mount(LoginView, { attachTo: document.body });
    await flushPromises();
    expect(w.text()).toContain("not accepting app connections");
    expect(w.findAll("button")).toHaveLength(0);
  });

  it("without a signed query it offers no sign-in", async () => {
    window.history.replaceState(null, "", "/login?next=https%3A%2F%2Fevil.example");
    const w = mount(LoginView, { attachTo: document.body });
    await flushPromises();
    expect(w.text()).toContain("This request is no longer valid");
    expect(w.findAll("button")).toHaveLength(0);
  });

  it("a signed-in learner continues to the provider's authorize endpoint only", async () => {
    mocks.session.value = { isPending: false, data: { user: { id: "u1" } } };
    const assign = vi.fn();
    vi.spyOn(window, "location", "get").mockReturnValue({
      ...window.location,
      assign,
      search: `?${QUERY}`,
    } as unknown as Location);
    const w = mount(LoginView, { attachTo: document.body });
    await flushPromises();
    await w.get("button").trigger("click");
    expect(assign).toHaveBeenCalledWith(`/api/auth/oauth2/authorize?${QUERY}`);
  });
});
