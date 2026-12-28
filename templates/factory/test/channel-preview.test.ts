import assert from "node:assert/strict";
import test from "node:test";
import { channel } from "../lib/project.ts";

test("preview factory channels are namespaced under preview/", () => {
  const env = { VERCEL_PROJECT_NAME: "board-factory" };
  assert.equal(channel("rsi", env), "project-board-factory/rsi");
  assert.equal(channel("rsi", { ...env, VERCEL_ENV: "preview" }), "preview/project-board-factory/rsi");
  assert.equal(channel(undefined, { ...env, VERCEL_ENV: "production" }), "project-board-factory");
});
