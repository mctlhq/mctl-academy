import { shallowRef } from "vue";
import { readMockAvailability } from "../services/practiceSessionApi";
import { readAvailability, type MockAvailability } from "./mockSession";

/**
 * The server's answer to "can this course offer a mock" (issue #710, A7, PR2b), for the start screen of a signed-in
 * learner while the server runs the mock sessions. It replaces the client-computed availability: the counts are
 * the server's (`GET /api/practice-sessions/mock-availability`).
 *
 * "Could not observe" is never "observed absent": a failed read, a status that is not 200 and a body that is not
 * an availability answer are `error` with a retry, never "unavailable" and never "available". Only a readable
 * answer with `available: false` is a deficit.
 */
export type AvailabilityState =
  { status: "loading" } | { status: "error" } | { status: "ready"; availability: MockAvailability };

export function useMockAvailability(courseId: string) {
  const state = shallowRef<AvailabilityState>({ status: "loading" });
  let disposed = false;
  let latest = 0;

  async function load() {
    const mine = ++latest;
    state.value = { status: "loading" };
    const answer = await readMockAvailability(courseId);
    if (disposed || mine !== latest) return;
    const read = answer.status === 200 ? readAvailability(answer.body) : null;
    state.value = read ? { status: "ready", availability: read } : { status: "error" };
  }

  void load();
  return {
    state,
    retry: () => void load(),
    dispose: () => {
      disposed = true;
    },
  };
}
