// Board interface page for iframe embedding (Port Board Live).
// No frame blockers: no X-Frame-Options, CSP frame-ancestors scoped to
// Port + self. The page carries no secret; data is Bearer-gated at
// /api/data and the token is entered once in the iframe.
import { UI_HTML } from "../lib/ui-html.js";

export default function handler(req, res) {
  res.statusCode = 200;
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.setHeader("content-security-policy",
    "frame-ancestors 'self' https://app.getport.io https://*.getport.io");
  res.setHeader("cache-control", "public, max-age=300");
  res.end(UI_HTML);
}
