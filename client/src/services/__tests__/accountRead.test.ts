// The guarded read of the account's attempts behind the web study plan (#712).
// Every guard test moves exactly one of the values the guard watches, so
// removing that one comparison turns the test red. Synthetic rows only.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushPromises } from "@vue/test-utils";
import { computed, nextTick, watch } from "vue";

// The real storage, with its writes observed.
vi.mock("../storage", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../storage")>();
  return { ...actual, setItem: vi.fn(actual.setItem), removeItem: vi.fn(actual.removeItem) };
});

import { removeItem, setItem } from "../storage";
import {
  clearProgress,
  clearsStarted,
  getStoredAttempts,
  isCurrentAccountRead,
  isSyncEnabled,
  readAccountAttempts,
  recordAttempt,
  resetMemoryFallback,
  setProgressOwner,
  setSyncEnabled,
  syncStatus,
  type AccountRead,
} from "../progressStore";

const row = (over: Record<string, unknown> = {}) => ({
  questionId: "q-1",
  domain: "domain-1",
  correct: true,
  attemptedAt: "2026-01-01T00:00:00.000Z",
  ...over,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });

interface Pending {
  method: string;
  resolve: (res: Response) => void;
  reject: (err: Error) => void;
}

/** A server whose every answer the test gives by hand, in the order it likes. */
function heldServer() {
  const asked: Pending[] = [];
  const fetchMock = vi.fn(
    (_url: string, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        asked.push({ method: init?.method ?? "GET", resolve, reject });
      }),
  );
  vi.stubGlobal("fetch", fetchMock);
  return {
    asked,
    methods: () => asked.map((p) => p.method),
    nth(method: string, n = 0): Pending {
      const found = asked.filter((p) => p.method === method)[n];
      expect(found, `${method} #${n}`).toBeDefined();
      return found!;
    },
  };
}

/** GET answers with `body`, DELETE with `deleteStatus`. */
function server(body: unknown = { attempts: [row()] }, deleteStatus = 204) {
  const state = { body, deleteStatus };
  const fetchMock = vi.fn(async (_url: string, init?: RequestInit) =>
    init?.method === "DELETE" ? new Response(null, { status: state.deleteStatus }) : json(state.body),
  );
  vi.stubGlobal("fetch", fetchMock);
  return { state, fetchMock };
}

function signIn(userId = "account-a") {
  setProgressOwner(userId);
  setSyncEnabled(true);
}

async function read(): Promise<Extract<AccountRead, { status: "read" }>> {
  const result = await readAccountAttempts();
  expect(result.status).toBe("read");
  return result as Extract<AccountRead, { status: "read" }>;
}

beforeEach(() => {
  resetMemoryFallback();
  setSyncEnabled(false);
  vi.mocked(setItem).mockClear();
  vi.mocked(removeItem).mockClear();
});

