import { ref } from "vue";
import { MCP_STATUS_PATH } from "../seo/mcpGuide.mjs";

/**
 * Whether the anonymous catalog MCP is mounted on this deployment.
 * "unknown" is a failed or malformed read and is shown as such, never as
 * "not enabled": a status we could not read is not a status of "off".
 */
export type McpAvailability = "loading" | "live" | "off" | "unknown";

export const mcpAvailability = ref<McpAvailability>("loading");

export async function loadMcpStatus(fetchImpl: typeof fetch = fetch): Promise<McpAvailability> {
  try {
    const res = await fetchImpl(MCP_STATUS_PATH, {
      credentials: "omit",
      headers: { accept: "application/json" },
    });
    if (!res.ok) return (mcpAvailability.value = "unknown");
    const body = (await res.json()) as { catalog?: unknown };
    if (typeof body.catalog !== "boolean") return (mcpAvailability.value = "unknown");
    return (mcpAvailability.value = body.catalog ? "live" : "off");
  } catch {
    return (mcpAvailability.value = "unknown");
  }
}
