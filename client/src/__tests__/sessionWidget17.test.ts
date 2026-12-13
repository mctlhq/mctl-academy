// View 1.7.0, the one /mcp/me serves, is 1.6.0 plus one timer: a link the host never answers shows its address, as a
// refused one does. The same suite runs against it, with the earlier cases and the 1.7.0 ones.
process.env.SESSION_VIEW_FILE = "session-widget-1.7.0.html";
await import("./sessionWidget.test");
