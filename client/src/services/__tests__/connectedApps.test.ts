import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchConnections, parseConnections, revokeConnection } from "../connectedApps";

const good = {
  clientId: "example-host",
  clientName: "Example Host",
  scopes: ["academy:progress.read"],
  consentedAt: "2026-11-30T10:00:00.000Z",
};

describe("connectedApps service", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("R18 accepts a well-formed body, with a null name", () => {
    expect(parseConnections({ connections: [good, { ...good, clientName: null }] })).toHaveLength(2);
    expect(parseConnections({ connections: [] })).toEqual([]);
  });

  it("R18 rejects malformed bodies instead of reading them as an empty list", () => {
    for (const body of [
      null,
      {},
      { connections: "x" },
      { connections: [null] },
      { connections: [{ ...good, clientId: 1 }] },
      { connections: [{ ...good, clientName: 5 }] },
      { connections: [{ ...good, scopes: "a" }] },
      { connections: [{ ...good, scopes: [1] }] },
      { connections: [{ ...good, consentedAt: "not a date" }] },
      { connections: [{ ...good, consentedAt: undefined }] },
    ]) {
      expect(() => parseConnections(body), JSON.stringify(body)).toThrow();
    }
  });

  it("R18 treats a non-2xx list answer as a failure", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) })),
    );
    await expect(fetchConnections()).rejects.toThrow();
  });

  it("revokes with an encoded client id and checks res.ok", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 204 }));
    vi.stubGlobal("fetch", fetchMock);
    await revokeConnection("a b/c");
    expect(fetchMock).toHaveBeenCalledWith("/api/account/connections/a%20b%2Fc", {
      method: "DELETE",
      credentials: "same-origin",
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500 })),
    );
    await expect(revokeConnection("x")).rejects.toThrow();
  });
});
