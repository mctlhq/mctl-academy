// View 1.10.0, the one /mcp/me serves, is 1.9.0 with one change: the count and Next of an answered question stick to the
// bottom of the card, which may report up to 700 px. The same suite runs against it.
process.env.SESSION_VIEW_FILE = "session-widget-1.10.0.html";
await import("./sessionWidget.test");
