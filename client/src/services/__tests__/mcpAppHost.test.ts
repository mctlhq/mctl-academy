import { describe, expect, it, vi } from "vitest";
import {
  APP_FRAME_PROTOCOL,
  answerFrameRequest,
  callPublicTool,
  frameToolArgs,
  sitePath,
  type HostDeps,
} from "../mcpAppHost";

const ORIGINS = ["https://academy.mctl.ai", "http://127.0.0.1:3000"];

function deps(over: Partial<HostDeps> = {}): HostDeps {
  return {
    callTool: vi.fn(async () => ({ structuredContent: { courses: [] } })),
    openPath: vi.fn(() => true),
    context: () => ({ theme: "dark", styles: { variables: {} }, displayMode: "inline" }),
    siteOrigins: ORIGINS,
    ...over,
  };
}

const req = (method: string, params?: unknown) => ({ jsonrpc: "2.0" as const, id: 7, method, params });

describe("frameToolArgs", () => {
  it("allows exactly the two public catalogue tools with their documented arguments", () => {
    expect(frameToolArgs("academy_catalog", {})).toEqual({ name: "academy_catalog", args: {} });
    expect(frameToolArgs("academy_catalog", undefined)).toEqual({ name: "academy_catalog", args: {} });
    expect(frameToolArgs("academy_course", { courseId: "ai-leader" })).toEqual({
      name: "academy_course",
      args: { courseId: "ai-leader" },
    });
  });
  it("refuses every other tool, extra arguments and malformed ids", () => {
    expect(frameToolArgs("academy_get_progress", { courseId: "ai-leader" })).toBeNull();
    expect(frameToolArgs("practice_answer", {})).toBeNull();
    expect(frameToolArgs("academy_catalog", { x: 1 })).toBeNull();
    expect(frameToolArgs("academy_course", { courseId: "ai-leader", userId: "u" })).toBeNull();
    expect(frameToolArgs("academy_course", { courseId: "../admin" })).toBeNull();
    expect(frameToolArgs("academy_course", { courseId: 3 })).toBeNull();
    expect(frameToolArgs("academy_course", undefined)).toBeNull();
  });
});

describe("sitePath", () => {
  it("maps a link into this site to its path", () => {
    expect(sitePath("https://academy.mctl.ai/courses/ai-leader", ORIGINS)).toBe("/courses/ai-leader");
    expect(sitePath("https://academy.mctl.ai/", ORIGINS)).toBe("/");
    expect(sitePath("http://127.0.0.1:3000/practice?course=a", ORIGINS)).toBe("/practice?course=a");
  });
  it("refuses any other origin or scheme", () => {
    for (const url of [
      "https://evil.example/courses",
      "https://academy.mctl.ai.evil.example/",
      "javascript:alert(1)",
      "//academy.mctl.ai/x",
      "not a url",
      42,
    ]) {
      expect(sitePath(url, ORIGINS), String(url)).toBeNull();
    }
  });
});

describe("answerFrameRequest", () => {
  it("answers ui/initialize with server tools and links, and no other capability", async () => {
    const answer = await answerFrameRequest(req("ui/initialize", {}), deps());
    expect(answer).toMatchObject({ id: 7, result: { protocolVersion: APP_FRAME_PROTOCOL } });
    expect(Object.keys((answer?.result as { hostCapabilities: object }).hostCapabilities).sort()).toEqual([
      "openLinks",
      "serverTools",
    ]);
  });

  it("passes an allowed call to the tool and returns its result", async () => {
    const d = deps();
    const answer = await answerFrameRequest(
      req("tools/call", { name: "academy_course", arguments: { courseId: "ai-leader" } }),
      d,
    );
    expect(d.callTool).toHaveBeenCalledWith("academy_course", { courseId: "ai-leader" });
    expect(answer?.result).toEqual({ structuredContent: { courses: [] } });
  });

  it("never reaches the tool for a call outside the allowlist", async () => {
    const d = deps();
    const answer = await answerFrameRequest(
      req("tools/call", { name: "academy_get_progress", arguments: { courseId: "ai-leader" } }),
      d,
    );
    expect(d.callTool).not.toHaveBeenCalled();
    expect(answer?.error?.code).toBe(-32602);
  });

  it("reports a failed call as an error, not as an empty result", async () => {
    const d = deps({ callTool: vi.fn(async () => Promise.reject(new Error("429"))) });
    const answer = await answerFrameRequest(req("tools/call", { name: "academy_catalog", arguments: {} }), d);
    expect(answer?.result).toBeUndefined();
    expect(answer?.error?.code).toBe(-32603);
  });

  it("opens only links into this site", async () => {
    const d = deps();
    expect(
      (await answerFrameRequest(req("ui/open-link", { url: "https://academy.mctl.ai/courses/x" }), d))
        ?.result,
    ).toEqual({});
    expect(d.openPath).toHaveBeenCalledWith("/courses/x");
    const off = await answerFrameRequest(req("ui/open-link", { url: "https://evil.example/" }), d);
    expect(off?.error?.code).toBe(-32602);
    expect(d.openPath).toHaveBeenCalledTimes(1);
  });

  it("refuses unknown methods and ignores notifications and responses", async () => {
    expect((await answerFrameRequest(req("ui/request-display-mode", {}), deps()))?.error?.code).toBe(-32601);
    expect(
      await answerFrameRequest({ jsonrpc: "2.0", method: "ui/notifications/initialized" }, deps()),
    ).toBeNull();
    expect(await answerFrameRequest({ jsonrpc: "2.0", id: 1, result: {} }, deps())).toBeNull();
  });
});

describe("callPublicTool", () => {
  const ok = (body: unknown, status = 200) =>
    vi.fn(async () => ({ ok: status < 400, status, json: async () => body })) as unknown as typeof fetch;

  it("posts one tools/call to this site's /mcp without credentials", async () => {
    const f = ok({ jsonrpc: "2.0", id: 1, result: { structuredContent: { courses: [] } } });
    await expect(callPublicTool("academy_catalog", {}, f)).resolves.toEqual({
      structuredContent: { courses: [] },
    });
    const [url, init] = (f as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0];
    expect(url).toBe("/mcp");
    expect(init.credentials).toBe("omit");
    expect(new Headers(init.headers).has("authorization")).toBe(false);
    expect(JSON.parse(String(init.body))).toMatchObject({
      method: "tools/call",
      params: { name: "academy_catalog", arguments: {} },
    });
  });

  it("rejects a refused, failed or malformed answer instead of resolving it as empty", async () => {
    await expect(callPublicTool("academy_catalog", {}, ok({}, 429))).rejects.toThrow();
    await expect(
      callPublicTool("academy_catalog", {}, ok({ jsonrpc: "2.0", id: 1, error: { code: 1, message: "x" } })),
    ).rejects.toThrow();
    await expect(callPublicTool("academy_catalog", {}, ok({ jsonrpc: "2.0", id: 1 }))).rejects.toThrow();
    await expect(callPublicTool("academy_catalog", {}, ok("nope"))).rejects.toThrow();
  });
});
