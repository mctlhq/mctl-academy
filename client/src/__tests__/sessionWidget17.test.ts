// View 1.7.0, the one /mcp/me serves, is 1.6.0 with one change to links: unanswered counts as refused, and the address
// goes to a line of its own. The same suite runs against it, with the earlier cases and the 1.7.0 ones.
process.env.SESSION_VIEW_FILE = "session-widget-1.7.0.html";
await import("./sessionWidget.test");
