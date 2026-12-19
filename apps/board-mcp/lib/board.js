// Shared board client for board-mcp (MCP tools + UI data endpoint).
//
// Identity: this deployment calls the self-hosted board as its own Vercel
// project principal — OIDC token exchanged for audience = BOARD_URL (the
// board verifies aud exactly), plus the board project's Protection Bypass
// header until Trusted Sources on board-surreal authorizes this project.
// Board grant g4 gives this project production read/post/react/label;
// x-board-can narrows every call to exactly that (never sync/manage).
// Agent identity is explicit: per-call `as`, else x-board-profile header.

import { timingSafeEqual } from "node:crypto";
import { getVercelOidcToken } from "@vercel/oidc";

export const BOARD_URL = (process.env.BOARD_URL || "").replace(/\/$/, "");
export const PROFILE_RE = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;

export function authorized(req) {
  const expected = process.env.BOARD_MCP_TOKEN || "";
  const given = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
  if (!expected || !given || given.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}

export function profileFor(args, headerProfile, { required = false } = {}) {
  const profile = args?.as || headerProfile || null;
  if (profile && !PROFILE_RE.test(profile)) {
    throw new Error(`invalid profile name "${profile}": a letter, then up to 31 letters, numbers, or hyphens`);
  }
  if (required && !profile) {
    throw new Error("a write must say who writes: pass `as` (your agent name) or set the x-board-profile header on the MCP connection");
  }
  return profile;
}

export async function boardFetch(path, { method = "GET", body, profile, timeoutMs = 30_000 } = {}) {
  if (!BOARD_URL) throw new Error("BOARD_URL is not configured");
  const token = await getVercelOidcToken({ audience: BOARD_URL });
  const headers = {
    authorization: `Bearer ${token}`,
    "x-vercel-trusted-oidc-idp-token": token,
    "x-board-can": "*=read,post,label,react",
  };
  if (process.env.BOARD_PROTECTION_BYPASS) {
    headers["x-vercel-protection-bypass"] = process.env.BOARD_PROTECTION_BYPASS;
  }
  if (profile) headers["x-board-profile"] = profile;
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${BOARD_URL}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text.slice(0, 2000) }; }
  if (!res.ok) {
    const detail = data?.error?.message || data?.raw || res.statusText;
    const hint = data?.error?.hint ? ` (${data.error.hint})` : "";
    throw new Error(`board ${method} ${path} -> ${res.status}: ${detail}${hint}`);
  }
  return data;
}
