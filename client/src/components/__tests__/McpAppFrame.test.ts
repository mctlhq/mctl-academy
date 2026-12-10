import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises, mount } from "@vue/test-utils";
import { createMemoryHistory, createRouter } from "vue-router";
import McpAppFrame from "../McpAppFrame.vue";

const router = createRouter({
  history: createMemoryHistory(),
  routes: [{ path: "/:p(.*)*", component: {} }],
});
const CATALOG = { structuredContent: { courses: [] } };

afterEach(() => vi.useRealTimers());

function mountFrame(callTool = vi.fn(async () => CATALOG), handshakeTimeoutMs = 10_000) {
  const w = mount(McpAppFrame, {
    props: { callTool, handshakeTimeoutMs },
    global: { plugins: [router] },
    attachTo: document.body,
  });
  const iframe = w.get("iframe").element as HTMLIFrameElement;
  const sent: unknown[] = [];
  vi.spyOn(iframe.contentWindow as Window, "postMessage").mockImplementation((m: unknown) => {
    sent.push(m);
  });
  /** A message as the frame would post it; `source` and `origin` can be forged by a test. */
  const fromFrame = (data: unknown, over: { source?: unknown; origin?: string } = {}) =>
    window.dispatchEvent(
      new MessageEvent("message", {
        data,
        origin: over.origin ?? "null",
        source: (over.source ?? iframe.contentWindow) as MessageEventSource,
      }),
    );
  return { w, iframe, sent, callTool, fromFrame };
}

describe("McpAppFrame", () => {
  it("frames the versioned view sandboxed, without same-origin", () => {
    const { iframe, w } = mountFrame();
    expect(iframe.getAttribute("src")).toBe("/app-frame/catalog/1.1.0");
    expect(iframe.getAttribute("sandbox")).toBe("allow-scripts");
    w.unmount();
  });

  it("answers the handshake and hands over the catalogue once the view is initialized", async () => {
    const { sent, fromFrame, callTool, w } = mountFrame();
    fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} });
    await flushPromises();
    expect(sent[0]).toMatchObject({
      id: 1,
      result: { hostCapabilities: { serverTools: {}, openLinks: {} } },
    });
    fromFrame({ jsonrpc: "2.0", method: "ui/notifications/initialized", params: {} });
    await flushPromises();
    expect(sent[1]).toEqual({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: CATALOG });
    expect(callTool).toHaveBeenCalledTimes(1);
    w.unmount();
  });

  it("ignores messages from any other window or origin", async () => {
    const { sent, fromFrame, callTool, w } = mountFrame();
    fromFrame({ jsonrpc: "2.0", id: 1, method: "ui/initialize" }, { source: window });
    fromFrame({ jsonrpc: "2.0", id: 2, method: "ui/initialize" }, { origin: "https://evil.example" });
    fromFrame(
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "academy_catalog" } },
      { source: window },
    );
    await flushPromises();
    expect(sent).toEqual([]);
    expect(callTool).toHaveBeenCalledTimes(1); // the prefetch only
    w.unmount();
  });

  it("a link to the page it is on scrolls to the course list; another link navigates", async () => {
    await router.push("/");
    const list = document.createElement("h2");
    list.id = "home-courses-title";
    document.body.append(list);
    const scroll = vi.fn();
    list.scrollIntoView = scroll;
    const { sent, fromFrame, w } = mountFrame();
    fromFrame({ jsonrpc: "2.0", id: 7, method: "ui/open-link", params: { url: "https://academy.mctl.ai/" } });
    await flushPromises();
    expect(sent.at(-1)).toEqual({ jsonrpc: "2.0", id: 7, result: {} });
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(router.currentRoute.value.fullPath).toBe("/");
    fromFrame({
      jsonrpc: "2.0",
      id: 8,
      method: "ui/open-link",
      params: { url: "https://academy.mctl.ai/courses/course-one" },
    });
    await flushPromises();
    expect(sent.at(-1)).toEqual({ jsonrpc: "2.0", id: 8, result: {} });
    expect(router.currentRoute.value.fullPath).toBe("/courses/course-one");
    expect(scroll).toHaveBeenCalledTimes(1);
    list.remove();
    w.unmount();
  });

  it("hands over a failed catalogue read as an error result, never as an empty list", async () => {
    const { sent, fromFrame, w } = mountFrame(vi.fn(async () => Promise.reject(new Error("429"))));
    fromFrame({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    await flushPromises();
    expect(sent[0]).toMatchObject({ method: "ui/notifications/tool-result", params: { isError: true } });
    w.unmount();
  });

  it("says so when the view never connects", async () => {
    vi.useFakeTimers();
    const { w } = mountFrame(undefined, 50);
    vi.advanceTimersByTime(60);
    await flushPromises();
    expect(w.get("[data-testid=mcp-app-fallback]").text()).toMatch(/could not load/);
    expect(w.get("iframe").attributes("hidden")).toBeDefined();
    w.unmount();
  });

  it("loads eagerly, so a handshake after the fallback still brings the app back", async () => {
    vi.useFakeTimers();
    const { w, fromFrame } = mountFrame(undefined, 50);
    // A lazy frame hidden by the fallback would never load and never answer.
    expect(w.get("iframe").attributes("loading")).toBeUndefined();
    vi.advanceTimersByTime(60);
    await flushPromises();
    expect(w.find("[data-testid=mcp-app-fallback]").exists()).toBe(true);
    fromFrame({ jsonrpc: "2.0", method: "ui/notifications/initialized" });
    await flushPromises();
    expect(w.find("[data-testid=mcp-app-fallback]").exists()).toBe(false);
    expect(w.get("iframe").attributes("hidden")).toBeUndefined();
    w.unmount();
  });

  it("follows the view's height within bounds", async () => {
    const { iframe, fromFrame, w } = mountFrame();
    fromFrame({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 512.2 } });
    await flushPromises();
    expect(iframe.style.height).toBe("513px");
    fromFrame({ jsonrpc: "2.0", method: "ui/notifications/size-changed", params: { height: 99999 } });
    await flushPromises();
    expect(iframe.style.height).toBe("640px");
    w.unmount();
  });
});
