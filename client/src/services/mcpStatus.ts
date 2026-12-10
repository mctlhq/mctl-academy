import { ref } from "vue";
import { MCP_STATUS_PATH } from "../seo/mcpGuide.mjs";

/**
 * Whether the anonymous catalog MCP is mounted on this deployment.
 * "unknown" is a failed or malformed read and is shown as such, never as
 * "not enabled": a status we could not read is not a status of "off".
 */
export type McpAvailability = "loading" | "live" | "off" | "unknown";

export const mcpAvailability = ref<McpAvailability>("loading");

/** The same reading for the personal endpoint /mcp/me. */
export const mcpPersonalAvailability = ref<McpAvailability>("loading");

/** Whether the home page may frame the catalogue MCP App (issue #817). */
export const mcpShowcaseAvailability = ref<McpAvailability>("loading");

const read = (flag: unknown): McpAvailability =>
  typeof flag !== "boolean" ? "unknown" : flag ? "live" : "off";

export async function loadMcpStatus(fetchImpl: typeof fetch = fetch): Promise<McpAvailability> {
  let body: { catalog?: unknown; personal?: unknown; showcase?: unknown } = {};
  try {
    const res = await fetchImpl(MCP_STATUS_PATH, {
      credentials: "omit",
      headers: { accept: "application/json" },
    });
    if (res.ok) body = (await res.json()) as typeof body;
  } catch {
    body = {};
  }
  mcpPersonalAvailability.value = read(body?.personal);
  mcpShowcaseAvailability.value = read(body?.showcase);
  return (mcpAvailability.value = read(body?.catalog));
}
