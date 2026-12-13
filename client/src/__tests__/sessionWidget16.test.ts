// View 1.6.0, the one /mcp/me serves, is 1.5.0 plus one reading: a result without isError that carries `error` is the
// typed refusal it already handled as an error. The same suite runs against it, with the earlier cases and the 1.6.0 ones.
process.env.SESSION_VIEW_FILE = "session-widget-1.6.0.html";
await import("./sessionWidget.test");
