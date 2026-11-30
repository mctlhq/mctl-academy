import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import ConnectedAppsDialog from "../ConnectedAppsDialog.vue";

const app = {
  clientId: "example-host",
  clientName: "Example Host",
  scopes: ["academy:progress.read", "offline_access"],
  consentedAt: "2026-11-30T10:00:00.000Z",
};

function mountOpen() {
  return mount(ConnectedAppsDialog, { props: { open: true }, attachTo: document.body });
}
const bodyText = () => document.body.textContent ?? "";

describe("ConnectedAppsDialog", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("R18 shows the load error with Retry, never the empty state, on a failed load", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })),
    );
    const wrapper = mountOpen();
    await flushPromises();
    expect(bodyText()).toContain("Could not load your connected apps.");
    expect(bodyText()).toContain("Retry");
    expect(bodyText()).not.toContain("No apps are connected.");
    wrapper.unmount();
  });

  it("R18 treats a malformed body as a load failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ connections: [{ clientId: 1 }] }) })),
    );
    const wrapper = mountOpen();
    await flushPromises();
    expect(bodyText()).toContain("Could not load your connected apps.");
    wrapper.unmount();
  });

  it("shows the empty state only when the server says there are no apps", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: true, json: async () => ({ connections: [] }) })),
    );
    const wrapper = mountOpen();
    await flushPromises();
    expect(bodyText()).toContain("No apps are connected.");
    wrapper.unmount();
  });

  it("R18 renders a hostile client name as literal text", async () => {
    const name = "<img src=x onerror=alert(1)>";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ connections: [{ ...app, clientName: name }] }),
      })),
    );
    const wrapper = mountOpen();
    await flushPromises();
    expect(bodyText()).toContain(name);
    expect(document.body.querySelector("img")).toBeNull();
    wrapper.unmount();
  });

  it("lists name, plain-language scopes with the raw scope, and a named Disconnect button", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ connections: [app, { ...app, clientId: "anon", clientName: null }] }),
      })),
    );
    const wrapper = mountOpen();
    await flushPromises();
    const list = document.body.querySelector("ul[aria-label='Connected apps']");
    expect(list).not.toBeNull();
    expect(bodyText()).toContain("Example Host");
    expect(bodyText()).toContain("Read your recorded progress");
    expect(bodyText()).toContain("academy:progress.read");
    expect(bodyText()).toContain("Stay connected after you sign out");
    expect(bodyText()).toContain("Unnamed app anon");
    const names = [...document.body.querySelectorAll("button")].map((b) =>
      b.textContent?.replace(/\s+/g, " ").trim(),
    );
    expect(names).toContain("Disconnect Example Host");
    expect(names).toContain("Disconnect Unnamed app anon");
    wrapper.unmount();
  });

  it("R19 asks for confirmation, sends DELETE and reloads; a failed DELETE keeps the item with an alert", async () => {
    let connections = [app];
    let deleteStatus = 500;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === "DELETE") {
        if (deleteStatus === 204) connections = [];
        return { ok: deleteStatus === 204, status: deleteStatus };
      }
      return { ok: true, json: async () => ({ connections }) };
    });
    vi.stubGlobal("fetch", fetchMock);
    const wrapper = mountOpen();
    await flushPromises();

    const disconnect = [...document.body.querySelectorAll<HTMLButtonElement>("button")].find((b) =>
      /Disconnect Example Host/.test(b.textContent ?? ""),
    )!;
    disconnect.click();
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalledWith(expect.stringContaining("example-host"), expect.anything());

    document.body.querySelector<HTMLButtonElement>(".confirm-submit")!.click();
    await flushPromises();
    expect(document.body.querySelector("[role=alert]")?.textContent).toMatch(/Could not disconnect/);
    expect(bodyText()).toContain("Example Host");

    deleteStatus = 204;
    document.body.querySelector<HTMLButtonElement>(".confirm-submit")!.click();
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledWith("/api/account/connections/example-host", {
      method: "DELETE",
      credentials: "same-origin",
    });
    expect(bodyText()).toContain("No apps are connected.");
    wrapper.unmount();
  });
});
