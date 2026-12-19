// Caller auth for board-mcp: Descope session JWT (primary) with the static
// BOARD_MCP_TOKEN kept as fallback for existing agent clients.
//
// Descope: official @descope/node-sdk validateSession() verifies signature,
// expiry and issuer against the project's public keys. Project comes from the
// existing Descope env names (same project as board-surreal):
//   DESCOPE_PROJECT_ID (or NEXT_PUBLIC_DESCOPE_PROJECT_ID)
//   NEXT_PUBLIC_DESCOPE_BASE_URL (optional custom base URL)
//   DESCOPE_AUDIENCE (optional; enforced when set)
// No management key is needed for session validation.

import { timingSafeEqual } from "node:crypto";
import DescopeClient from "@descope/node-sdk";

let client = null;
let clientKey = "";

export function descopeConfigured(env = process.env) {
  return Boolean(env.DESCOPE_PROJECT_ID || env.NEXT_PUBLIC_DESCOPE_PROJECT_ID);
}

function descopeClient(env = process.env) {
  const projectId = env.DESCOPE_PROJECT_ID || env.NEXT_PUBLIC_DESCOPE_PROJECT_ID || "";
  if (!projectId) return null;
  const baseUrl = env.NEXT_PUBLIC_DESCOPE_BASE_URL || env.DESCOPE_BASE_URL || "";
  const key = `${projectId}|${baseUrl}`;
  if (!client || clientKey !== key) {
    client = DescopeClient(baseUrl ? { projectId, baseUrl } : { projectId });
    clientKey = key;
  }
  return client;
}

export function bearerToken(req) {
  return (req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
}

export function staticTokenAuthorized(given, env = process.env) {
  const expected = env.BOARD_MCP_TOKEN || "";
  if (!expected || !given || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

const JWT_RE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

// Returns { ok, via: "descope"|"static-token", authInfo? } — never throws on
// bad credentials; fail-closed when neither path validates.
export async function authorize(req, { env = process.env, client: injected } = {}) {
  const given = bearerToken(req);
  if (!given) return { ok: false };
  if (staticTokenAuthorized(given, env)) return { ok: true, via: "static-token" };
  if (!JWT_RE.test(given)) return { ok: false };
  const sdk = injected || descopeClient(env);
  if (!sdk) return { ok: false };
  try {
    const options = env.DESCOPE_AUDIENCE ? { audience: env.DESCOPE_AUDIENCE } : undefined;
    const authInfo = await sdk.validateSession(given, options);
    return { ok: true, via: "descope", authInfo };
  } catch {
    return { ok: false };
  }
}

export async function authorized(req, options) {
  return (await authorize(req, options)).ok;
}
