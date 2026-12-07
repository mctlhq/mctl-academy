// Boots server/app.mjs in the environment it is started in and prints "MOCK_BOOT_OK" once the module has loaded
// (issue #710, A7-D6: the boot of ACADEMY_MCP_MOCK_AVAILABILITY). Unlike print-app-routes.mjs it never writes a
// generated directory of its own: ACADEMY_MCP_GENERATED_DIR is what the caller sets, so that a catalogue with an
// unreadable mock block reaches the boot. A boot that is stopped (`[boot] Fatal:`, exit status 1) prints nothing.
// Needs DATABASE_URL, like the app.
import "./client-dist-fixture.mjs";

await import("../../server/app.mjs");
process.stdout.write("\nMOCK_BOOT_OK\n");
process.exit(0);
