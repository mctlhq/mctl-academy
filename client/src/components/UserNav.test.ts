import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { ref } from "vue";
import UserNav from "./UserNav.vue";

const signInMocks = vi.hoisted(() => ({ social: vi.fn() }));
vi.mock("../authClient", () => ({
  authClient: { signIn: signInMocks, signOut: vi.fn() },
}));
import { setSyncEnabled, syncStatus } from "../services/progressStore";
import type { UserProfile } from "../types/user";

const user: UserProfile = {
  id: "user-1",
  name: "Dmitrii Mashkov",
  email: "dmitrii@example.com",
  image: null,
  githubLogin: "mashkovd",
};

function stubSignInOptions(body: unknown, ok = true) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ ok, json: async () => body })),
  );
}

describe("UserNav", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("offers a login action to guests", () => {
    const wrapper = mount(UserNav, { props: { user: null, loading: false } });
    expect(wrapper.get("button").text()).toContain("Log in");
  });

  it("shows only the GitHub login when the server has no ZITADEL sign-in", async () => {
    stubSignInOptions({ zitadel: null });
    const wrapper = mount(UserNav, { props: { user: null, loading: false } });
    await flushPromises();
    expect(wrapper.findAll("button")).toHaveLength(1);
    expect(wrapper.find(".signin-zitadel").exists()).toBe(false);
    expect(wrapper.get(".signin-github").attributes("aria-label")).toBe("Log in");
  });

  it("adds the ZITADEL login, with the server's label, when the server offers it", async () => {
    stubSignInOptions({ zitadel: { providerId: "zitadel", label: "MCTL account" } });
    const wrapper = mount(UserNav, { props: { user: null, loading: false } });
    await flushPromises();
    expect(wrapper.get(".signin-zitadel").text()).toContain("Log in with MCTL account");
    // Two buttons side by side: the GitHub one names its provider too.
    expect(wrapper.get(".signin-github").text()).toBe("Log in with GitHub");
    expect(wrapper.get(".signin-github").attributes("aria-label")).toBe("Log in with GitHub");
  });

  it("gives the iconless ZITADEL button a short label for narrow screens", async () => {
    stubSignInOptions({ zitadel: { providerId: "zitadel", label: "MCTL account" } });
    const wrapper = mount(UserNav, { props: { user: null, loading: false } });
    await flushPromises();
    // AppNav.vue hides .signin-label below 560px and shows this one instead;
    // without it the button would be empty on a phone.
    const short = wrapper.get(".signin-zitadel .signin-label-short");
    expect(short.text()).toBe("MCTL account");
    expect(short.attributes("aria-hidden")).toBe("true");
    expect(wrapper.get(".signin-zitadel").attributes("aria-label")).toBe("Log in with MCTL account");
  });

  it("keeps the GitHub login alone when the options cannot be read", async () => {
    stubSignInOptions({}, false);
    const wrapper = mount(UserNav, { props: { user: null, loading: false } });
    await flushPromises();
    expect(wrapper.find(".signin-zitadel").exists()).toBe(false);
  });

  it("shows account identity, logout, and deletion controls for a signed-in learner", () => {
    const wrapper = mount(UserNav, { props: { user, loading: false } });

    expect(wrapper.get("summary").attributes("aria-label")).toContain("mashkovd");
    expect(wrapper.text()).toContain("Log out");
    expect(wrapper.text()).toContain("Delete account");
  });

  it("returns sign-in to the page it started from, once, and shows a failure instead of only logging it", async () => {
    stubSignInOptions({ zitadel: null });
    window.history.pushState({}, "", "/practice?domain=domain-2");
    let resolveStart!: (value: unknown) => void;
    const social = signInMocks.social.mockImplementation(
      () => new Promise((resolve) => (resolveStart = resolve)),
    );
    vi.spyOn(console, "error").mockImplementation(() => {});
    const wrapper = mount(UserNav, { props: { user: null, loading: false } });
    await flushPromises();

    await wrapper.get(".signin-github").trigger("click");
    await wrapper.get(".signin-github").trigger("click");
    expect(social).toHaveBeenCalledTimes(1);
    expect(social).toHaveBeenCalledWith({ provider: "github", callbackURL: "/practice?domain=domain-2" });
    expect(wrapper.text()).toContain("Opening sign-in");

    resolveStart({ error: { message: "boom" } });
    await flushPromises();
    expect(wrapper.get("[role=alert]").text()).toMatch(/Could not open GitHub sign-in/);
    expect(wrapper.get(".signin-github").attributes("disabled")).toBeUndefined();
    window.history.pushState({}, "", "/");
  });

  it("starts the ZITADEL sign-in through signIn.social with the server's provider id", async () => {
    stubSignInOptions({ zitadel: { providerId: "zitadel", label: "MCTL account" } });
    window.history.pushState({}, "", "/practice?domain=domain-3");
    signInMocks.social.mockReset();
    const social = signInMocks.social.mockImplementation(() => new Promise(() => {}));
    const wrapper = mount(UserNav, { props: { user: null, loading: false } });
    await flushPromises();

    await wrapper.get(".signin-zitadel").trigger("click");
    expect(social).toHaveBeenCalledTimes(1);
    expect(social).toHaveBeenCalledWith({ provider: "zitadel", callbackURL: "/practice?domain=domain-3" });
    wrapper.unmount();
    window.history.pushState({}, "", "/");
  });

  it("re-enables sign-in when the page is restored from the back/forward cache", async () => {
    stubSignInOptions({ zitadel: null });
    signInMocks.social.mockImplementation(() => new Promise(() => {}));
    const wrapper = mount(UserNav, { props: { user: null, loading: false } });
    await flushPromises();

    await wrapper.get(".signin-github").trigger("click");
    expect(wrapper.get(".signin-github").attributes("disabled")).toBeDefined();

    const restored = new Event("pageshow") as PageTransitionEvent;
    Object.defineProperty(restored, "persisted", { value: true });
    window.dispatchEvent(restored);
    await flushPromises();

    expect(wrapper.get(".signin-github").attributes("disabled")).toBeUndefined();
    expect(wrapper.text()).not.toContain("Opening sign-in");
    wrapper.unmount();
  });

  it("asks for confirmation in a dialog before deleting the account, and keeps it on failure", async () => {
    const fetchMock = vi.fn(async () => ({ ok: false, json: async () => ({}) }));
    vi.stubGlobal("fetch", fetchMock);
    const wrapper = mount(UserNav, { props: { user, loading: false }, attachTo: document.body });

    await wrapper.get(".user-nav-delete").trigger("click");
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalledWith("/api/account", expect.anything());
    expect(document.body.textContent).toMatch(/cannot be undone/i);

    document.body.querySelector<HTMLButtonElement>(".confirm-submit")!.click();
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith("/api/account", { method: "DELETE" });
    expect(document.body.textContent).toMatch(/Account deletion failed/);
    wrapper.unmount();
  });

  it("R18 shows Connected apps only for a signed-in learner when the server reports connectedApps", async () => {
    stubSignInOptions({ zitadel: null, connectedApps: true });
    const on = mount(UserNav, { props: { user, loading: false } });
    await flushPromises();
    expect(on.text()).toContain("Connected apps");
    on.unmount();

    for (const [body, ok] of [
      [{ zitadel: null }, true],
      [{ zitadel: null, connectedApps: false }, true],
      [{ zitadel: null, connectedApps: "true" }, true],
      [{}, false],
    ] as [unknown, boolean][]) {
      stubSignInOptions(body, ok);
      const wrapper = mount(UserNav, { props: { user, loading: false } });
      await flushPromises();
      expect(wrapper.text(), JSON.stringify(body)).not.toContain("Connected apps");
      wrapper.unmount();
    }

    // A guest never sees it, and nothing asks for the connections.
    const fetchMock = vi.fn(async () => ({
      ok: true,
      json: async () => ({ zitadel: null, connectedApps: true }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const guest = mount(UserNav, { props: { user: null, loading: false } });
    await flushPromises();
    expect(guest.text()).not.toContain("Connected apps");
    expect(fetchMock).not.toHaveBeenCalledWith(
      expect.stringContaining("/api/account/connections"),
      expect.anything(),
    );
    guest.unmount();
  });

  it("reports sync status from the store, never from sign-in alone", async () => {
    stubSignInOptions({ zitadel: null });
    setSyncEnabled(true);
    syncStatus.value = "failed";
    const wrapper = mount(UserNav, { props: { user, loading: false } });
    expect(wrapper.get("[data-testid=sync-status]").text()).toContain("Could not sync progress");
    expect(wrapper.get("[data-testid=sync-status]").text()).toContain("Retry");
    syncStatus.value = "synced";
    await flushPromises();
    expect(wrapper.get("[data-testid=sync-status]").text()).toContain("Progress synced");
    setSyncEnabled(false);
  });

  it("Retry re-runs the sync and refreshes dependants when it succeeds", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({
        ok: true,
        json: async () => (String(url).includes("attempts") ? { attempts: [] } : { zitadel: null }),
      })),
    );
    setSyncEnabled(true);
    syncStatus.value = "failed";
    const syncVersion = ref(0);
    const wrapper = mount(UserNav, { props: { user, loading: false }, global: { provide: { syncVersion } } });
    await wrapper.get(".sync-retry").trigger("click");
    await flushPromises();
    expect(syncStatus.value).toBe("synced");
    expect(syncVersion.value).toBe(1);
    setSyncEnabled(false);
  });
});
