import DescopeClient from "@descope/node-sdk";

// Descope settings come from the Descope MCP Auth integration on Vercel (DESCOPE_PROJECT_ID, DESCOPE_ISSUER,
// NEXT_PUBLIC_DESCOPE_BASE_URL). Nothing secret is needed to validate a token: it is checked against the
// project's public signing keys.
export type DescopeUser = { sub: string; name: string; scopes: string[]; clientId: string; expiresAt?: number };

const projectId = process.env.DESCOPE_PROJECT_ID ?? process.env.NEXT_PUBLIC_DESCOPE_PROJECT_ID ?? "";
const baseUrl = process.env.NEXT_PUBLIC_DESCOPE_BASE_URL || undefined;
let client: ReturnType<typeof DescopeClient> | null = null;
const descope = () => (client ??= DescopeClient({ projectId, ...(baseUrl ? { baseUrl } : {}) }));

/** The authorization server MCP clients are sent to (RFC 9728 metadata). */
export function authServerUrls(): string[] {
  const issuer = process.env.DESCOPE_ISSUER;
  if (issuer) return [issuer];
  return [(baseUrl ?? "https://api.descope.com") + "/" + projectId];
}

export async function verifyDescopeToken(token: string | undefined): Promise<DescopeUser | undefined> {
  if (!token || !projectId) return undefined;
  try {
    const info = await descope().validateSession(token);
    const claims = (info?.token ?? {}) as Record<string, unknown>;
    const sub = String(claims.sub ?? "");
    if (!sub) return undefined;
    const scope = typeof claims.scope === "string" ? claims.scope.split(" ").filter(Boolean) : [];
    const name = String(claims.name ?? claims.email ?? claims.preferred_username ?? sub);
    return { sub, name, scopes: scope, clientId: String(claims.azp ?? claims.client_id ?? claims.aud ?? "descope"), expiresAt: typeof claims.exp === "number" ? claims.exp : undefined };
  } catch {
    return undefined;
  }
}
