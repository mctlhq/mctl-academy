// Type-level conformance only (checked by `bun run typecheck`, never imported
// at runtime): tsc fails if shared/progress.d.mts and shared/progress.mjs
// disagree on any exported signature.
import * as impl from "./progress.mjs";

/** @type {typeof import("./progress.d.mts")} */
export const conforms = impl;
