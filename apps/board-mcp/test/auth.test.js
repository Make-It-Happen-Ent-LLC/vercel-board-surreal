import { test } from "node:test";
import assert from "node:assert/strict";
import { authorize, descopeConfigured } from "../lib/auth.js";

const req = (token) => ({ headers: token ? { authorization: `Bearer ${token}` } : {} });
const JWT = "aaa.bbb.ccc";

test("static BOARD_MCP_TOKEN fallback still authorizes", async () => {
  const env = { BOARD_MCP_TOKEN: "static-secret" };
  assert.deepEqual(await authorize(req("static-secret"), { env }), { ok: true, via: "static-token", scope: "production" });
  assert.equal((await authorize(req("wrong"), { env })).ok, false);
  assert.equal((await authorize(req(null), { env })).ok, false);
});

test("Descope session JWT authorizes via SDK validateSession", async () => {
  const env = { BOARD_MCP_TOKEN: "static-secret", DESCOPE_PROJECT_ID: "P1" };
  const client = { validateSession: async (jwt) => { assert.equal(jwt, JWT); return { token: { sub: "u1" } }; } };
  const out = await authorize(req(JWT), { env, client });
  assert.equal(out.ok, true);
  assert.equal(out.via, "descope");
  assert.equal(out.authInfo.token.sub, "u1");
});

test("invalid/expired Descope JWT is rejected (fail-closed)", async () => {
  const env = { DESCOPE_PROJECT_ID: "P1" };
  const client = { validateSession: async () => { throw new Error("expired"); } };
  assert.equal((await authorize(req(JWT), { env, client })).ok, false);
});

test("non-JWT bearer never reaches Descope", async () => {
  let called = false;
  const client = { validateSession: async () => { called = true; return {}; } };
  assert.equal((await authorize(req("not-a-jwt"), { env: { DESCOPE_PROJECT_ID: "P1" }, client })).ok, false);
  assert.equal(called, false);
});

test("DESCOPE_AUDIENCE is enforced when set", async () => {
  let seen;
  const client = { validateSession: async (_jwt, options) => { seen = options; return {}; } };
  await authorize(req(JWT), { env: { DESCOPE_PROJECT_ID: "P1", DESCOPE_AUDIENCE: "board-mcp" }, client });
  assert.deepEqual(seen, { audience: "board-mcp" });
});

test("descopeConfigured uses existing env names", () => {
  assert.equal(descopeConfigured({ DESCOPE_PROJECT_ID: "P1" }), true);
  assert.equal(descopeConfigured({ NEXT_PUBLIC_DESCOPE_PROJECT_ID: "P1" }), true);
  assert.equal(descopeConfigured({}), false);
});

test("preview static token authorizes with preview scope only", async () => {
  const env = { BOARD_MCP_TOKEN: "prod-secret", BOARD_MCP_TOKEN_PREVIEW: "preview-secret" };
  assert.deepEqual(await authorize(req("preview-secret"), { env }), { ok: true, via: "static-token", scope: "preview" });
  assert.equal((await authorize(req("prod-secret"), { env })).scope, "production");
});
