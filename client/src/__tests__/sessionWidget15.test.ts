// View 1.5.0, the one /mcp/me serves, is 1.4.0 plus one read of the session after a write of unknown outcome. The
// same suite runs against it, with the earlier cases and the 1.5.0 ones.
process.env.SESSION_VIEW_FILE = "session-widget-1.5.0.html";
await import("./sessionWidget.test");
