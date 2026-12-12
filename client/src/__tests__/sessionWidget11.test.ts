// Issue #746: view 1.1.0, the one /mcp/me serves, is the 1.0.0 card plus one reading (a null snapshot is no open
// session), so the 1.0.0 suite runs against it unchanged, and the 1.1.0 tests in sessionWidget.test.ts run here only.
process.env.SESSION_VIEW_FILE = "session-widget-1.1.0.html";
await import("./sessionWidget.test");
