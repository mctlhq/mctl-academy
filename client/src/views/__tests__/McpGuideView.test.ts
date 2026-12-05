import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import McpGuideView from "../McpGuideView.vue";
import McpConnect from "../../components/McpConnect.vue";
import { loadMcpStatus, mcpAvailability } from "../../services/mcpStatus";
import { MCP_HOSTS, MCP_ME_URL, MCP_PERSONAL_HOSTS, MCP_TOOLS, MCP_URL } from "../../seo/mcpGuide.mjs";

const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: {} }] });
const statusFetch = (body: unknown, ok = true) =>
  vi.fn(async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

afterEach(() => vi.unstubAllGlobals());

describe("loadMcpStatus", () => {
  it("maps the server flag to live / off", async () => {
    expect(await loadMcpStatus(statusFetch({ catalog: true, personal: false }))).toBe("live");
    expect(await loadMcpStatus(statusFetch({ catalog: false, personal: false }))).toBe("off");
  });
  it("treats a failed or malformed read as unknown, never as off", async () => {
    expect(await loadMcpStatus(statusFetch({}, false))).toBe("unknown");
    expect(await loadMcpStatus(statusFetch({ catalog: "yes" }))).toBe("unknown");
    expect(
      await loadMcpStatus((async () => Promise.reject(new Error("net"))) as unknown as typeof fetch),
    ).toBe("unknown");
  });
  it("sends no credentials", async () => {
    const f = statusFetch({ catalog: true });
    await loadMcpStatus(f);
    expect((f as unknown as ReturnType<typeof vi.fn>).mock.calls[0][1]).toMatchObject({
      credentials: "omit",
    });
  });
});

describe("McpConnect", () => {
  it("shows the exact URL and states availability from the server", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: false, personal: false }));
    const w = mount(McpConnect, { global: { plugins: [router] } });
    await flushPromises();
    expect(w.get("[data-testid=mcp-url]").text()).toBe(MCP_URL);
    expect(w.get("[role=status]").text()).toMatch(/Not enabled yet/);
    expect(mcpAvailability.value).toBe("off");
  });
  it("lists exactly the documented tools", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: true }));
    const w = mount(McpConnect, { global: { plugins: [router] } });
    await flushPromises();
    for (const t of MCP_TOOLS) expect(w.text()).toContain(t.name);
    expect(w.text()).toMatch(/Live/);
  });
});

describe("McpGuideView", () => {
  it("explains the personal endpoint and reads its availability separately", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: true, personal: false }));
    const w = mount(McpGuideView, { global: { plugins: [router] } });
    await flushPromises();
    expect(w.get("[data-testid=mcp-me-url]").text()).toBe(MCP_ME_URL);
    expect(w.get(".mcp-personal-state").attributes("data-state")).toBe("off");
    for (const h of MCP_PERSONAL_HOSTS) {
      expect(w.get(`[data-personal-host=${h.id}]`).text()).toContain(
        h.status === "verified" ? "Verified" : "Not yet verified",
      );
    }
  });
  it("never reads a missing personal flag as off", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: true }));
    const w = mount(McpGuideView, { global: { plugins: [router] } });
    await flushPromises();
    expect(w.get(".mcp-personal-state").attributes("data-state")).toBe("unknown");
  });
  it("covers ChatGPT, Claude and Cursor and labels unverified hosts honestly", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: true }));
    const w = mount(McpGuideView, { global: { plugins: [router] } });
    await flushPromises();
    for (const h of MCP_HOSTS) {
      const card = w.get(`[data-host=${h.id}]`);
      expect(card.text()).toContain(h.name);
      expect(card.text()).toContain(h.status === "verified" ? "Verified" : "Not yet verified");
    }
    expect(w.text()).not.toMatch(/\bapi key\b.*required|sign in to use/i);
    expect(w.get("[data-host=cursor] pre").text()).toContain(MCP_URL);
  });
  it("links Privacy to the site's own /privacy page, with a link the router does not take over", async () => {
    vi.stubGlobal("fetch", statusFetch({ catalog: true }));
    const w = mount(McpGuideView, { global: { plugins: [router] } });
    await flushPromises();
    const privacy = w.findAll("a").find((a) => a.text() === "Privacy");
    expect(privacy?.attributes("href")).toBe("/privacy");

    // /privacy is a lazy route. A RouterLink would cancel the click and import
    // the view's chunk, which a tab opened before a deploy can no longer get.
    // The click must be left to the browser. The listener sits above the link,
    // so it sees what the link's own handlers did, and then stops jsdom from
    // trying to navigate.
    const push = vi.spyOn(router, "push");
    let takenOver: boolean | undefined;
    w.element.addEventListener("click", (event: Event) => {
      takenOver = event.defaultPrevented;
      event.preventDefault();
    });
    await privacy?.trigger("click");
    expect(takenOver).toBe(false);
    expect(push).not.toHaveBeenCalled();
    push.mockRestore();
  });
});
