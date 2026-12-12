// View 1.2.0, the one /mcp/me serves, is 1.1.0 restyled (the MCTL palette) with a card height that grows to a
// ceiling and never shrinks, so the same suite, the 1.1.0 cases included, runs against it unchanged.
process.env.SESSION_VIEW_FILE = "session-widget-1.2.0.html";
await import("./sessionWidget.test");