afterEach(() => {
  setSyncEnabled(false);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("readAccountAttempts", () => {
  it("asks nothing while sync is off", async () => {
    const { fetchMock } = server();
    expect(await readAccountAttempts()).toEqual({ status: "discarded" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("returns the server's rows as they are, and neither reads nor writes the device log", async () => {
    signIn();
    recordAttempt("q-device-only", "domain-1", false);
    const { fetchMock } = server({ attempts: [row(), row({ questionId: "q-2", correct: false })] });
    vi.mocked(setItem).mockClear();
    vi.mocked(removeItem).mockClear();
    const before = getStoredAttempts();

    const result = await read();

    expect(fetchMock.mock.calls).toEqual([["/api/attempts", { credentials: "same-origin" }]]);
    expect(result.attempts.map((a) => a.questionId)).toEqual(["q-1", "q-2"]);
    expect(result.clearUnconfirmed).toBe(false);
    expect(getStoredAttempts()).toEqual(before);
    expect(setItem).not.toHaveBeenCalled();
    expect(removeItem).not.toHaveBeenCalled();
  });

  it("leaves the sync status alone", async () => {
    signIn();
    syncStatus.value = "failed";
    server();
    await read();
    expect(syncStatus.value).toBe("failed");
  });

  it("reads an empty history as a read", async () => {
    signIn();
    server({ attempts: [] });
    expect((await read()).attempts).toEqual([]);
  });

  const failures: Record<string, () => Promise<Response>> = {
    "a 500": async () => json({ attempts: [] }, 500),
    "a 401": async () => json({ error: "Authentication required" }, 401),
    "a network error": async () => {
      throw new Error("offline");
    },
    "a body that is not JSON": async () => new Response("<html></html>", { status: 200 }),
    "a null body": async () => json(null),
    "a body without attempts": async () => json({}),
    "attempts that are null": async () => json({ attempts: null }),
    "attempts that are an object": async () => json({ attempts: {} }),
    "an empty row": async () => json({ attempts: [{}] }),
    "one bad row among good ones": async () =>
      json({ attempts: [row(), row({ correct: "yes" }), row({ questionId: "q-3" })] }),
    "a row without an attempt time": async () => json({ attempts: [row({ attemptedAt: undefined })] }),
  };
  for (const [name, answer] of Object.entries(failures)) {
    it(`reports ${name} as unavailable, never as a shorter or empty history`, async () => {
      signIn();
      vi.stubGlobal("fetch", vi.fn(answer));
      const result = await readAccountAttempts();
      expect(result.status).toBe("unavailable");
      expect(result).not.toHaveProperty("attempts");
    });
  }
});

describe("readAccountAttempts discards an answer the account has moved under", () => {
  /** Starts a read, runs `change` while its request is open, then answers it. */
  async function readAcross(change: () => void | Promise<void>, answer = json({ attempts: [row()] })) {
    const held = heldServer();
    const pending = readAccountAttempts();
    await flushPromises();
    expect(held.methods()).toEqual(["GET"]);
    await change();
    held.nth("GET").resolve(answer);
    return pending;
  }

  it("keeps the answer when nothing moved", async () => {
    signIn();
    expect((await readAcross(() => {})).status).toBe("read");
  });

  it("when only the log owner changes", async () => {
    signIn();
    expect(await readAcross(() => setProgressOwner("account-b"))).toEqual({ status: "discarded" });
  });

  it("when only the sync session changes", async () => {
    signIn();
    expect(await readAcross(() => setSyncEnabled(true))).toEqual({ status: "discarded" });
  });

  it("when the learner signs out", async () => {
    signIn();
    const result = await readAcross(() => {
      setProgressOwner(null);
      setSyncEnabled(false);
    });
    expect(result).toEqual({ status: "discarded" });
  });

  it("when only the clear count moves: a clear within the same millisecond as the last", async () => {
    signIn();
    vi.spyOn(Date, "now").mockReturnValue(1_000);
    server();
    await clearProgress();

    const held = heldServer();
    const pending = readAccountAttempts();
    await flushPromises();
    expect(held.methods()).toEqual(["GET"]);
    const clearing = clearProgress();
    await flushPromises();
    held.nth("DELETE").resolve(new Response(null, { status: 204 }));
    await clearing;
    held.nth("GET").resolve(json({ attempts: [row()] }));

    expect(await pending).toEqual({ status: "discarded" });
  });

  it("when only the stored clear marker moves, as a clear in another tab moves it", async () => {
    signIn();
    expect(await readAcross(() => setItem("academy.progress.epoch", "another-tab"))).toEqual({
      status: "discarded",
    });
  });

  it("even when the answer is a failure: the failure was another account's", async () => {
    signIn();
    const result = await readAcross(() => setProgressOwner("account-b"), json({}, 500));
    expect(result).toEqual({ status: "discarded" });
  });
});

describe("readAccountAttempts after a clear", () => {
  it("sends no GET while the DELETE is open", async () => {
    signIn();
    const held = heldServer();
    const clearing = clearProgress();
    const pending = readAccountAttempts();
    await flushPromises();
    expect(held.methods()).toEqual(["DELETE"]);

    held.nth("DELETE").resolve(new Response(null, { status: 204 }));
    await clearing;
    await flushPromises();
    expect(held.methods()).toEqual(["DELETE", "GET"]);
    held.nth("GET").resolve(json({ attempts: [] }));
    expect((await pending).status).toBe("read");
  });

  it("waits for a clear that starts while it is already waiting", async () => {
    signIn();
    const held = heldServer();
    const first = clearProgress();
    const pending = readAccountAttempts();
    await flushPromises();
    const second = clearProgress();
    await flushPromises();
    expect(held.methods()).toEqual(["DELETE", "DELETE"]);

    held.nth("DELETE", 0).resolve(new Response(null, { status: 204 }));
    await first;
    await flushPromises();
    expect(held.methods()).toEqual(["DELETE", "DELETE"]);

    held.nth("DELETE", 1).resolve(new Response(null, { status: 204 }));
    await second;
    await flushPromises();
    expect(held.methods()).toEqual(["DELETE", "DELETE", "GET"]);
    held.nth("GET").resolve(json({ attempts: [] }));
    expect((await pending).status).toBe("read");
  });

  it("waits for an earlier clear whose DELETE outlasts a later one", async () => {
    signIn();
    const held = heldServer();
    const first = clearProgress();
    const second = clearProgress();
    const pending = readAccountAttempts();
    await flushPromises();
    expect(held.methods()).toEqual(["DELETE", "DELETE"]);

    held.nth("DELETE", 1).resolve(new Response(null, { status: 204 }));
    await second;
    await flushPromises();
    expect(held.methods()).toEqual(["DELETE", "DELETE"]);

    held.nth("DELETE", 0).resolve(new Response(null, { status: 204 }));
    await first;
    await flushPromises();
    expect(held.methods()).toEqual(["DELETE", "DELETE", "GET"]);
    held.nth("GET").resolve(json({ attempts: [] }));
    expect((await pending).status).toBe("read");
  });

  it("asks nothing when the learner signed out while it waited", async () => {
    signIn();
    const held = heldServer();
    const clearing = clearProgress();
    const pending = readAccountAttempts();
    await flushPromises();
    setProgressOwner(null);
    setSyncEnabled(false);
    held.nth("DELETE").resolve(new Response(null, { status: 204 }));
    await clearing;

    expect(await pending).toEqual({ status: "discarded" });
    expect(held.methods()).toEqual(["DELETE"]);
  });
});

describe("a clear the server did not confirm", () => {
  it("marks later reads until a clear succeeds, whether the DELETE was refused or threw", async () => {
    signIn();
    const { state, fetchMock } = server({ attempts: [row()] }, 500);
    expect((await read()).clearUnconfirmed).toBe(false);

    expect(await clearProgress()).toEqual({ serverCleared: false });
    expect((await read()).clearUnconfirmed).toBe(true);
    expect((await read()).clearUnconfirmed).toBe(true);

    state.deleteStatus = 204;
    expect(await clearProgress()).toEqual({ serverCleared: true });
    expect((await read()).clearUnconfirmed).toBe(false);

    fetchMock.mockRejectedValueOnce(new Error("offline"));
    expect(await clearProgress()).toEqual({ serverCleared: false });
    expect((await read()).clearUnconfirmed).toBe(true);
  });

  it("is the mark of the account that cleared, not of the next one", async () => {
    signIn("account-a");
    server({ attempts: [] }, 500);
    await clearProgress();

    signIn("account-b");
    expect((await read()).clearUnconfirmed).toBe(false);
    signIn("account-a");
    expect((await read()).clearUnconfirmed).toBe(true);
  });

  it("stays with that account when the owner changes before the DELETE answers", async () => {
    signIn("account-a");
    const held = heldServer();
    const clearing = clearProgress();
    await flushPromises();
    signIn("account-b");
    held.nth("DELETE").resolve(new Response(null, { status: 500 }));
    await clearing;

    server({ attempts: [] });
    expect((await read()).clearUnconfirmed).toBe(false);
    signIn("account-a");
    expect((await read()).clearUnconfirmed).toBe(true);
  });

  const lateOlderClears: [string, number, number, boolean][] = [
    ["a refused one after a newer confirmed one", 500, 204, false],
    ["a confirmed one after a newer refused one", 204, 500, true],
  ];
  for (const [name, older, newer, marked] of lateOlderClears) {
    it(`takes the mark from the newest clear when an older one answers late: ${name}`, async () => {
      signIn();
      const held = heldServer();
      const first = clearProgress();
      const second = clearProgress();
      await flushPromises();
      held.nth("DELETE", 1).resolve(new Response(null, { status: newer }));
      await second;
      held.nth("DELETE", 0).resolve(new Response(null, { status: older }));
      await first;

      server({ attempts: [] });
      expect((await read()).clearUnconfirmed).toBe(marked);
    });
  }

  it("counts the newest clear of each account on its own", async () => {
    signIn("account-a");
    const held = heldServer();
    const ofA = clearProgress();
    await flushPromises();
    signIn("account-b");
    const ofB = clearProgress();
    await flushPromises();
    held.nth("DELETE", 1).resolve(new Response(null, { status: 204 }));
    await ofB;
    held.nth("DELETE", 0).resolve(new Response(null, { status: 500 }));
    await ofA;

    server({ attempts: [] });
    expect((await read()).clearUnconfirmed).toBe(false);
    signIn("account-a");
    expect((await read()).clearUnconfirmed).toBe(true);
  });

  it("is kept in memory only: a failed clear stores nothing a successful one does not", async () => {
    signIn();
    const { state } = server({ attempts: [] }, 204);
    const keys = () => [
      vi.mocked(setItem).mock.calls.map(([key]) => key),
      vi.mocked(removeItem).mock.calls.map(([key]) => key),
    ];
    vi.mocked(setItem).mockClear();
    vi.mocked(removeItem).mockClear();
    await clearProgress();
    const succeeded = keys();

    state.deleteStatus = 500;
    vi.mocked(setItem).mockClear();
    vi.mocked(removeItem).mockClear();
    await clearProgress();
    await read();

    expect(keys()).toEqual(succeeded);
    expect(succeeded).toEqual([["academy.progress.epoch"], ["mctl_academy_progress_v1:user:account-a"]]);
  });
});

describe("isCurrentAccountRead", () => {
  /** A current read and a computed over it, as a view holds them. */
  async function shown() {
    signIn();
    server();
    const result = await read();
    const current = computed(() => isCurrentAccountRead(result));
    expect(current.value).toBe(true);
    return { current };
  }

  it("is false for a discarded read", () => {
    expect(isCurrentAccountRead({ status: "discarded" })).toBe(false);
  });

  it("turns false as soon as the log owner changes", async () => {
    const { current } = await shown();
    setProgressOwner("account-b");
    expect(current.value).toBe(false);
  });

  it("turns false as soon as the learner signs out", async () => {
    const { current } = await shown();
    setSyncEnabled(false);
    expect(current.value).toBe(false);
  });

  it("turns false as soon as a clear starts, before its DELETE answers", async () => {
    const { current } = await shown();
    const held = heldServer();
    const clearing = clearProgress();
    expect(current.value).toBe(false);
    await flushPromises();
    held.nth("DELETE").resolve(new Response(null, { status: 204 }));
    await clearing;
  });

  it("holds an unavailable read to the same rule", async () => {
    signIn();
    server({});
    const result = await readAccountAttempts();
    expect(result.status).toBe("unavailable");
    expect(isCurrentAccountRead(result)).toBe(true);
    setProgressOwner("account-b");
    expect(isCurrentAccountRead(result)).toBe(false);
  });

  it("is told of every signed-in clear, and of no guest clear", async () => {
    const seen: number[] = [];
    const stop = watch(clearsStarted, (n) => seen.push(n));
    server();
    await clearProgress();
    await nextTick();
    expect(seen).toHaveLength(0);

    signIn();
    await clearProgress();
    await nextTick();
    expect(seen).toHaveLength(1);
    stop();
  });
});

describe("isSyncEnabled", () => {
  it("follows setSyncEnabled reactively", () => {
    const on = computed(() => isSyncEnabled());
    expect(on.value).toBe(false);
    setSyncEnabled(true);
    expect(on.value).toBe(true);
    setSyncEnabled(false);
    expect(on.value).toBe(false);
  });
});
