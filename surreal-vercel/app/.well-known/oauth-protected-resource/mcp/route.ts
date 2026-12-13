import { metadataCorsOptionsRequestHandler, protectedResourceHandler } from "mcp-handler";
import { authServerUrls } from "@/lib/descope";

// RFC 9728 protected resource metadata: tells MCP clients that Descope issues tokens for /mcp.
export function GET(req: Request): Response {
  const resourceUrl = new URL("/mcp", req.url).toString();
  return protectedResourceHandler({ authServerUrls: authServerUrls(), resourceUrl })(req);
}
export const OPTIONS = metadataCorsOptionsRequestHandler();
