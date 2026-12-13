import { createMcpHandler, withMcpAuth } from "mcp-handler";
import { registerBoardTools } from "@/lib/board-mcp";
import { verifyDescopeToken } from "@/lib/descope";

// The board as an MCP server (Streamable HTTP) with an MCP Apps UI. Every request needs a Descope
// access token; clients find the authorization server at /.well-known/oauth-protected-resource.
export const maxDuration = 60;

const handler = createMcpHandler(registerBoardTools, { serverInfo: { name: "board", version: "1.0.0" } });

const authed = withMcpAuth(
  handler,
  async (_req, bearer) => {
    const user = await verifyDescopeToken(bearer);
    if (!user || !bearer) return undefined;
    return { token: bearer, clientId: user.clientId, scopes: user.scopes, expiresAt: user.expiresAt, extra: { sub: user.sub, name: user.name } };
  },
  { required: true, resourceMetadataPath: "/.well-known/oauth-protected-resource" },
);

export { authed as GET, authed as POST, authed as DELETE };
