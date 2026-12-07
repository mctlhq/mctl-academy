/**
 * The real server for the client tests of the web practice sessions (issue #709, A6): server/app.mjs with
 * ACADEMY_SESSIONS and ACADEMY_WEB_PRACTICE_SESSIONS on, a throwaway PostgreSQL database that its own boot
 * migrates, a synthetic question bank (invented stems, no Academy content), and a `fetch` that sends every
 * request of the client code straight into the app (`app.request`) with a chosen login cookie. Nothing runs
 * unless DATABASE_URL names a PostgreSQL server (`startRealServer` returns null, and a test skips), exactly
 * like the server suites; under CI it throws instead, so CI cannot pass by skipping.
 *
 * Failure injection sits in `intercept`: a request can be answered by a stub, fail before it leaves, or be
 * sent to the server and then lose its response (the case a flaky network makes: the write is committed, the
 * client never hears of it).
 */
import { vi } from "vitest";

/* eslint-disable @typescript-eslint/no-explicit-any */
const repo = (path: string) => new URL(`../../../${path}`, import.meta.url).href;
const load = (path: string): Promise<any> => import(/* @vite-ignore */ repo(path));

export const ORIGIN = "http://localhost:8080";
export const COURSE = "course-one";
export const KEYS = ["a", "b", "c", "d"];

/** Sixty invented questions: 55 in domain-1, five in domain-2; the key of question n is KEYS[n % 4]. */
export function syntheticBank() {
  const q = (n: number) => {
    const id = `q-syn-${String(n).padStart(3, "0")}`;
    const key = KEYS[n % 4];
    return {
      id,
      course_id: COURSE,
      domain: n < 55 ? "domain-1" : "domain-2",
      objective: `${n < 55 ? "domain-1" : "domain-2"}/alpha`,
      objectiveTitle: "Alpha",
      stem: `Synthetic stem ${id}`,
      sources: [
        {
          title: `Synthetic source ${id}`,
          url: `https://example.test/${id}`,
          excerpt: `Synthetic excerpt ${id}`,
        },
      ],
      options: KEYS.map((o) => ({
        id: o,
        text: `Synthetic option ${id} ${o}`,
        correct: o === key,
        explanation: `Synthetic explanation ${id} ${o}`,
      })),
    };
  };
  return Array.from({ length: 60 }, (_, n) => q(n));
}

export interface Call {
  method: string;
  path: string;
  body: any;
}

export type Intercept = (call: Call) => Promise<
  | undefined
  | {
      drop?: true;
      fail?: true;
      respond?: { status: number; body?: unknown; raw?: string };
      /** The server processes the request, and the response reaches the client only once this settles. */
      hold?: Promise<void>;
    }
>;

export interface RealServer {
  app: any;
  authPool: any;
  /** The next requests come from this learner. */
  makeUser(name: string): Promise<{ cookie: string; userId: string }>;
  as(user: { cookie: string }): void;
  /** Failure injection for the client's requests; undefined means none. */
  intercept: Intercept | undefined;
  /** Every request the client code sent, in order. */
  calls: Call[];
  /** A request that does not go through the client code (another tab or device, or a direct check). */
  api(
    user: { cookie: string },
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: any }>;
  sql(text: string, params?: unknown[]): Promise<any[]>;
  stop(): Promise<void>;
}

export interface RealServerOptions {
  /**
   * The web mock exam (issue #710, A7): ACADEMY_MOCK_SESSIONS on, and the mock block of the course is six
   * questions, four from domain-1 and two from domain-2, in ten minutes. Off by default, so the practice
   * suites are exactly what they were.
   */
  mock?: boolean;
}

