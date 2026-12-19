// View 1.9.0, the one /mcp/me serves, is 1.8.0 with one change: a start refused with no_eligible_questions says no new
// or missed questions are left and offers Practice all again. The same suite runs against it.
process.env.SESSION_VIEW_FILE = "session-widget-1.9.0.html";
await import("./sessionWidget.test");
