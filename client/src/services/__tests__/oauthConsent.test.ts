import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  appDisplayName,
  authorizeContinueUrl,
  classifyConsentUrl,
  fetchConsentClient,
  isKnownScope,
  isPracticeScope,
  parseConsentQuery,
  scopeLabel,
  submitConsent,
} from "../oauthConsent";

// Loaded by path: the server module has no declarations, so it stays out of the client's type check.
const DCR_MODULE = pathToFileURL(resolve(process.cwd(), "../server/academy/dcr.mjs")).href;
const { DCR_REDIRECT_ALLOWLIST } = (await import(/* @vite-ignore */ DCR_MODULE)) as {
  DCR_REDIRECT_ALLOWLIST: readonly string[];
};

const ORIGIN = window.location.origin;
const REDIRECT = "http://127.0.0.1:9/cb";
const CURSOR = "cursor://anysphere.cursor-mcp/oauth/callback";

afterEach(() => vi.unstubAllGlobals());

function stubFetch(response: { status: number; body?: unknown } | Error) {
  const fn = vi.fn<(url: string, init?: RequestInit) => Promise<unknown>>(async () => {
    if (response instanceof Error) throw response;
    return {
      ok: response.status >= 200 && response.status < 300,
      status: response.status,
      json: async () => response.body,
    };
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

describe("scope labels", () => {
  it("labels the Academy scopes and nothing else", () => {
    expect(scopeLabel("academy:progress.read")).toBe("Read your recorded progress");
    expect(scopeLabel("academy:practice.read")).toBe(
      "Read your practice sessions, including questions and your answers",
    );
    expect(scopeLabel("academy:practice.write")).toBe(
      "Start and end practice sessions and record answers for you",
    );
    expect(isPracticeScope("academy:practice.read")).toBe(true);
    expect(isPracticeScope("academy:practice.write")).toBe(true);
    expect(isPracticeScope("academy:progress.read")).toBe(false);
    expect(isPracticeScope("offline_access")).toBe(false);
    expect(scopeLabel("offline_access")).toBe("Stay connected after you sign out");
    expect(scopeLabel("academy:progress.write")).toBe("Other access");
  });

  it("resolves prototype keys to Other access, never an inherited member", () => {
    for (const scope of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect(scopeLabel(scope)).toBe("Other access");
      expect(isKnownScope(scope)).toBe(false);
    }
  });
});

describe("parseConsentQuery", () => {
  it("keeps the raw query byte for byte, including + and %20 and ordering", () => {
    const raw = "sig=a%2Bb&scope=academy%3Aprogress.read+offline_access&client_id=c%201&exp=9&state=x%20y";
    const parsed = parseConsentQuery(`?${raw}`);
    expect(parsed?.raw).toBe(raw);
    expect(parsed?.clientId).toBe("c 1");
    expect(parsed?.scopes).toEqual(["academy:progress.read", "offline_access"]);
  });

  it("names where the answer goes only for a client that registered itself", () => {
    const destination = (clientId: string, redirect?: string) =>
      parseConsentQuery(
        `?${new URLSearchParams({ client_id: clientId, scope: "s", ...(redirect ? { redirect_uri: redirect } : {}) })}`,
      )?.destination;
    expect(destination("dcr_a", "https://mcp.mctl.ai/servers-callback")).toBe("mcp.mctl.ai");
    expect(destination("dcr_a", "http://localhost:8787/callback")).toBe("localhost:8787 on this device");
    expect(destination("dcr_a", CURSOR)).toBe(CURSOR);
    expect(destination("dcr_a", "https://mcp.mctl.ai@evil.example/cb")).toBe("evil.example");
    for (const unreadable of [undefined, "not a uri"]) {
      expect(destination("dcr_a", unreadable)).toBe("an address Academy could not read");
    }
    expect(destination("example-host", REDIRECT)).toBeNull();
  });

  it("returns null without a client_id or a scope", () => {
    expect(parseConsentQuery("")).toBeNull();
    expect(parseConsentQuery("?client_id=c")).toBeNull();
    expect(parseConsentQuery("?scope=x")).toBeNull();
    expect(parseConsentQuery("?client_id=c&scope=")).toBeNull();
  });
});

describe("classifyConsentUrl (the cases of tests/oauth-fence.test.mjs outcomeOf)", () => {
  it("a code on the redirect URI is a redirect", () => {
    expect(classifyConsentUrl(`${REDIRECT}?code=abc&state=s`, ORIGIN).kind).toBe("redirect");
  });
  it("error=access_denied on the redirect URI is a redirect", () => {
    expect(classifyConsentUrl(`${REDIRECT}?error=access_denied`, ORIGIN).kind).toBe("redirect");
  });
  it("a redirect back to Academy's consent page is consent-again", () => {
    expect(classifyConsentUrl(`${ORIGIN}/oauth/consent?client_id=c&scope=s&sig=x`, ORIGIN).kind).toBe(
      "consent-again",
    );
    expect(classifyConsentUrl("/oauth/consent?client_id=c", ORIGIN).kind).toBe("consent-again");
  });
  it("error=server_error on the redirect URI is server-error", () => {
    expect(classifyConsentUrl(`${REDIRECT}?error=server_error`, ORIGIN).kind).toBe("server-error");
  });
  it("Cursor's own-scheme callback is classified like any redirect URI", () => {
    const url = `${CURSOR}?code=abc&state=s`;
    expect(classifyConsentUrl(url, ORIGIN)).toEqual({ kind: "redirect", url });
    expect(classifyConsentUrl(`${CURSOR}?error=access_denied&state=s`, ORIGIN).kind).toBe("redirect");
    expect(classifyConsentUrl(`${CURSOR}?error=server_error`, ORIGIN).kind).toBe("server-error");
    expect(classifyConsentUrl(CURSOR, ORIGIN).kind).toBe("invalid");
  });
  it("no other scheme, host or path of an own-scheme URL is followed", () => {
    for (const target of [
      "cursor://anysphere.cursor-mcp/oauth/callback/extra",
      "cursor://anysphere.cursor-mcp/oauth",
      "cursor://anysphere.cursor-retrieval/oauth/callback",
      "cursor://u:p@anysphere.cursor-mcp/oauth/callback",
      "cursor:anysphere.cursor-mcp/oauth/callback",
      "evil://anysphere.cursor-mcp/oauth/callback",
      "javascript://anysphere.cursor-mcp/oauth/callback",
      "javascript:alert(1)//",
    ]) {
      expect(classifyConsentUrl(`${target}?code=abc`, ORIGIN).kind, target).toBe("invalid");
    }
  });
  it("every redirect URI the server lets a client register is one the page follows", () => {
    expect(DCR_REDIRECT_ALLOWLIST).toContain(CURSOR);
    for (const uri of DCR_REDIRECT_ALLOWLIST) {
      expect(classifyConsentUrl(`${uri}?code=abc`, ORIGIN).kind, uri).toBe("redirect");
    }
  });
  it("any other error, a bare redirect, a non-http(s) URL or no URL is invalid", () => {
    for (const target of [
      `${REDIRECT}?error=invalid_request`,
      REDIRECT,
      "javascript:alert(1)",
      "data:text/html,x",
      `${ORIGIN}/elsewhere`,
      "",
      undefined,
      42,
    ]) {
      expect(classifyConsentUrl(target, ORIGIN).kind, String(target)).toBe("invalid");
    }
  });
});

describe("submitConsent", () => {
  it("sends exactly { accept, oauth_query } and nothing else", async () => {
    const fetchMock = stubFetch({ status: 200, body: { url: `${REDIRECT}?code=abc` } });
    const raw = "client_id=c&scope=academy%3Aprogress.read&sig=s+1";
    const outcome = await submitConsent(raw, true);
    expect(outcome.kind).toBe("redirect");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("/api/auth/oauth2/consent");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(String(init?.body))).toEqual({ accept: true, oauth_query: raw });
    expect(Object.keys(JSON.parse(String(init?.body))).sort()).toEqual(["accept", "oauth_query"]);
  });

  it("sends accept:false for Deny", async () => {
    const fetchMock = stubFetch({ status: 200, body: { url: `${REDIRECT}?error=access_denied` } });
    expect((await submitConsent("client_id=c&scope=s", false)).kind).toBe("redirect");
    expect(JSON.parse(String(fetchMock.mock.calls[0][1]?.body)).accept).toBe(false);
  });

  it("maps 200 answers by target URL", async () => {
    stubFetch({ status: 200, body: { url: `${ORIGIN}/oauth/consent?client_id=c&scope=s` } });
    expect((await submitConsent("q=1", true)).kind).toBe("consent-again");
    stubFetch({ status: 200, body: { url: `${REDIRECT}?error=server_error` } });
    expect((await submitConsent("q=1", true)).kind).toBe("server-error");
    stubFetch({ status: 200, body: { url: "javascript:alert(1)" } });
    expect((await submitConsent("q=1", true)).kind).toBe("invalid");
    stubFetch({ status: 200, body: {} });
    expect((await submitConsent("q=1", true)).kind).toBe("invalid");
  });

  it("maps statuses and failures", async () => {
    stubFetch({ status: 503, body: { error: "temporarily_unavailable" } });
    expect((await submitConsent("q=1", true)).kind).toBe("retry");
    stubFetch({ status: 429, body: {} });
    expect((await submitConsent("q=1", true)).kind).toBe("retry");
    stubFetch({ status: 401, body: {} });
    expect((await submitConsent("q=1", true)).kind).toBe("signed-out");
    stubFetch({ status: 400, body: { error: "invalid_signature" } });
    expect((await submitConsent("q=1", true)).kind).toBe("invalid");
    stubFetch(new TypeError("network"));
    expect((await submitConsent("q=1", true)).kind).toBe("retry");
  });
});

describe("fetchConsentClient", () => {
  it("keeps only the client name from the provider's public fields", async () => {
    stubFetch({
      status: 200,
      body: {
        client_id: "c",
        client_name: "Example Host",
        contacts: ["a@example.test"],
        metadata: { audit: "secret" },
      },
    });
    const client = await fetchConsentClient("c");
    expect(client).toEqual({ clientId: "c", clientName: "Example Host" });
    expect(Object.keys(client).sort()).toEqual(["clientId", "clientName"]);
  });

  it("has no name on a failure or an empty name, and the display name falls back to the id", async () => {
    stubFetch({ status: 404, body: {} });
    expect(await fetchConsentClient("c")).toEqual({ clientId: "c", clientName: null });
    stubFetch({ status: 200, body: { client_name: "  " } });
    const empty = await fetchConsentClient("c");
    expect(appDisplayName(empty)).toBe("Unnamed app c");
    stubFetch(new TypeError("network"));
    expect((await fetchConsentClient("c")).clientName).toBeNull();
  });
});

describe("authorizeContinueUrl (the only target /login may return to)", () => {
  it("is the provider authorize endpoint with the signed query intact", () => {
    const raw = "client_id=c&scope=s&sig=abc&exp=1";
    expect(authorizeContinueUrl(`?${raw}`)).toBe(`/api/auth/oauth2/authorize?${raw}`);
  });

  it("never follows a target named in the query", () => {
    const raw =
      "client_id=c&sig=abc&redirect_uri=https%3A%2F%2Fevil.example%2F&return=https%3A%2F%2Fevil.example";
    const url = authorizeContinueUrl(`?${raw}`);
    expect(url?.startsWith("/api/auth/oauth2/authorize?")).toBe(true);
    expect(url?.startsWith("//")).toBe(false);
  });

  it("is null without a signature or client id", () => {
    expect(authorizeContinueUrl("")).toBeNull();
    expect(authorizeContinueUrl("?client_id=c")).toBeNull();
    expect(authorizeContinueUrl("?sig=abc")).toBeNull();
    expect(authorizeContinueUrl("?next=https://evil.example")).toBeNull();
  });
});
