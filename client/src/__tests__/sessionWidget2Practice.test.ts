// Issue #711 (A8a, task 2): the practice half of view 2.0.0 is the 1.0.0 card, so the 1.0.0 suite runs against
// it unchanged. A test that is 1.0.0-specific says so in sessionWidget.test.ts.
process.env.SESSION_VIEW_FILE = "session-widget-2.0.0.html";
await import("./sessionWidget.test");
