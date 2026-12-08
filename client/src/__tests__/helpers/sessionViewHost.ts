import { vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

// A host stand-in for the session view tests of issue #711 (A8a): it mounts a view document in jsdom, answers
// `tools/call` from a function the test gives it, and keeps every message the view sent. The practice suite of
// view 1.0.0 (sessionWidget.test.ts) has its own copy of this machinery and is not changed by it.

export type Loose = ReturnType<typeof JSON.parse>;
export type Message = { jsonrpc: string; id?: number; method?: string; params?: Loose; result?: unknown };
export type Tool = (name: string, args: Loose) => unknown;

export const viewHtml = (file: string) =>
  readFileSync(resolve(process.cwd(), "../tests/session-app", file), "utf8");

export const fromHost = (data: object, source: unknown = window.parent) =>
  window.dispatchEvent(
    new MessageEvent("message", { data: { jsonrpc: "2.0", ...data }, source: source as Window }),
  );

/** A tool result as the host delivers it to the view. */
export const deliverResult = (params: object) => fromHost({ method: "ui/notifications/tool-result", params });

export const page = () => document.getElementById("view")!.textContent!;
export const heading = () => document.querySelector("#view h1")?.textContent;
export const status = () => document.getElementById("status")!.textContent;
export const buttons = () => Array.from(document.querySelectorAll<HTMLButtonElement>("#view button"));
export const button = (label: string) => buttons().find((b) => b.textContent === label);
export const radios = () =>
  Array.from(document.querySelectorAll<HTMLInputElement>("#view input[type=radio]"));
export const choose = (id: string) =>
  radios()
    .find((r) => r.value === id)!
    .click();

export async function mount(html: string, hostCapabilities: object = { serverTools: {}, openLinks: {} }) {
  const sent: Message[] = [];
  vi.spyOn(window, "postMessage").mockImplementation(((m: Message) => void sent.push(m)) as never);
  const doc = new DOMParser().parseFromString(html, "text/html");
  const script = doc.querySelector("script")!.textContent!;
  doc.querySelector("script")!.remove();
  document.body.replaceChildren(...Array.from(doc.body.childNodes).map((n) => document.importNode(n, true)));
  new Function(script)();
  fromHost({ id: sent[0].id, result: { hostCapabilities, hostContext: { theme: "dark" } } });
  await flushPromises();
  const answered = new Set<number>();
  const calls = () => sent.filter((m) => m.method === "tools/call");
  /** Answers every call the view has sent and not yet had answered, until it sends no more. */
  const settle = async (tool: Tool) => {
    for (let round = 0; round < 25; round += 1) {
      const pending = calls().filter((m) => !answered.has(m.id!));
      if (pending.length === 0) return;
      for (const m of pending) {
        answered.add(m.id!);
        fromHost({ id: m.id, result: tool(m.params.name, m.params.arguments) });
      }
      await flushPromises();
    }
    throw new Error("the view kept sending calls");
  };
  /**
   * As `settle`, for a tool that answers asynchronously (a call through a real MCP client). A tool that throws is
   * answered with a JSON-RPC error carrying the thrown code and message, as a host forwarding a transport failure
   * (for example a 429 of the limiter) would.
   */
  const settleAsync = async (tool: (name: string, args: Loose) => Promise<unknown>) => {
    for (let round = 0; round < 25; round += 1) {
      const pending = calls().filter((m) => !answered.has(m.id!));
      if (pending.length === 0) return;
      for (const m of pending) {
        answered.add(m.id!);
        try {
          fromHost({ id: m.id, result: await tool(m.params.name, m.params.arguments) });
        } catch (e) {
          const err = e as { code?: number; message?: string };
          fromHost({ id: m.id, error: { code: err.code ?? -32603, message: String(err.message ?? e) } });
        }
      }
      await flushPromises();
    }
    throw new Error("the view kept sending calls");
  };
  return { sent, calls, settle, settleAsync };
}

export const teardown = () => fromHost({ id: 999, method: "ui/resource-teardown", params: {} });
