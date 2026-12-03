import { app } from "./app.mjs";
import { startRuntimeReport } from "./academy/runtime-report.mjs";
import { getAttemptsIndexState } from "./db.mjs";

const port = Number(process.env.PORT) || 8080;
const runtimeName = typeof Bun !== "undefined" ? `Bun ${Bun.version}` : `Node ${process.version}`;

console.log(`Starting mctl-academy Hono server on ${runtimeName} (port ${port})...`);
startRuntimeReport({ attemptsIndexState: getAttemptsIndexState });

if (typeof Bun !== "undefined") {
  Bun.serve({
    port,
    fetch: app.fetch,
  });
} else {
  const { serve } = await import("@hono/node-server");
  serve({
    fetch: app.fetch,
    port,
  });
}
