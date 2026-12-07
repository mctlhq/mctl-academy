import type { ServerAnswer, SessionOp } from "../practice/sessionRecovery";

/**
 * The five calls of the web practice session (issue #709, A6): /api/practice-sessions, same-origin, with the
 * web login cookie. This file only sends a request and reports what came back as a `ServerAnswer`: the status
 * (null when there was no answer at all: a network failure or the timeout) and the JSON body (undefined when
 * it is not JSON). What the answer means is decided by the recovery reducer (practice/sessionRecovery.ts),
 * never here. Nothing is retried here either: a retry is the caller's, with the same key.
 */
const BASE = "/api/practice-sessions";
export const REQUEST_TIMEOUT_MS = 15_000;

/** A fresh idempotency key. */
export function newIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") return crypto.randomUUID();
  // Not reached in a browser that can run the app; kept so a test environment without it still works.
  const hex = () =>
    Math.floor(Math.random() * 0x10000)
      .toString(16)
      .padStart(4, "0");
  return `${hex()}${hex()}-${hex()}-4${hex().slice(1)}-8${hex().slice(1)}-${hex()}${hex()}${hex()}`;
}

async function call(op: SessionOp, path: string, init: RequestInit): Promise<ServerAnswer> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await fetch(`${BASE}${path}`, {
      credentials: "same-origin",
      signal: controller.signal,
      ...init,
    });
    let body: unknown;
    try {
      body = await res.json();
    } catch {
      body = undefined;
    }
    return { op, status: res.status, body };
  } catch {
    // No answer: the outcome of a write is unknown, a read failed. Never "no session".
    return { op, status: null };
  } finally {
    clearTimeout(timer);
  }
}

const post = (body: unknown): RequestInit => ({
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

export interface StartRequest {
  idempotencyKey: string;
  courseId: string;
  filter: "remaining" | "all";
  size: number;
  domainId?: string;
  replace?: { sessionId: string; expectedSessionVersion: number };
}

export interface SubmitRequest {
  sessionId: string;
  expectedSessionVersion: number;
  questionId: string;
  questionRevision: string;
  action: "answer" | "skip";
  optionId?: string;
  idempotencyKey: string;
}

export const startSession = (req: StartRequest) =>
  call("start", "/start", post({ mode: "practice", ...req }));
export const submitAction = (req: SubmitRequest) => call("submit", "/submit", post(req));
export const finishSession = (req: { sessionId: string; expectedSessionVersion: number }) =>
  call("finish", "/finish", post(req));
export const readSessionByCourse = (courseId: string) =>
  call("get", `/session?${new URLSearchParams({ courseId, mode: "practice" })}`, {});
export const readSessionById = (sessionId: string) =>
  call("get", `/session?${new URLSearchParams({ sessionId })}`, {});
