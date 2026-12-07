/**
 * MCP clients of both protocol eras over an in-process Hono application (no socket): 2025-11-25 and older
 * through the v1 SDK, 2026-07-28 through the v2 SDK. Used by the tests and the latency run of the session
 * harness.
 */
import { Client as V1Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport as V1Transport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  Client as V2Client,
  StreamableHTTPClientTransport as V2Transport,
} from "@modelcontextprotocol/client";

let ipSeq = 0;
/** @param {{ request: Function }} app @param {string} [ip] */
export function appFetch(app, ip = `203.0.113.${(ipSeq++ % 250) + 1}`) {
  return async (/** @type {any} */ url, /** @type {any} */ init) => {
    const headers = new Headers(init?.headers);
    headers.set("cf-connecting-ip", ip);
    return app.request(String(url), { ...init, headers });
  };
}

/** @type {Record<"legacy" | "modern", (app: { request: Function }, url: string, bearer?: string) => Promise<any>>} */
export const ERAS = {
  legacy: async (app, url, bearer) => {
    const client = new V1Client({ name: "v1-synthetic", version: "0.0.0" });
    await client.connect(
      /** @type {any} */ (
        new V1Transport(new URL(url), {
          fetch: appFetch(app),
          ...(bearer ? { requestInit: { headers: { authorization: `Bearer ${bearer}` } } } : {}),
        })
      ),
    );
    return client;
  },
  modern: async (app, url, bearer) => {
    const client = new V2Client(
      { name: "v2-synthetic", version: "0.0.0" },
      { versionNegotiation: { mode: { pin: "2026-07-28" } } },
    );
    await client.connect(
      new V2Transport(new URL(url), {
        fetch: appFetch(app),
        ...(bearer ? { requestInit: { headers: { authorization: `Bearer ${bearer}` } } } : {}),
      }),
    );
    return client;
  },
};
