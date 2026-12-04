import { afterEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const html = readFileSync(resolve(process.cwd(), "../server/academy/progress-widget.html"), "utf8");

type Message = { jsonrpc: string; id?: number; method?: string; params?: unknown; result?: unknown };

const progress = {
  totalBankQuestions: 37,
  totalAttempted: 7,
  totalCorrect: 0,
  overallAccuracy: 0,
  totalMistakes: 7,
  totalUnseen: 30,
  solvedPercent: 0,
  domainProgress: [
    { domainTitle: "<b>Access</b>", totalQuestions: 9, correctQuestions: 0, solvedPercent: 0 },
  ],
};

const fromHost = (data: object, source: unknown = window.parent) =>
  window.dispatchEvent(
    new MessageEvent("message", { data: { jsonrpc: "2.0", ...data }, source: source as Window }),
  );

async function boot(hostCapabilities: object = { openLinks: {} }) {
  const sent: Message[] = [];
  vi.spyOn(window, "postMessage").mockImplementation(((m: Message) => void sent.push(m)) as never);
  const doc = new DOMParser().parseFromString(html, "text/html");
  const script = doc.querySelector("script")!.textContent!;
  doc.querySelector("script")!.remove();
  document.body.replaceChildren(...Array.from(doc.body.childNodes).map((n) => document.importNode(n, true)));
  new Function(script)();
  fromHost({ id: sent[0].id, result: { hostCapabilities, hostContext: { theme: "dark" } } });
  await flushPromises();
  return sent;
}

const text = (id: string) => document.getElementById(id)!.textContent;
const visible = () => !document.getElementById("report")!.hidden;

afterEach(() => {
  fromHost({ id: 999, method: "ui/resource-teardown", params: {} });
  vi.restoreAllMocks();
});

describe("progress view", () => {
  it("performs the MCP Apps handshake", async () => {
    const sent = await boot();
    expect(sent[0]).toMatchObject({ method: "ui/initialize", params: { protocolVersion: "2026-01-26" } });
    expect(sent[1]).toMatchObject({ method: "ui/notifications/initialized" });
    expect(document.documentElement.dataset.theme).toBe("dark");
  });

  it("draws the numbers of the tool result, titles as text", async () => {
    await boot();
    fromHost({
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: progress,
        _meta: { "ai.mctl.academy/course": { title: "AI CloudOps Engineer" } },
      },
    });
    expect(visible()).toBe(true);
    expect(text("title")).toBe("AI CloudOps Engineer");
    expect(text("solved")).toBe("0 of 37 questions solved correctly");
    expect([text("unseen"), text("mistakes"), text("accuracy")]).toEqual(["30", "7", "0% (0/7)"]);
    expect(text("domains")).toContain("<b>Access</b>");
    expect(document.querySelector("#domains b")).toBeNull();
  });

  it("never shows an unreadable result as zero progress", async () => {
    await boot();
    for (const params of [
      { isError: true, structuredContent: { error: { code: "progress_unavailable" } } },
      { structuredContent: { ...progress, totalCorrect: undefined } },
      { structuredContent: { ...progress, domainProgress: [{}] } },
      {},
    ]) {
      fromHost({ method: "ui/notifications/tool-result", params: { structuredContent: progress } });
      fromHost({ method: "ui/notifications/tool-result", params });
      expect(visible()).toBe(false);
      expect(text("status")).toBe("Progress could not be read.");
    }
  });

  it("ignores messages that do not come from the host", async () => {
    await boot();
    fromHost({ method: "ui/notifications/tool-result", params: { structuredContent: progress } }, null);
    expect(visible()).toBe(false);
  });

  it("offers the dashboard link only when the host can open links", async () => {
    await boot({});
    expect(document.getElementById("open")!.hidden).toBe(true);
    fromHost({ id: 998, method: "ui/resource-teardown", params: {} });
    const sent = await boot();
    document.getElementById("open")!.click();
    expect(sent.at(-1)).toMatchObject({
      method: "ui/open-link",
      params: { url: "https://academy.mctl.ai/dashboard" },
    });
  });
});
