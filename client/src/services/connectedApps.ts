export interface ConnectedApp {
  clientId: string;
  clientName: string | null;
  scopes: string[];
  consentedAt: string;
}

const ENDPOINT = "/api/account/connections";

/** True for a string that parses as a date (the server sends ISO 8601). */
function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !Number.isNaN(Date.parse(value));
}

/**
 * Validates the body of GET /api/account/connections. A malformed body is a
 * load failure (thrown), never an empty list: "No apps are connected." must
 * only ever mean the server said so.
 */
export function parseConnections(body: unknown): ConnectedApp[] {
  const list = (body as { connections?: unknown } | null)?.connections;
  if (!Array.isArray(list)) throw new Error("Malformed connections response");
  return list.map((item) => {
    const row = item as Record<string, unknown> | null;
    if (
      !row ||
      typeof row !== "object" ||
      typeof row.clientId !== "string" ||
      !(typeof row.clientName === "string" || row.clientName === null) ||
      !Array.isArray(row.scopes) ||
      !row.scopes.every((s) => typeof s === "string") ||
      !isIsoDate(row.consentedAt)
    ) {
      throw new Error("Malformed connections response");
    }
    return {
      clientId: row.clientId,
      clientName: row.clientName,
      scopes: row.scopes as string[],
      consentedAt: row.consentedAt,
    };
  });
}

export async function fetchConnections(): Promise<ConnectedApp[]> {
  const res = await fetch(ENDPOINT, { credentials: "same-origin" });
  if (!res.ok) throw new Error(`Connections request failed with status ${res.status}`);
  return parseConnections(await res.json());
}

/** DELETE answers 204; fetch() does not reject on a non-2xx, so res.ok is checked. */
export async function revokeConnection(clientId: string): Promise<void> {
  const res = await fetch(`${ENDPOINT}/${encodeURIComponent(clientId)}`, {
    method: "DELETE",
    credentials: "same-origin",
  });
  if (!res.ok) throw new Error(`Revocation failed with status ${res.status}`);
}
