// Board interface page for iframe embedding (Port Board Live).
// No frame blockers: no X-Frame-Options, CSP frame-ancestors scoped to
// Port + self. The page carries no secret; it renders the official
// Descope web component (public project config injected server-side)
// and data/stream are gated by the Descope session JWT at /api/data
// and /api/stream. No token paste.
import { renderUiHtml } from "../lib/ui-html.js";

export default function handler(req, res) {
  res.statusCode = 200;
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.setHeader("content-security-policy", [
    "frame-ancestors 'self' https://app.port.io https://*.port.io https://app.getport.io https://*.getport.io",
    "script-src 'self' 'unsafe-inline' https://descopecdn.com",
    "connect-src 'self' https://api.descope.com https://*.descope.com",
    "style-src 'unsafe-inline' https://descopecdn.com",
    "img-src 'self' data: https:",
    "font-src https: data:",
  ].join("; "));
  res.setHeader("cache-control", "private, no-store");
  res.end(renderUiHtml());
}
