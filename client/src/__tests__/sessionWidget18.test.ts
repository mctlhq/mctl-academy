// View 1.8.0, the one /mcp/me serves, is 1.7.0 with two changes: a refused Retry says the earlier try may or may not
// be recorded, and a link answered after teardown writes nothing. The same suite runs against it.
process.env.SESSION_VIEW_FILE = "session-widget-1.8.0.html";
await import("./sessionWidget.test");
