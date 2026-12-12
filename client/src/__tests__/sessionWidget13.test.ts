// View 1.3.0, the one /mcp/me serves, is 1.2.0 plus one reading: a delivered not_found error that keeps the course key
// is a gone session, not "no session is open". The same suite runs against it, with the 1.1.0 and 1.3.0 cases.
process.env.SESSION_VIEW_FILE = "session-widget-1.3.0.html";
await import("./sessionWidget.test");
