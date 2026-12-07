import { describe, expect, it } from "vitest";
import { weakestDomain } from "./weakestDomain";

// Issue #710 (A7): the one weakest-domain rule, shared by the guest results, the server mock results and the
// server oracle guard (tests/practice-sessions-mock-parity.test.mjs).
const d = (id: string, correct: number, total: number) => ({ id, correct, total });

describe("weakestDomain", () => {
  it("is the lowest share correct, not the lowest count", () => {
    expect(weakestDomain([d("a", 1, 2), d("b", 2, 10), d("c", 3, 3)])?.id).toBe("b");
  });
  it("a tie goes to the domain that comes first", () => {
    expect(weakestDomain([d("a", 1, 2), d("b", 2, 4), d("c", 0, 5)])?.id).toBe("c");
    expect(weakestDomain([d("a", 1, 2), d("b", 2, 4)])?.id).toBe("a");
    expect(weakestDomain([d("b", 2, 4), d("a", 1, 2)])?.id).toBe("b");
  });
  it("a domain with every question right is never the weakest; all perfect is undefined", () => {
    expect(weakestDomain([d("a", 3, 3), d("b", 1, 2)])?.id).toBe("b");
    expect(weakestDomain([d("a", 3, 3), d("b", 2, 2)])).toBeUndefined();
    expect(weakestDomain([])).toBeUndefined();
  });
  it("a domain with nothing scored (every question withdrawn) is skipped", () => {
    expect(weakestDomain([d("a", 0, 0), d("b", 1, 2)])?.id).toBe("b");
    expect(weakestDomain([d("a", 0, 0)])).toBeUndefined();
  });
  it("a domain with nothing right and one with something right: nothing right is weakest", () => {
    expect(weakestDomain([d("a", 1, 3), d("b", 0, 1)])?.id).toBe("b");
  });
});
