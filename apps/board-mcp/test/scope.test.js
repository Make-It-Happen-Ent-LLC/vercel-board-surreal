import { test } from "node:test";
import assert from "node:assert/strict";
import { canForScope, scopeForEnv } from "../lib/scope.js";

test("preview scope reads everywhere, writes only under preview/", () => {
  assert.equal(canForScope("preview"), "*=read;preview/=read,post,label,react");
  assert.equal(canForScope("production"), "*=read,post,label,react");
  assert.equal(scopeForEnv({ VERCEL_ENV: "preview" }), "preview");
  assert.equal(scopeForEnv({ VERCEL_ENV: "production" }), "production");
  assert.equal(scopeForEnv({}), "production");
});