export async function startRealServer(
  bundle = syntheticBank(),
  options: RealServerOptions = {},
): Promise<RealServer | null> {
  const { createThrowawayDb } = await load("tests/helpers/oauth-db.mjs");
  const db = await createThrowawayDb();
  if (!db.url) return null;
  const { writeGeneratedFixture, FIXTURE_CATALOG } = await load(
    "tests/helpers/academy-generated-fixture.mjs",
  );
  await load("tests/helpers/client-dist-fixture.mjs");
  const catalog = FIXTURE_CATALOG.map((c: any) => {
    if (c.id !== COURSE) return c;
    const withCount = { ...c, publishedQuestionCount: bundle.length };
    if (!options.mock) return withCount;
    const quota: Record<string, number> = { "domain-1": 4, "domain-2": 2 };
    return {
      ...withCount,
      mock: {
        ...c.mock,
        questionCount: 6,
        timeLimitMinutes: 10,
        domains: c.mock.domains.map((d: any) => ({ ...d, mockQuestions: quota[d.id] })),
      },
    };
  });
  const dir = writeGeneratedFixture({ bundle, catalog });
  Object.assign(process.env, {
    DATABASE_URL: db.url,
    ACADEMY_SESSIONS: "on",
    ACADEMY_WEB_PRACTICE_SESSIONS: "on",
    ACADEMY_MCP_GENERATED_DIR: dir,
    PUBLIC_BASE_URL: ORIGIN,
    BETTER_AUTH_URL: ORIGIN,
    BETTER_AUTH_SECRET: process.env.BETTER_AUTH_SECRET ?? "local-test-secret-not-used-in-production",
    GITHUB_CLIENT_ID: process.env.GITHUB_CLIENT_ID ?? "ci-dummy-client-id",
    GITHUB_CLIENT_SECRET: process.env.GITHUB_CLIENT_SECRET ?? "ci-dummy-client-secret",
  });
  if (options.mock) process.env.ACADEMY_MOCK_SESSIONS = "on";
  delete process.env.ACADEMY_MCP;
  delete process.env.ACADEMY_MCP_AUTH;
  // The app's rate limiters read the clock they are built with, so a frozen test clock is installed first and
  // advanced by the fetch below: 1.5 s per request keeps a long scripted session (fifty answers) inside the
  // per-learner limit of 60 a minute without touching the limit. Only `Date` is faked; timers run for real.
  vi.useFakeTimers({ toFake: ["Date"], now: Date.now() });
  const { app } = await load("server/app.mjs");
  const { authPool } = await load("server/auth.mjs");
  const { authedUser } = await load("tests/helpers/auth-test-helper.mjs");
  const { rmSync } = await import("node:fs");

  let ip = 1;
  let current = "";
  const server: RealServer = {
    app,
    authPool,
    intercept: undefined,
    calls: [],
    async makeUser(name) {
      return authedUser({ githubLogin: `${name}-${Math.random().toString(16).slice(2, 8)}` });
    },
    as(user) {
      current = user.cookie;
    },
    async api(user, method, path, body) {
      const res = await app.request(path, {
        method,
        headers: {
          cookie: user.cookie,
          "cf-connecting-ip": `203.0.113.${(ip++ % 250) + 1}`,
          ...(body === undefined ? {} : { "content-type": "application/json", origin: ORIGIN }),
          ...(method === "DELETE" ? { origin: ORIGIN } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      let parsed: any;
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
      return { status: res.status, body: parsed };
    },
    async sql(text, params) {
      return (await authPool.query(text, params)).rows;
    },
    async stop() {
      if (options.mock) delete process.env.ACADEMY_MOCK_SESSIONS;
      vi.unstubAllGlobals();
      vi.useRealTimers();
      await authPool.end().catch(() => {});
      rmSync(dir, { recursive: true, force: true });
      await db.drop();
    },
  };

  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const method = (init.method ?? "GET").toUpperCase();
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    vi.setSystemTime(new Date(Date.now() + 1500));
    // The login is the one in force when the client sent the request, not when it is finally answered.
    const cookie = current;
    const call: Call = { method, path: String(input), body };
    server.calls.push(call);
    const verdict = await server.intercept?.(call);
    if (verdict?.fail) throw new TypeError("Failed to fetch");
    if (verdict?.respond) {
      const { status, body: b, raw } = verdict.respond;
      return new Response(raw ?? JSON.stringify(b), {
        status,
        headers: { "content-type": "application/json" },
      });
    }
    const res: Response = await app.request(String(input), {
      method,
      headers: {
        cookie,
        "cf-connecting-ip": `198.51.100.${(ip++ % 250) + 1}`,
        ...(init.body === undefined ? {} : { "content-type": "application/json", origin: ORIGIN }),
        ...(method === "DELETE" ? { origin: ORIGIN } : {}),
      },
      body: init.body as string | undefined,
    });
    if (verdict?.drop) throw new TypeError("Failed to fetch");
    if (verdict?.hold) await verdict.hold;
    return res;
  });
  return server;
}
