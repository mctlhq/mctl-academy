import pg from "pg";

/**
 * Test-only hold: pauses the first statement matching `re` before it is sent to
 * the server, so the held request holds no database lock while the test acts.
 * One-shot: statements issued while the hold is paused run normally.
 */
export function createStatementHold() {
  /** @type {any} */
  const prototype = pg.Client.prototype;
  const original = prototype.query;
  /** @type {{ re: RegExp, paused: () => void, gate: Promise<unknown> } | null} */
  let armed = null;
  prototype.query = function (/** @type {any[]} */ ...args) {
    const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
    if (armed && typeof text === "string" && armed.re.test(text)) {
      const h = armed;
      armed = null;
      h.paused();
      return h.gate.then(() => original.apply(this, args));
    }
    return original.apply(this, args);
  };

  /**
   * Starts `request`, waits until its matching statement is paused, runs
   * `action`, releases and returns the request's answer. Throws when the
   * request finishes, or ten seconds pass, without being paused.
   */
  async function held(re, request, action) {
    /** @type {(v?: unknown) => void} */
    let paused = () => {};
    /** @type {(v?: unknown) => void} */
    let release = () => {};
    const isPaused = new Promise((r) => (paused = r));
    const gate = new Promise((r) => (release = r));
    armed = { re, paused, gate };
    let settled = false;
    const running = Promise.resolve(request()).finally(() => (settled = true));
    let timer;
    const timeout = new Promise((r) => (timer = setTimeout(() => r("timeout"), 10_000)));
    try {
      const first = await Promise.race([isPaused.then(() => "paused"), running.then(() => "done"), timeout]);
      if (first !== "paused" || settled) throw new Error(`request was not paused at ${re}: ${first}`);
      await action();
      if (settled) throw new Error(`request did not stay paused at ${re}`);
    } finally {
      clearTimeout(timer);
      armed = null;
      release();
      await running.catch(() => {});
    }
    return running;
  }

  return { held, restore: () => (prototype.query = original) };
}
